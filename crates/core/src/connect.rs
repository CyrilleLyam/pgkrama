use crate::config::{ConnectionConfig, SslMode};
use crate::error::{DbErrorInfo, Error, Result, describe};
use crate::events::NoticeInfo;
use crate::sniff::{SniffStream, TxStatusHandle};
use crate::tls::RustlsConnect;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tokio_postgres::{AsyncMessage, CancelToken, Client, Connection, NoTls};

const MAX_BUFFERED_NOTICES: usize = 1000;

#[derive(Clone)]
pub(crate) enum Target {
    Tcp {
        host: String,
        port: u16,
    },
    #[cfg(unix)]
    Unix(PathBuf),
}

pub(crate) struct Connected {
    pub client: Client,
    pub canceller: Canceller,
    pub tx: TxStatusHandle,
    pub notices: Arc<Mutex<Vec<NoticeInfo>>>,
    pub server_version: String,
    pub driver: JoinHandle<()>,
}

#[derive(Clone)]
pub(crate) struct Canceller {
    token: CancelToken,
    target: Target,
    tls: Option<RustlsConnect>,
}

impl Canceller {
    pub async fn cancel(&self) -> Result<()> {
        match &self.target {
            Target::Tcp { host, port } => {
                let stream = tcp_connect(host, *port).await?;
                self.send(stream).await
            }
            #[cfg(unix)]
            Target::Unix(path) => {
                let stream = tokio::net::UnixStream::connect(path)
                    .await
                    .map_err(|e| Error::Connect(format!("cannot reach socket {}: {e}", path.display())))?;
                self.send(stream).await
            }
        }
    }

    async fn send<S>(&self, stream: S) -> Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        match &self.tls {
            None => self.token.cancel_query_raw(stream, NoTls).await,
            Some(tls) => self.token.cancel_query_raw(stream, tls.clone()).await,
        }
        .map_err(Error::from)
    }
}

pub(crate) async fn connect(cfg: &ConnectionConfig, password: Option<&str>) -> Result<Connected> {
    let limit = Duration::from_secs(cfg.connect_timeout_secs.unwrap_or(10).max(1));
    match tokio::time::timeout(limit, connect_inner(cfg, password)).await {
        Ok(result) => result,
        Err(_) => {
            Err(Error::Connect(format!("timed out after {}s connecting to {}", limit.as_secs(), cfg.display_target())))
        }
    }
}

async fn connect_inner(cfg: &ConnectionConfig, password: Option<&str>) -> Result<Connected> {
    let tx = TxStatusHandle::new();

    #[cfg(unix)]
    let target = match cfg.unix_socket_path() {
        Some(path) => Target::Unix(path),
        None => Target::Tcp { host: cfg.host.clone(), port: cfg.port },
    };
    #[cfg(not(unix))]
    let target = Target::Tcp { host: cfg.host.clone(), port: cfg.port };

    let use_tls = cfg.ssl_mode != SslMode::Disable && matches!(target, Target::Tcp { .. });

    let mut pg = tokio_postgres::Config::new();
    pg.user(&cfg.user).dbname(&cfg.database);
    pg.application_name(cfg.application_name.as_deref().unwrap_or("pgkrama"));
    if let Some(password) = password {
        pg.password(password);
    }
    if cfg.read_only {
        pg.options("-c default_transaction_read_only=on");
    }
    pg.ssl_mode(if use_tls {
        tokio_postgres::config::SslMode::Require
    } else {
        tokio_postgres::config::SslMode::Disable
    });

    let tls = if use_tls { Some(RustlsConnect::new(cfg, tx.clone())?) } else { None };

    match &target {
        Target::Tcp { host, port } => {
            let stream = tcp_connect(host, *port).await?;
            finish(stream, &pg, tls, target.clone(), tx).await
        }
        #[cfg(unix)]
        Target::Unix(path) => {
            let stream = tokio::net::UnixStream::connect(path)
                .await
                .map_err(|e| Error::Connect(format!("cannot reach socket {}: {e}", path.display())))?;
            finish(stream, &pg, None, target.clone(), tx).await
        }
    }
}

async fn tcp_connect(host: &str, port: u16) -> Result<TcpStream> {
    let clean = host.trim_start_matches('[').trim_end_matches(']');
    let stream = TcpStream::connect((clean, port)).await.map_err(|e| Error::Connect(format!("{host}:{port}: {e}")))?;
    let _ = stream.set_nodelay(true);
    let keepalive =
        socket2::TcpKeepalive::new().with_time(Duration::from_secs(60)).with_interval(Duration::from_secs(20));
    let _ = socket2::SockRef::from(&stream).set_tcp_keepalive(&keepalive);
    Ok(stream)
}

async fn finish<S>(
    stream: S,
    pg: &tokio_postgres::Config,
    tls: Option<RustlsConnect>,
    target: Target,
    tx: TxStatusHandle,
) -> Result<Connected>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let notices = Arc::new(Mutex::new(Vec::new()));
    match tls {
        None => {
            let stream = SniffStream::armed(stream, tx.clone());
            let (client, connection) = pg.connect_raw(stream, NoTls).await.map_err(map_connect_error)?;
            Ok(assemble(client, connection, None, target, tx, notices))
        }
        Some(tls) => {
            let stream = SniffStream::passthrough(stream, tx.clone());
            let (client, connection) = pg.connect_raw(stream, tls.clone()).await.map_err(map_connect_error)?;
            Ok(assemble(client, connection, Some(tls), target, tx, notices))
        }
    }
}

fn assemble<S, T>(
    client: Client,
    mut connection: Connection<S, T>,
    tls: Option<RustlsConnect>,
    target: Target,
    tx: TxStatusHandle,
    notices: Arc<Mutex<Vec<NoticeInfo>>>,
) -> Connected
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    T: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let server_version = connection.parameter("server_version").unwrap_or_default().to_string();
    let canceller = Canceller { token: client.cancel_token(), target, tls };

    let buffer = notices.clone();
    let driver = tokio::spawn(async move {
        loop {
            match std::future::poll_fn(|cx| connection.poll_message(cx)).await {
                Some(Ok(AsyncMessage::Notice(n))) => {
                    let mut buffer = buffer.lock().unwrap();
                    if buffer.len() < MAX_BUFFERED_NOTICES {
                        buffer.push(NoticeInfo {
                            severity: n.severity().to_string(),
                            code: n.code().code().to_string(),
                            message: n.message().to_string(),
                        });
                    }
                }
                Some(Ok(_)) => {}
                Some(Err(e)) => {
                    tracing::debug!("connection ended: {e}");
                    break;
                }
                None => break,
            }
        }
    });

    Connected { client, canceller, tx, notices, server_version, driver }
}

fn map_connect_error(e: tokio_postgres::Error) -> Error {
    if let Some(db) = e.as_db_error() {
        return Error::Db(Box::new(DbErrorInfo::from_db_error(db)));
    }
    let text = describe(&e);
    let lower = text.to_ascii_lowercase();
    if lower.contains("tls") || lower.contains("certificate") || lower.contains("handshake") {
        Error::Tls(text)
    } else {
        Error::Connect(text)
    }
}

#[cfg(not(unix))]
#[allow(dead_code)]
fn _unused(_: PathBuf) {}
