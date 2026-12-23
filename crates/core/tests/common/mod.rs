#![allow(dead_code)]

use pgkrama_core::catalog::{self, Catalog, Relation};
use pgkrama_core::events::{Cell, EventSink, QueryEvent};
use pgkrama_core::table::{TableRequest, build_table_query};
use pgkrama_core::{ConnectionConfig, ErrorPayload, Session, SessionOptions, SslMode, VecSink};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct TestDb {
    pub config: ConnectionConfig,
    pub password: String,
}

pub fn test_db() -> Option<TestDb> {
    db_from_env("PGKRAMA_TEST_PG")
}

pub fn tls_db() -> Option<(TestDb, String)> {
    let db = db_from_env("PGKRAMA_TEST_PG_TLS")?;
    let ca = std::env::var("PGKRAMA_TEST_PG_CA").expect("PGKRAMA_TEST_PG_CA must accompany PGKRAMA_TEST_PG_TLS");
    Some((db, ca))
}

fn db_from_env(var: &str) -> Option<TestDb> {
    let raw = match std::env::var(var) {
        Ok(v) => v,
        Err(_) => {
            if std::env::var("PGKRAMA_REQUIRE_DB").is_ok_and(|v| !v.is_empty()) {
                panic!("{var} is not set, but PGKRAMA_REQUIRE_DB demands a database");
            }
            return None;
        }
    };
    let mut host = "127.0.0.1".to_string();
    let mut port = 5432u16;
    let (mut user, mut password, mut dbname) = ("postgres".to_string(), String::new(), "postgres".to_string());
    for pair in raw.split_whitespace() {
        let Some((k, v)) = pair.split_once('=') else { continue };
        match k {
            "host" => host = v.into(),
            "port" => port = v.parse().expect("port"),
            "user" => user = v.into(),
            "password" => password = v.into(),
            "dbname" => dbname = v.into(),
            _ => {}
        }
    }
    Some(TestDb {
        config: ConnectionConfig {
            host,
            port,
            database: dbname,
            user,
            ssl_mode: SslMode::Disable,
            ssl_root_cert: None,
            read_only: false,
            application_name: Some("pgkrama-tests".into()),
            connect_timeout_secs: Some(10),
        },
        password,
    })
}

#[macro_export]
macro_rules! tls_db_or_skip {
    () => {
        match $crate::common::tls_db() {
            Some(pair) => pair,
            None => {
                eprintln!("skipped: set PGKRAMA_TEST_PG_TLS (see scripts/test-db.sh tls-up)");
                return;
            }
        }
    };
}

#[macro_export]
macro_rules! db_or_skip {
    () => {
        match $crate::common::test_db() {
            Some(db) => db,
            None => {
                eprintln!("skipped: set PGKRAMA_TEST_PG (see scripts/test-db.sh)");
                return;
            }
        }
    };
}

impl TestDb {
    pub async fn connect(&self) -> Arc<Session> {
        self.connect_with(SessionOptions::default()).await
    }

    pub async fn connect_with(&self, opts: SessionOptions) -> Arc<Session> {
        Session::connect(&self.config, Some(&self.password), opts).await.expect("connect")
    }
}

pub async fn run(session: &Session, sql: &str) -> VecSink {
    let sink = VecSink::new();
    session.run_script(sql, &sink).await;
    sink
}

pub async fn rows(session: &Session, sql: &str) -> Vec<Vec<Option<String>>> {
    let sink = run(session, sql).await;
    if let Some(e) = sink.error() {
        panic!("{sql}\n=> {}", e.message);
    }
    sink.rows()
}

pub async fn scalar(session: &Session, sql: &str) -> Option<String> {
    rows(session, sql).await.into_iter().next().and_then(|r| r.into_iter().next()).flatten()
}

pub async fn error_of(session: &Session, sql: &str) -> ErrorPayload {
    let sink = run(session, sql).await;
    sink.error().unwrap_or_else(|| panic!("expected an error from: {sql}"))
}

#[derive(Default)]
pub struct CountingSink {
    pub rows: AtomicU64,
    pub batches: AtomicU64,
    pub cursor: Mutex<Option<u64>>,
    pub error: Mutex<Option<ErrorPayload>>,
    pub first_page_ms: AtomicU64,
}

impl CountingSink {
    pub fn cursor(&self) -> Option<u64> {
        *self.cursor.lock().unwrap()
    }
}

impl EventSink for CountingSink {
    fn emit(&self, event: QueryEvent) {
        match event {
            QueryEvent::Rows { rows, .. } => {
                self.rows.fetch_add(rows.len() as u64, Ordering::Relaxed);
                self.batches.fetch_add(1, Ordering::Relaxed);
            }
            QueryEvent::StatementDone { cursor_id, first_page_ms, .. } => {
                *self.cursor.lock().unwrap() = cursor_id;
                self.first_page_ms.store(first_page_ms, Ordering::Relaxed);
            }
            QueryEvent::PageDone { cursor_id, .. } => *self.cursor.lock().unwrap() = cursor_id,
            QueryEvent::Error { error, .. } => *self.error.lock().unwrap() = Some(error),
            _ => {}
        }
    }
}

pub fn unique(prefix: &str) -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    static N: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().subsec_nanos();
    format!("{prefix}_{}_{}_{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed), nanos)
}

pub struct Fixture {
    pub db: TestDb,
    pub schema: String,
    pub session: Arc<Session>,
}

impl Fixture {
    pub async fn new(db: &TestDb) -> Fixture {
        let schema = unique("pgk_t");
        let session = db.connect().await;
        run(&session, &format!("create schema {schema}")).await;
        Fixture { db: db.clone(), schema, session }
    }

    pub async fn sql(&self, sql: &str) {
        let sink = run(&self.session, &sql.replace("{s}", &self.schema)).await;
        if let Some(e) = sink.error() {
            panic!("{sql}\n=> {}", e.message);
        }
    }

    pub async fn catalog(&self) -> Catalog {
        catalog::load(&self.session).await.expect("catalog")
    }

    pub async fn cleanup(self) {
        run(&self.session, &format!("drop schema {} cascade", self.schema)).await;
    }
}

pub async fn load_all(session: &Session, relation: &Relation, request: &TableRequest) -> Vec<Vec<Cell>> {
    let spec = build_table_query(relation, request).unwrap();
    let sink = VecSink::new();
    session.run_query(spec, &sink).await;
    let mut cursor = open_cursor(&sink);
    while let Some(id) = cursor {
        session.fetch_more(id, &sink).await;
        cursor = open_cursor(&sink);
    }
    if let Some(e) = sink.error() {
        panic!("loading {}: {}", relation.name, e.message);
    }
    sink.rows()
}

fn open_cursor(sink: &VecSink) -> Option<u64> {
    sink.events().iter().rev().find_map(|e| match e {
        QueryEvent::StatementDone { cursor_id, .. } | QueryEvent::PageDone { cursor_id, .. } => Some(*cursor_id),
        _ => None,
    })?
}
