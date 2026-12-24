use crate::config::ConnectionConfig;
use crate::connect::{self, Canceller, Connected};
use crate::error::{Error, ErrorPayload, Result};
use crate::events::{ColumnInfo, EventSink, NoticeInfo, QueryEvent, Row};
use crate::sniff::{TxStatus, TxStatusHandle};
use crate::splitter::{self, StatementInfo};
use futures_util::TryStreamExt;
use serde::Serialize;
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, MutexGuard, Notify};
use tokio_postgres::types::ToSql;
use tokio_postgres::{Client, SimpleQueryMessage, SimpleQueryRow, Statement};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    pub tx_status: TxStatus,
    pub cursor_open: bool,
    pub reason: String,
}

#[derive(Clone)]
pub struct SessionOptions {
    pub page_size: usize,
    pub batch_rows: usize,
    pub idle_close: Duration,
    pub max_direct_rows: usize,
    pub on_status: Option<Arc<dyn Fn(SessionStatus) + Send + Sync>>,
}

impl Default for SessionOptions {
    fn default() -> Self {
        SessionOptions {
            page_size: 1000,
            batch_rows: 250,
            idle_close: Duration::from_secs(60),
            max_direct_rows: 100_000,
            on_status: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub server_version: String,
    pub server_version_num: i32,
    pub time_zone: String,
    pub date_style: String,
    pub interval_style: String,
    pub extra_float_digits: String,
    pub bytea_output: String,
    pub standard_conforming_strings: String,
    pub read_only: bool,
}

impl SessionInfo {
    pub fn same_formatting(&self, other: &SessionInfo) -> bool {
        self.time_zone == other.time_zone
            && self.date_style == other.date_style
            && self.interval_style == other.interval_style
            && self.extra_float_digits == other.extra_float_digits
            && self.bytea_output == other.bytea_output
            && self.standard_conforming_strings == other.standard_conforming_strings
    }
}

#[derive(Debug, Clone)]
pub struct QuerySpec {
    pub sql: String,
    pub params: Vec<String>,
}

impl QuerySpec {
    pub fn new(sql: impl Into<String>) -> Self {
        QuerySpec { sql: sql.into(), params: Vec::new() }
    }
}

struct Cursor {
    id: u64,
    name: String,
    index: usize,
    owns_tx: bool,
}

struct Inner {
    cursor: Option<Cursor>,
    next_cursor_id: u64,
}

pub struct Session {
    client: Client,
    canceller: Canceller,
    tx: TxStatusHandle,
    notices: Arc<StdMutex<Vec<NoticeInfo>>>,
    opts: SessionOptions,
    info: SessionInfo,
    inner: Mutex<Inner>,
    running: AtomicBool,
    deadline: StdMutex<Option<Instant>>,
    wake: Arc<Notify>,
    _driver: tokio::task::JoinHandle<()>,
}

pub struct Exclusive<'a> {
    session: &'a Session,
    _guard: MutexGuard<'a, Inner>,
}

impl Drop for Exclusive<'_> {
    fn drop(&mut self) {
        self.session.running.store(false, Ordering::SeqCst);
    }
}

impl Exclusive<'_> {
    pub fn client(&self) -> &Client {
        &self.session.client
    }

    pub fn tx_status(&self) -> TxStatus {
        self.session.tx.get()
    }
}

fn millis(since: Instant) -> u64 {
    since.elapsed().as_millis().min(u64::MAX as u128) as u64
}

fn columns_of(stmt: &Statement) -> Vec<ColumnInfo> {
    stmt.columns()
        .iter()
        .map(|c| ColumnInfo {
            name: c.name().to_string(),
            type_name: c.type_().name().to_string(),
            type_oid: c.type_().oid(),
            table_oid: c.table_oid().unwrap_or(0),
            column_id: c.column_id().unwrap_or(0),
        })
        .collect()
}

fn cells(row: &SimpleQueryRow) -> Row {
    (0..row.len())
        .map(|i| match row.try_get(i) {
            Ok(value) => value.map(str::to_string),
            Err(_) => Some("\u{fffd}".to_string()),
        })
        .collect()
}

