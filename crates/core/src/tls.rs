use crate::config::{ConnectionConfig, SslMode};
use crate::error::{Error, Result};
use crate::sniff::{SniffStream, TxStatusHandle};
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, WebPkiSupportedAlgorithms};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use tokio::io::{AsyncRead, AsyncWrite};

fn provider() -> Arc<CryptoProvider> {
    #[allow(deprecated)]
    Arc::new(rustls::crypto::ring::default_provider())
}

fn system_roots() -> Arc<RootCertStore> {
    static ROOTS: OnceLock<Arc<RootCertStore>> = OnceLock::new();
    ROOTS
        .get_or_init(|| {
            let mut roots = RootCertStore::empty();
            let loaded = rustls_native_certs::load_native_certs();
            for e in &loaded.errors {
                tracing::warn!("skipping a system certificate: {e}");
            }
            for cert in loaded.certs {
                let _ = roots.add(cert);
            }
            Arc::new(roots)
        })
        .clone()
}

fn custom_roots(path: &str) -> Result<Arc<RootCertStore>> {
    let pem = std::fs::read(path).map_err(|e| Error::Tls(format!("cannot read root certificate {path}: {e}")))?;
    let mut roots = RootCertStore::empty();
    let mut count = 0;
    for cert in CertificateDer::pem_slice_iter(&pem) {
        let cert = cert.map_err(|e| Error::Tls(format!("invalid certificate in {path}: {e}")))?;
        roots.add(cert).map_err(|e| Error::Tls(format!("unusable certificate in {path}: {e}")))?;
        count += 1;
    }
    if count == 0 {
        return Err(Error::Tls(format!("{path} contains no certificates")));
    }
    Ok(Arc::new(roots))
}

#[derive(Debug)]
struct AcceptAnyCert(WebPkiSupportedAlgorithms);

impl ServerCertVerifier for AcceptAnyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_schemes()
    }
}

#[derive(Debug)]
struct SkipHostName(Arc<WebPkiServerVerifier>);

impl ServerCertVerifier for SkipHostName {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        match self.0.verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now) {
            Err(rustls::Error::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) => Ok(ServerCertVerified::assertion()),
            other => other,
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_verify_schemes()
    }
}

pub fn client_config(cfg: &ConnectionConfig) -> Result<Arc<ClientConfig>> {
    let provider = provider();
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| Error::Tls(e.to_string()))?;

    let config = match cfg.ssl_mode {
        SslMode::Disable => return Err(Error::Internal("TLS requested for a connection with TLS disabled".into())),
        SslMode::Require => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptAnyCert(provider.signature_verification_algorithms)))
            .with_no_client_auth(),
        SslMode::VerifyCa | SslMode::VerifyFull => {
            let roots = match &cfg.ssl_root_cert {
                Some(path) if !path.trim().is_empty() => custom_roots(path)?,
                _ => system_roots(),
            };
            if cfg.ssl_mode == SslMode::VerifyFull {
                builder.with_root_certificates(roots).with_no_client_auth()
            } else {
                let inner = WebPkiServerVerifier::builder_with_provider(roots, provider)
                    .build()
                    .map_err(|e| Error::Tls(e.to_string()))?;
                builder
                    .dangerous()
                    .with_custom_certificate_verifier(Arc::new(SkipHostName(inner)))
                    .with_no_client_auth()
            }
        }
    };
    Ok(Arc::new(config))
}

#[derive(Clone)]
pub struct RustlsConnect {
    config: Arc<ClientConfig>,
    server_name: ServerName<'static>,
    status: TxStatusHandle,
}

impl RustlsConnect {
    pub fn new(cfg: &ConnectionConfig, status: TxStatusHandle) -> Result<Self> {
        let server_name = ServerName::try_from(cfg.host.trim_start_matches('[').trim_end_matches(']').to_string())
            .map_err(|e| Error::Tls(format!("invalid host name {:?}: {e}", cfg.host)))?;
        Ok(RustlsConnect { config: client_config(cfg)?, server_name, status })
    }
}

impl<S> tokio_postgres::tls::TlsConnect<S> for RustlsConnect
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    type Stream = SniffStream<tokio_rustls::client::TlsStream<S>>;
    type Error = io::Error;
    type Future = Pin<Box<dyn Future<Output = io::Result<Self::Stream>> + Send>>;

    fn connect(self, stream: S) -> Self::Future {
        Box::pin(async move {
            let tls = tokio_rustls::TlsConnector::from(self.config).connect(self.server_name, stream).await?;
            Ok(SniffStream::armed(tls, self.status))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(mode: SslMode) -> ConnectionConfig {
        ConnectionConfig {
            host: "db.example.com".into(),
            port: 5432,
            database: "d".into(),
            user: "u".into(),
            ssl_mode: mode,
            ssl_root_cert: None,
            read_only: false,
            application_name: None,
            connect_timeout_secs: None,
        }
    }

    #[test]
    fn builds_a_config_for_every_encrypted_mode() {
        for mode in [SslMode::Require, SslMode::VerifyCa, SslMode::VerifyFull] {
            client_config(&cfg(mode)).unwrap_or_else(|e| panic!("{mode:?}: {e}"));
        }
        assert!(client_config(&cfg(SslMode::Disable)).is_err());
    }

    #[test]
    fn missing_root_certificate_file_is_a_clear_error() {
        let mut c = cfg(SslMode::VerifyFull);
        c.ssl_root_cert = Some("/definitely/not/here.pem".into());
        let err = client_config(&c).unwrap_err().to_string();
        assert!(err.contains("cannot read root certificate"), "{err}");
    }

    #[test]
    fn root_certificate_file_without_certificates_is_rejected() {
        let dir = std::env::temp_dir().join(format!("pgkrama-tls-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("empty.pem");
        std::fs::write(&path, "not a certificate\n").unwrap();
        let mut c = cfg(SslMode::VerifyFull);
        c.ssl_root_cert = Some(path.to_string_lossy().into_owned());
        let err = client_config(&c).unwrap_err().to_string();
        assert!(err.contains("contains no certificates"), "{err}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ip_literal_and_bracketed_hosts_make_valid_server_names() {
        for host in ["127.0.0.1", "[::1]", "db.example.com"] {
            let mut c = cfg(SslMode::Require);
            c.host = host.into();
            RustlsConnect::new(&c, TxStatusHandle::new()).unwrap_or_else(|e| panic!("{host}: {e}"));
        }
    }
}
