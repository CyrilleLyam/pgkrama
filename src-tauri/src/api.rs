use pgkrama_core::catalog::{self, Catalog, Relation};
use pgkrama_core::credentials::SecretStore;
use pgkrama_core::edit::{self, ApplyOutcome, Change, Plan};
use pgkrama_core::events::{EventSink, QueryEvent};
use pgkrama_core::session::{SessionInfo, SessionStatus};
use pgkrama_core::store::{Environment, HistoryEntry, SavedConnection, SavedQuery, Store};
use pgkrama_core::table::{TableRequest, build_table_query};
use pgkrama_core::{ConnectionConfig, Error, Result, Session, SessionOptions, VecSink};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

pub const KEYCHAIN_SERVICE: &str = "dev.pgkrama.app";

#[derive(Debug, Clone)]
pub enum AppEvent {
    SessionStatus(SessionStatusEvent),
    CatalogChanged { connection_id: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatusEvent {
    pub session_id: String,
    #[serde(flatten)]
    pub status: SessionStatus,
}

pub type EventHook = Arc<dyn Fn(AppEvent) + Send + Sync>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInput {
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub environment: Environment,
    pub config: ConnectionConfig,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub server_version: String,
    pub latency_ms: u64,
    pub encrypted: bool,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedConnection {
    pub connection: SavedConnection,
    pub server_version: String,
    pub catalog: Catalog,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionOpened {
    pub session_id: String,
    pub info: SessionInfo,
}

struct OpenConnection {
    saved: SavedConnection,
    password: Option<String>,
    catalog_session: Arc<Session>,
    catalog: RwLock<Arc<Catalog>>,
}

struct Tab {
    connection_id: String,
    session: Arc<Session>,
    writer: tokio::sync::Mutex<Option<Arc<Session>>>,
}

pub struct AppState {
    store: Arc<Store>,
    secrets: Arc<dyn SecretStore>,
    hook: EventHook,
    open: Mutex<HashMap<String, Arc<OpenConnection>>>,
    tabs: Mutex<HashMap<String, Arc<Tab>>>,
}

fn invalid(message: impl Into<String>) -> Error {
    Error::Invalid(message.into())
}

fn log_store_error(what: &str, result: Result<()>) {
    if let Err(e) = result {
        tracing::warn!("{what}: {e}");
    }
}

fn changes_catalog(verb: &str) -> bool {
    matches!(verb, "CREATE" | "ALTER" | "DROP" | "DO")
}

struct Recorder<'a> {
    inner: &'a dyn EventSink,
    rows: Mutex<u64>,
    ddl: Mutex<bool>,
    failure: Mutex<Option<String>>,
}

impl<'a> Recorder<'a> {
    fn new(inner: &'a dyn EventSink) -> Self {
        Recorder { inner, rows: Mutex::new(0), ddl: Mutex::new(false), failure: Mutex::new(None) }
    }
}

impl EventSink for Recorder<'_> {
    fn emit(&self, event: QueryEvent) {
        match &event {
            QueryEvent::Rows { rows, .. } => *self.rows.lock().unwrap() += rows.len() as u64,
            QueryEvent::StatementStart { verb, .. } if changes_catalog(verb) => *self.ddl.lock().unwrap() = true,
            QueryEvent::Error { error, .. } => {
                self.failure.lock().unwrap().get_or_insert_with(|| error.message.clone());
            }
            _ => {}
        }
        self.inner.emit(event);
    }
}

impl AppState {
    pub fn new(store: Arc<Store>, secrets: Arc<dyn SecretStore>, hook: EventHook) -> Self {
        AppState { store, secrets, hook, open: Mutex::new(HashMap::new()), tabs: Mutex::new(HashMap::new()) }
    }

    pub fn connections(&self) -> Result<Vec<SavedConnection>> {
        self.store.connections()
    }

    fn normalise(input: &ConnectionInput) -> Result<ConnectionConfig> {
        let mut config = input.config.clone();
        config.host = config.host.trim().to_string();
        config.database = config.database.trim().to_string();
        config.user = config.user.trim().to_string();
        config.ssl_root_cert = config.ssl_root_cert.take().map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
        config.application_name = None;
        config.connect_timeout_secs = None;
        if input.name.trim().is_empty() {
            return Err(invalid("Give the connection a name."));
        }
        if config.host.is_empty() {
            return Err(invalid("Enter a host name, an IP address, or a socket directory."));
        }
        if config.user.is_empty() {
            return Err(invalid("Enter a user name."));
        }
        if config.database.is_empty() {
            return Err(invalid("Enter a database name."));
        }
        if config.port == 0 {
            return Err(invalid("The port must be between 1 and 65535."));
        }
        Ok(config)
    }

    fn resolve_password(&self, id: Option<&str>, typed: Option<&str>) -> Result<Option<String>> {
        if let Some(p) = typed.filter(|p| !p.is_empty()) {
            return Ok(Some(p.to_string()));
        }
        match id {
            Some(id) => self.secrets.get(id),
            None => Ok(None),
        }
    }

    pub fn save_connection(&self, input: ConnectionInput) -> Result<SavedConnection> {
        let config = Self::normalise(&input)?;
        let id = input.id.clone().filter(|i| !i.is_empty()).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let existing = self.store.connection(&id)?;

        let mut has_password = existing.as_ref().is_some_and(|c| c.has_password);
        if input.clear_password {
            self.secrets.delete(&id)?;
            has_password = false;
        }
        if let Some(password) = input.password.as_deref().filter(|p| !p.is_empty()) {
            self.secrets.set(&id, password)?;
            has_password = true;
        }

        self.store.save_connection(&SavedConnection {
            id: id.clone(),
            name: input.name.trim().to_string(),
            environment: input.environment,
            config,
            has_password,
            sort_order: existing.as_ref().map(|c| c.sort_order).unwrap_or(0),
            created_at: existing.as_ref().map(|c| c.created_at).unwrap_or(0),
            last_used_at: existing.as_ref().and_then(|c| c.last_used_at),
        })?;
        self.store.connection(&id)?.ok_or_else(|| Error::Internal("the connection was not saved".into()))
    }

    pub async fn delete_connection(&self, id: &str) -> Result<()> {
        self.close_connection(id).await?;
        self.secrets.delete(id)?;
        self.store.delete_connection(id)
    }

    pub async fn test_connection(&self, input: ConnectionInput) -> Result<TestResult> {
        let config = Self::normalise(&input)?;
        let password = self.resolve_password(input.id.as_deref(), input.password.as_deref())?;
        let started = Instant::now();
        let session = Session::connect(&config, password.as_deref(), SessionOptions::default()).await?;
        let latency_ms = started.elapsed().as_millis() as u64;

        let sink = VecSink::new();
        session
            .run_script("select coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false)", &sink)
            .await;
        let encrypted = sink.rows().first().and_then(|r| r.first()).and_then(|c| c.as_deref()) == Some("t");
        Ok(TestResult {
            server_version: session.info().server_version.clone(),
            latency_ms,
            encrypted,
            read_only: session.info().read_only,
        })
    }

    fn open_connection_state(&self, id: &str) -> Result<Arc<OpenConnection>> {
        self.open.lock().unwrap().get(id).cloned().ok_or_else(|| invalid("That connection is not open."))
    }

    fn catalog_of(&self, conn: &OpenConnection) -> Arc<Catalog> {
        conn.catalog.read().unwrap().clone()
    }

    pub async fn open_connection(&self, id: &str) -> Result<OpenedConnection> {
        if let Ok(conn) = self.open_connection_state(id) {
            let catalog = (*self.catalog_of(&conn)).clone();
            return Ok(OpenedConnection {
                connection: conn.saved.clone(),
                server_version: conn.catalog_session.info().server_version.clone(),
                catalog,
            });
        }
        let saved = self.store.connection(id)?.ok_or_else(|| invalid("That connection no longer exists."))?;
        let password = self.resolve_password(Some(id), None)?;
        let session = Session::connect(&saved.config, password.as_deref(), SessionOptions::default()).await?;
        let catalog = catalog::load(&session).await?;
        let server_version = session.info().server_version.clone();

        let conn = Arc::new(OpenConnection {
            saved: saved.clone(),
            password,
            catalog_session: session,
            catalog: RwLock::new(Arc::new(catalog.clone())),
        });
        let kept = self.open.lock().unwrap().entry(id.to_string()).or_insert(conn).clone();
        log_store_error("touch connection", self.store.touch_connection(id));
        Ok(OpenedConnection { connection: saved, server_version, catalog: (*self.catalog_of(&kept)).clone() })
    }

    pub async fn close_connection(&self, id: &str) -> Result<()> {
        let tab_ids: Vec<String> =
            self.tabs.lock().unwrap().iter().filter(|(_, t)| t.connection_id == id).map(|(k, _)| k.clone()).collect();
        for tab_id in tab_ids {
            self.close_session(&tab_id).await;
        }
        self.open.lock().unwrap().remove(id);
        Ok(())
    }

    pub async fn close_all(&self) {
        let open: Vec<String> = self.open.lock().unwrap().keys().cloned().collect();
        for id in open {
            let _ = self.close_connection(&id).await;
        }
        let tabs: Vec<String> = self.tabs.lock().unwrap().keys().cloned().collect();
        for id in tabs {
            self.close_session(&id).await;
        }
    }

    pub fn catalog_get(&self, id: &str) -> Result<Catalog> {
        let conn = self.open_connection_state(id)?;
        Ok((*self.catalog_of(&conn)).clone())
    }

    pub async fn refresh_catalog(&self, id: &str) -> Result<Catalog> {
        let conn = self.open_connection_state(id)?;
        let fresh = catalog::load(&conn.catalog_session).await?;
        *conn.catalog.write().unwrap() = Arc::new(fresh.clone());
        Ok(fresh)
    }

    async fn connect_session(&self, conn: &OpenConnection, session_id: Option<&str>) -> Result<Arc<Session>> {
        let mut options = SessionOptions::default();
        if let Some(session_id) = session_id {
            let hook = self.hook.clone();
            let session_id = session_id.to_string();
            options.on_status = Some(Arc::new(move |status| {
                hook(AppEvent::SessionStatus(SessionStatusEvent { session_id: session_id.clone(), status }));
            }));
        }
        Session::connect(&conn.saved.config, conn.password.as_deref(), options).await
    }

    pub async fn open_session(&self, connection_id: &str) -> Result<SessionOpened> {
        let conn = self.open_connection_state(connection_id)?;
        let session_id = uuid::Uuid::new_v4().to_string();
        let session = self.connect_session(&conn, Some(&session_id)).await?;
        let info = session.info().clone();
        self.tabs.lock().unwrap().insert(
            session_id.clone(),
            Arc::new(Tab { connection_id: connection_id.to_string(), session, writer: tokio::sync::Mutex::new(None) }),
        );
        Ok(SessionOpened { session_id, info })
    }

    fn tab(&self, session_id: &str) -> Result<Arc<Tab>> {
        self.tabs
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .ok_or_else(|| invalid("This tab's session has ended. Reopen the tab."))
    }

    pub async fn close_session(&self, session_id: &str) {
        let tab = self.tabs.lock().unwrap().remove(session_id);
        if let Some(tab) = tab {
            tab.session.close_cursor().await;
            if let Some(writer) = tab.writer.lock().await.take() {
                writer.close_cursor().await;
            }
        }
    }

    pub async fn run(&self, session_id: &str, sql: &str, sink: &dyn EventSink) -> Result<()> {
        let tab = self.tab(session_id)?;
        let recorder = Recorder::new(sink);
        let started = Instant::now();
        tab.session.run_script(sql, &recorder).await;

        let failure = recorder.failure.lock().unwrap().clone();
        log_store_error(
            "history",
            self.store.add_history(
                &tab.connection_id,
                sql,
                Some(started.elapsed().as_millis() as i64),
                Some(*recorder.rows.lock().unwrap() as i64),
                failure.as_deref(),
            ),
        );

        if failure.is_none() && *recorder.ddl.lock().unwrap() {
            match self.refresh_catalog(&tab.connection_id).await {
                Ok(_) => (self.hook)(AppEvent::CatalogChanged { connection_id: tab.connection_id.clone() }),
                Err(e) => tracing::warn!("catalog refresh after DDL failed: {e}"),
            }
        }
        Ok(())
    }

    pub async fn fetch_more(&self, session_id: &str, cursor_id: u64, sink: &dyn EventSink) -> Result<()> {
        self.tab(session_id)?.session.fetch_more(cursor_id, sink).await;
        Ok(())
    }

    pub async fn cancel(&self, session_id: &str) -> Result<()> {
        let tab = self.tab(session_id)?;
        tab.session.cancel().await?;
        if let Some(writer) = tab.writer.lock().await.as_ref() {
            writer.cancel().await?;
        }
        Ok(())
    }

    pub async fn open_table(
        &self,
        session_id: &str,
        schema: &str,
        table: &str,
        request: TableRequest,
        sink: &dyn EventSink,
    ) -> Result<()> {
        let tab = self.tab(session_id)?;
        let conn = self.open_connection_state(&tab.connection_id)?;
        let catalog = self.catalog_of(&conn);
        let relation = catalog::require_relation(&catalog, schema, table)?;
        let spec = build_table_query(relation, &request)?;
        tab.session.run_query(spec, sink).await;
        Ok(())
    }

    fn relation_of(&self, conn: &OpenConnection, schema: &str, table: &str) -> Result<Relation> {
        let catalog = self.catalog_of(conn);
        Ok(catalog::require_relation(&catalog, schema, table)?.clone())
    }

    pub fn preview_changes(&self, connection_id: &str, schema: &str, table: &str, changes: &[Change]) -> Result<Plan> {
        let conn = self.open_connection_state(connection_id)?;
        edit::plan(&self.relation_of(&conn, schema, table)?, changes)
    }

    async fn writer(&self, tab: &Tab, conn: &OpenConnection) -> Result<Arc<Session>> {
        let mut guard = tab.writer.lock().await;
        if let Some(existing) = guard.as_ref().filter(|w| !w.is_closed()) {
            return Ok(existing.clone());
        }
        let fresh = self.connect_session(conn, None).await?;
        *guard = Some(fresh.clone());
        Ok(fresh)
    }

    pub async fn apply_changes(
        &self,
        session_id: &str,
        schema: &str,
        table: &str,
        changes: Vec<Change>,
        reviewed_hash: Option<String>,
    ) -> Result<ApplyOutcome> {
        let tab = self.tab(session_id)?;
        let conn = self.open_connection_state(&tab.connection_id)?;
        let relation = self.relation_of(&conn, schema, table)?;
        let writer = self.writer(&tab, &conn).await?;

        let started = Instant::now();
        let outcome =
            edit::apply(&writer, &relation, &changes, reviewed_hash.as_deref(), Some(tab.session.info())).await?;

        let (rows, error): (i64, Option<String>) = match &outcome {
            ApplyOutcome::Saved { changes } => (changes.len() as i64, None),
            ApplyOutcome::Conflict { message, .. } => (0, Some(message.clone())),
            ApplyOutcome::Failed { error, .. } => (0, Some(error.message.clone())),
        };
        if let Ok(plan) = edit::plan(&relation, &changes) {
            let sql = plan.changes.iter().map(|c| c.display_sql.as_str()).collect::<Vec<_>>().join("\n");
            log_store_error(
                "history",
                self.store.add_history(
                    &conn.saved.id,
                    &sql,
                    Some(started.elapsed().as_millis() as i64),
                    Some(rows),
                    error.as_deref(),
                ),
            );
        }
        Ok(outcome)
    }

    pub fn history(
        &self,
        connection_id: Option<&str>,
        search: Option<&str>,
        limit: usize,
    ) -> Result<Vec<HistoryEntry>> {
        self.store.history(connection_id, search, limit.clamp(1, 1000))
    }

    pub fn clear_history(&self, connection_id: Option<&str>) -> Result<()> {
        self.store.clear_history(connection_id)
    }

    pub fn saved_queries(&self, connection_id: Option<&str>) -> Result<Vec<SavedQuery>> {
        self.store.saved_queries(connection_id)
    }

    pub fn save_query(&self, query: SavedQuery) -> Result<SavedQuery> {
        let mut query = query;
        if query.id.is_empty() {
            query.id = uuid::Uuid::new_v4().to_string();
        }
        if query.name.trim().is_empty() {
            return Err(invalid("Give the query a name."));
        }
        self.store.save_query(&query)?;
        Ok(query)
    }

    pub fn delete_query(&self, id: &str) -> Result<()> {
        self.store.delete_query(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pgkrama_core::SslMode;
    use pgkrama_core::credentials::MemorySecretStore;

    fn state() -> AppState {
        AppState::new(
            Arc::new(Store::open_in_memory().unwrap()),
            Arc::new(MemorySecretStore::default()),
            Arc::new(|_| {}),
        )
    }

    fn input(name: &str) -> ConnectionInput {
        ConnectionInput {
            id: None,
            name: name.into(),
            environment: Environment::Production,
            config: ConnectionConfig {
                host: "  db.example.com ".into(),
                port: 5432,
                database: " shop".into(),
                user: "app ".into(),
                ssl_mode: SslMode::VerifyFull,
                ssl_root_cert: Some("   ".into()),
                read_only: false,
                application_name: Some("x".into()),
                connect_timeout_secs: Some(1),
            },
            password: Some("s3cret".into()),
            clear_password: false,
        }
    }

    #[test]
    fn saving_trims_input_and_keeps_the_password_out_of_the_database() {
        let s = state();
        let saved = s.save_connection(input("Shop")).unwrap();
        assert_eq!(
            (saved.config.host.as_str(), saved.config.database.as_str(), saved.config.user.as_str()),
            ("db.example.com", "shop", "app")
        );
        assert_eq!(saved.config.ssl_root_cert, None, "a blank path is no path");
        assert!(saved.has_password);
        assert_eq!(saved.environment, Environment::Production);
        assert_eq!(s.secrets.get(&saved.id).unwrap().as_deref(), Some("s3cret"));
        let json = serde_json::to_string(&saved).unwrap();
        assert!(!json.contains("s3cret") && !json.to_lowercase().contains("password\":\""), "{json}");
        assert!(json.contains("\"hasPassword\":true"));
    }

    #[test]
    fn editing_without_a_new_password_keeps_the_saved_one() {
        let s = state();
        let first = s.save_connection(input("Shop")).unwrap();
        let mut again = input("Shop renamed");
        again.id = Some(first.id.clone());
        again.password = None;
        let second = s.save_connection(again).unwrap();
        assert_eq!(second.id, first.id);
        assert_eq!(second.name, "Shop renamed");
        assert!(second.has_password);
        assert_eq!(s.secrets.get(&first.id).unwrap().as_deref(), Some("s3cret"));

        let mut blank = input("Shop renamed");
        blank.id = Some(first.id.clone());
        blank.password = Some(String::new());
        assert!(s.save_connection(blank).unwrap().has_password, "an empty field does not erase the password");

        let mut forget = input("Shop renamed");
        forget.id = Some(first.id.clone());
        forget.password = None;
        forget.clear_password = true;
        let third = s.save_connection(forget).unwrap();
        assert!(!third.has_password);
        assert_eq!(s.secrets.get(&first.id).unwrap(), None);
    }

    #[test]
    fn validation_messages_say_what_to_fix() {
        let s = state();
        let mut bad = input("");
        assert!(s.save_connection(bad.clone()).unwrap_err().to_string().contains("name"));
        bad = input("x");
        bad.config.host = "  ".into();
        assert!(s.save_connection(bad.clone()).unwrap_err().to_string().contains("host"));
        bad = input("x");
        bad.config.user = "".into();
        assert!(s.save_connection(bad.clone()).unwrap_err().to_string().contains("user"));
        bad = input("x");
        bad.config.database = "".into();
        assert!(s.save_connection(bad.clone()).unwrap_err().to_string().contains("database"));
        bad = input("x");
        bad.config.port = 0;
        assert!(s.save_connection(bad).unwrap_err().to_string().contains("port"));
        assert!(s.connections().unwrap().is_empty(), "nothing was saved");
    }

    #[tokio::test]
    async fn deleting_removes_the_password_too() {
        let s = state();
        let saved = s.save_connection(input("Shop")).unwrap();
        s.delete_connection(&saved.id).await.unwrap();
        assert!(s.connections().unwrap().is_empty());
        assert_eq!(s.secrets.get(&saved.id).unwrap(), None);
    }

    #[test]
    fn only_ddl_triggers_a_catalog_refresh() {
        for verb in ["CREATE", "ALTER", "DROP", "DO"] {
            assert!(changes_catalog(verb), "{verb}");
        }
        for verb in ["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "SHOW", "SET", "BEGIN", "COMMIT", "EXPLAIN", ""] {
            assert!(!changes_catalog(verb), "{verb}");
        }
    }

    #[test]
    fn using_a_connection_that_is_not_open_is_a_clear_error() {
        let s = state();
        assert!(s.catalog_get("nope").unwrap_err().to_string().contains("not open"));
        assert!(s.tab("nope").err().unwrap().to_string().contains("session has ended"));
    }
}