fn position_to_utf16(text: &str, position: u32) -> usize {
    text.chars().take(position.saturating_sub(1) as usize).map(char::len_utf16).sum()
}

fn is_multiple_commands(info: &crate::error::DbErrorInfo) -> bool {
    info.message.contains("multiple commands")
}

async fn load_info(client: &Client, server_version: &str) -> Result<SessionInfo> {
    let row = client
        .query_one(
            "SELECT current_setting('TimeZone'), current_setting('DateStyle'), current_setting('IntervalStyle'), \
             current_setting('extra_float_digits'), current_setting('bytea_output'), \
             current_setting('standard_conforming_strings'), current_setting('server_version_num')::int4, \
             current_setting('default_transaction_read_only')",
            &[],
        )
        .await?;
    Ok(SessionInfo {
        server_version: server_version.to_string(),
        time_zone: row.get(0),
        date_style: row.get(1),
        interval_style: row.get(2),
        extra_float_digits: row.get(3),
        bytea_output: row.get(4),
        standard_conforming_strings: row.get(5),
        server_version_num: row.get(6),
        read_only: row.get::<_, String>(7) == "on",
    })
}

impl Session {
    pub async fn connect(cfg: &ConnectionConfig, password: Option<&str>, opts: SessionOptions) -> Result<Arc<Session>> {
        let Connected { client, canceller, tx, notices, server_version, driver } =
            connect::connect(cfg, password).await?;
        let info = load_info(&client, &server_version).await?;
        let session = Arc::new(Session {
            client,
            canceller,
            tx,
            notices,
            opts,
            info,
            inner: Mutex::new(Inner { cursor: None, next_cursor_id: 1 }),
            running: AtomicBool::new(false),
            deadline: StdMutex::new(None),
            wake: Arc::new(Notify::new()),
            _driver: driver,
        });
        tokio::spawn(idle_watcher(Arc::downgrade(&session), session.wake.clone()));
        Ok(session)
    }

    pub fn info(&self) -> &SessionInfo {
        &self.info
    }

    pub fn tx_status(&self) -> TxStatus {
        self.tx.get()
    }

    pub fn is_closed(&self) -> bool {
        self.client.is_closed()
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    pub async fn cancel(&self) -> Result<()> {
        if !self.running.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.canceller.cancel().await
    }

    pub async fn exclusive(&self) -> Exclusive<'_> {
        let mut guard = self.inner.lock().await;
        self.close_cursor_locked(&mut guard).await;
        self.running.store(true, Ordering::SeqCst);
        Exclusive { session: self, _guard: guard }
    }

    pub async fn settle(&self) {
        self.tx.settled().await;
    }

    pub async fn close_cursor(&self) {
        let mut inner = self.inner.lock().await;
        self.close_cursor_locked(&mut inner).await;
    }

    pub async fn run_script(&self, script: &str, sink: &dyn EventSink) {
        let started = Instant::now();
        let statements = splitter::split(script);
        let mut inner = self.inner.lock().await;
        self.running.store(true, Ordering::SeqCst);

        let mut failed = false;
        for (index, st) in statements.iter().enumerate() {
            let spec = QuerySpec::new(st.text(script));
            let result = self.run_statement(&mut inner, index, &spec, &st.info, sink).await;
            self.flush_notices(sink);
            if let Err(e) = result {
                self.tx.settled().await;
                let base = splitter::byte_to_utf16(script, st.text_start);
                emit_error(sink, index, &e, Some((&spec.sql, base)));
                failed = true;
                break;
            }
        }

        self.running.store(false, Ordering::SeqCst);
        sink.emit(QueryEvent::ScriptDone {
            statements: statements.len(),
            failed,
            elapsed_ms: millis(started),
            tx_status: self.tx.get(),
        });
    }

    pub async fn run_query(&self, spec: QuerySpec, sink: &dyn EventSink) {
        let started = Instant::now();
        let info = splitter::classify_sql(&spec.sql);
        let mut inner = self.inner.lock().await;
        self.running.store(true, Ordering::SeqCst);

        let result = self.run_statement(&mut inner, 0, &spec, &info, sink).await;
        self.flush_notices(sink);
        let failed = result.is_err();
        if let Err(e) = result {
            self.tx.settled().await;
            emit_error(sink, 0, &e, Some((&spec.sql, 0)));
        }

        self.running.store(false, Ordering::SeqCst);
        sink.emit(QueryEvent::ScriptDone {
            statements: 1,
            failed,
            elapsed_ms: millis(started),
            tx_status: self.tx.get(),
        });
    }

    pub async fn fetch_more(&self, cursor_id: u64, sink: &dyn EventSink) {
        let started = Instant::now();
        let mut inner = self.inner.lock().await;
        self.running.store(true, Ordering::SeqCst);

        let result = match inner.cursor.as_ref() {
            Some(c) if c.id == cursor_id => self.fetch_page(&mut inner, false, started, sink).await,
            _ => Err(Error::CursorClosed),
        };
        if let Err(e) = result {
            self.tx.settled().await;
            emit_error(sink, 0, &e, None);
        }

        self.running.store(false, Ordering::SeqCst);
        self.flush_notices(sink);
    }

    async fn run_statement(
        &self,
        inner: &mut Inner,
        index: usize,
        spec: &QuerySpec,
        info: &StatementInfo,
        sink: &dyn EventSink,
    ) -> Result<()> {
        self.close_cursor_locked(inner).await;

        if info.copy_stdio {
            return Err(Error::Invalid(
                "COPY with STDIN or STDOUT is not supported yet. Import and export are planned.".into(),
            ));
        }
        sink.emit(QueryEvent::StatementStart { index, verb: info.verb.clone() });
        let started = Instant::now();

        if info.cursor_eligible && matches!(self.tx.get(), TxStatus::Idle | TxStatus::InTransaction) {
            if self.run_cursor(inner, index, spec, sink, started).await? {
                return Ok(());
            }
        } else if !spec.params.is_empty() {
            return Err(Error::Invalid("parameters are only supported for plain reads".into()));
        }
        self.run_direct(index, spec, info, sink, started).await
    }

    async fn run_cursor(
        &self,
        inner: &mut Inner,
        index: usize,
        spec: &QuerySpec,
        sink: &dyn EventSink,
        started: Instant,
    ) -> Result<bool> {
        let stmt = self.client.prepare(&spec.sql).await?;
        let columns = columns_of(&stmt);
        if columns.is_empty() {
            return Ok(false);
        }

        let owns_tx = self.tx.get() == TxStatus::Idle;
        if owns_tx {
            self.client.batch_execute("BEGIN").await?;
        } else {
            self.client.batch_execute("SAVEPOINT pgk_sp").await?;
        }

        let id = inner.next_cursor_id;
        inner.next_cursor_id += 1;
        let name = format!("pgk_c{id}");
        let declare = format!("DECLARE {name} NO SCROLL CURSOR WITHOUT HOLD FOR {}", spec.sql);
        let declared = if spec.params.is_empty() {
            self.client.batch_execute(&declare).await
        } else {
            let params: Vec<&(dyn ToSql + Sync)> = spec.params.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
            self.client.execute(&declare, &params).await.map(|_| ())
        };

        if let Err(e) = declared {
            let undo = if owns_tx { "ROLLBACK" } else { "ROLLBACK TO SAVEPOINT pgk_sp; RELEASE SAVEPOINT pgk_sp" };
            let _ = self.client.batch_execute(undo).await;
            if spec.params.is_empty() {
                tracing::debug!("DECLARE failed, running directly: {e}");
                return Ok(false);
            }
            return Err(e.into());
        }
        if !owns_tx {
            self.client.batch_execute("RELEASE SAVEPOINT pgk_sp").await?;
        }

        inner.cursor = Some(Cursor { id, name, index, owns_tx });
        sink.emit(QueryEvent::Columns { index, columns });
        self.fetch_page(inner, true, started, sink).await?;
        Ok(true)
    }

    async fn fetch_page(&self, inner: &mut Inner, first: bool, started: Instant, sink: &dyn EventSink) -> Result<()> {
        let (name, index, id) = {
            let c = inner.cursor.as_ref().ok_or(Error::CursorClosed)?;
            (c.name.clone(), c.index, c.id)
        };
        let page = self.opts.page_size;
        let fetch = format!("FETCH FORWARD {page} FROM {name}");

        let mut count = 0usize;
        let mut batch: Vec<Row> = Vec::new();
        let streamed: Result<()> = async {
            let stream = self.client.simple_query_raw(&fetch).await?;
            let mut stream = pin!(stream);
            while let Some(message) = stream.try_next().await? {
                if let SimpleQueryMessage::Row(row) = message {
                    batch.push(cells(&row));
                    count += 1;
                    if batch.len() >= self.opts.batch_rows {
                        sink.emit(QueryEvent::Rows { index, rows: std::mem::take(&mut batch) });
                    }
                }
            }
            Ok(())
        }
        .await;

        if !batch.is_empty() {
            sink.emit(QueryEvent::Rows { index, rows: std::mem::take(&mut batch) });
        }
        if let Err(e) = streamed {
            self.abort_cursor(inner).await;
            return Err(e);
        }

        let has_more = count == page;
        if has_more {
            self.set_deadline(Some(Instant::now() + self.opts.idle_close));
        } else {
            self.close_cursor_locked(inner).await;
        }

        let cursor_id = has_more.then_some(id);
        let verb = "SELECT".to_string();
        if first {
            sink.emit(QueryEvent::StatementDone {
                index,
                verb,
                command_rows: count as u64,
                rows_returned: count as u64,
                has_more,
                cursor_id,
                truncated: false,
                first_page_ms: millis(started),
                elapsed_ms: millis(started),
                tx_status: self.tx.get(),
            });
        } else {
            sink.emit(QueryEvent::PageDone {
                index,
                rows_returned: count as u64,
                has_more,
                cursor_id,
                elapsed_ms: millis(started),
                tx_status: self.tx.get(),
            });
        }
        Ok(())
    }

    async fn run_direct(
        &self,
        index: usize,
        spec: &QuerySpec,
        info: &StatementInfo,
        sink: &dyn EventSink,
        started: Instant,
    ) -> Result<()> {
        let columns = match self.client.prepare(&spec.sql).await {
            Ok(stmt) => Some(columns_of(&stmt)),
            Err(e) => match Error::from(e) {
                Error::Db(db) if is_multiple_commands(&db) => None,
                other => return Err(other),
            },
        };
        let mut announced = false;
        if let Some(cols) = columns.as_ref().filter(|c| !c.is_empty()) {
            sink.emit(QueryEvent::Columns { index, columns: cols.clone() });
            announced = true;
        }

        let stream = self.client.simple_query_raw(&spec.sql).await?;
        let mut stream = pin!(stream);

        let mut batch: Vec<Row> = Vec::new();
        let mut seen = 0u64;
        let mut kept = 0u64;
        let mut command_rows = 0u64;
        let mut first_page_ms = None;
        let result: Result<()> = async {
            while let Some(message) = stream.try_next().await? {
                match message {
                    SimpleQueryMessage::RowDescription(desc) if !announced => {
                        let cols = desc
                            .iter()
                            .map(|c| ColumnInfo {
                                name: c.name().to_string(),
                                type_name: String::new(),
                                type_oid: 0,
                                table_oid: 0,
                                column_id: 0,
                            })
                            .collect();
                        sink.emit(QueryEvent::Columns { index, columns: cols });
                        announced = true;
                    }
                    SimpleQueryMessage::Row(row) => {
                        seen += 1;
                        if kept < self.opts.max_direct_rows as u64 {
                            batch.push(cells(&row));
                            kept += 1;
                            first_page_ms.get_or_insert_with(|| millis(started));
                            if batch.len() >= self.opts.batch_rows {
                                sink.emit(QueryEvent::Rows { index, rows: std::mem::take(&mut batch) });
                            }
                        }
                    }
                    SimpleQueryMessage::CommandComplete(n) => command_rows = n,
                    _ => {}
                }
            }
            Ok(())
        }
        .await;

        if !batch.is_empty() {
            sink.emit(QueryEvent::Rows { index, rows: std::mem::take(&mut batch) });
        }
        result?;

        sink.emit(QueryEvent::StatementDone {
            index,
            verb: info.verb.clone(),
            command_rows,
            rows_returned: kept,
            has_more: false,
            cursor_id: None,
            truncated: seen > kept,
            first_page_ms: first_page_ms.unwrap_or_else(|| millis(started)),
            elapsed_ms: millis(started),
            tx_status: self.tx.get(),
        });
        Ok(())
    }

    async fn close_cursor_locked(&self, inner: &mut Inner) {
        let Some(cursor) = inner.cursor.take() else { return };
        self.set_deadline(None);
        self.tx.settled().await;
        let sql = match (self.tx.get(), cursor.owns_tx) {
            (TxStatus::InTransaction, true) => Some(format!("CLOSE {}; COMMIT", cursor.name)),
            (TxStatus::InTransaction, false) => Some(format!("CLOSE {}", cursor.name)),
            (TxStatus::Failed, true) => Some("ROLLBACK".to_string()),
            _ => None,
        };
        if let Some(sql) = sql
            && let Err(e) = self.client.batch_execute(&sql).await
        {
            tracing::debug!("closing cursor {}: {e}", cursor.name);
        }
    }

    async fn abort_cursor(&self, inner: &mut Inner) {
        let Some(cursor) = inner.cursor.take() else { return };
        self.set_deadline(None);
        self.tx.settled().await;
        if cursor.owns_tx && self.tx.get() != TxStatus::Idle {
            let _ = self.client.batch_execute("ROLLBACK").await;
        }
    }

    fn set_deadline(&self, deadline: Option<Instant>) {
        *self.deadline.lock().unwrap() = deadline;
        self.wake.notify_one();
    }

    fn flush_notices(&self, sink: &dyn EventSink) {
        let notices = std::mem::take(&mut *self.notices.lock().unwrap());
        for notice in notices {
            sink.emit(QueryEvent::Notice { notice });
        }
    }

    async fn close_if_idle(&self) -> bool {
        let Ok(mut inner) = self.inner.try_lock() else { return false };
        let due = self.deadline.lock().unwrap().is_some_and(|d| d <= Instant::now());
        if !due {
            return true;
        }
        if inner.cursor.is_none() {
            *self.deadline.lock().unwrap() = None;
            return true;
        }
        self.close_cursor_locked(&mut inner).await;
        if let Some(callback) = &self.opts.on_status {
            callback(SessionStatus { tx_status: self.tx.get(), cursor_open: false, reason: "idle-close".into() });
        }
        true
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.wake.notify_one();
    }
}

async fn idle_watcher(weak: Weak<Session>, wake: Arc<Notify>) {
    loop {
        let deadline = match weak.upgrade() {
            Some(session) => *session.deadline.lock().unwrap(),
            None => return,
        };
        match deadline {
            None => wake.notified().await,
            Some(at) => {
                tokio::select! {
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(at)) => {
                        let Some(session) = weak.upgrade() else { return };
                        let settled = session.close_if_idle().await;
                        drop(session);
                        if !settled {
                            tokio::time::sleep(Duration::from_millis(250)).await;
                        }
                    }
                    _ = wake.notified() => {}
                }
            }
        }
    }
}

fn emit_error(sink: &dyn EventSink, index: usize, error: &Error, statement: Option<(&str, usize)>) {
    let mut payload = ErrorPayload::from(error);
    if let (Some(db), Some((text, base))) = (error.db_info(), statement)
        && let Some(position) = db.position
    {
        payload.offset = Some((base + position_to_utf16(text, position)) as u32);
    }
    sink.emit(QueryEvent::Error { index, error: payload });
}
