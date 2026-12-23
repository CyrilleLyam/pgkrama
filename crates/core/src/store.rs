use crate::config::{ConnectionConfig, SslMode};
use crate::error::{Error, Result};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const HISTORY_LIMIT: i64 = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Environment {
    #[default]
    Local,
    Staging,
    Production,
}

impl Environment {
    fn as_str(self) -> &'static str {
        match self {
            Environment::Local => "local",
            Environment::Staging => "staging",
            Environment::Production => "production",
        }
    }

    fn parse(s: &str) -> Environment {
        match s {
            "staging" => Environment::Staging,
            "production" => Environment::Production,
            _ => Environment::Local,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedConnection {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub environment: Environment,
    pub config: ConnectionConfig,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub connection_id: String,
    pub sql: String,
    pub ran_at: i64,
    pub duration_ms: Option<i64>,
    pub rows: Option<i64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedQuery {
    pub id: String,
    pub connection_id: Option<String>,
    pub name: String,
    pub sql: String,
    pub updated_at: i64,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn db_error(e: rusqlite::Error) -> Error {
    Error::Internal(format!("local database: {e}"))
}

pub struct Store {
    conn: Mutex<Connection>,
}

const SCHEMA_VERSION: i64 = 1;

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| Error::Internal(format!("cannot create {}: {e}", dir.display())))?;
        }
        Self::init(Connection::open(path).map_err(db_error)?)
    }

    pub fn open_in_memory() -> Result<Store> {
        Self::init(Connection::open_in_memory().map_err(db_error)?)
    }

    fn init(conn: Connection) -> Result<Store> {
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;")
            .map_err(db_error)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(db_error)?;
        if version > SCHEMA_VERSION {
            return Err(Error::Internal(format!(
                "the local database was written by a newer version of the app (schema {version}, this build knows {SCHEMA_VERSION})"
            )));
        }
        if version < 1 {
            conn.execute_batch(
                "BEGIN;
                 CREATE TABLE connections (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   environment TEXT NOT NULL DEFAULT 'local',
                   host TEXT NOT NULL,
                   port INTEGER NOT NULL,
                   database TEXT NOT NULL,
                   user TEXT NOT NULL,
                   ssl_mode TEXT NOT NULL,
                   ssl_root_cert TEXT,
                   read_only INTEGER NOT NULL DEFAULT 0,
                   password_saved INTEGER NOT NULL DEFAULT 0,
                   sort_order INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   last_used_at INTEGER
                 );
                 CREATE TABLE history (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   connection_id TEXT NOT NULL,
                   sql TEXT NOT NULL,
                   ran_at INTEGER NOT NULL,
                   duration_ms INTEGER,
                   rows INTEGER,
                   error TEXT
                 );
                 CREATE INDEX history_by_connection ON history (connection_id, id DESC);
                 CREATE TABLE saved_queries (
                   id TEXT PRIMARY KEY,
                   connection_id TEXT,
                   name TEXT NOT NULL,
                   sql TEXT NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 PRAGMA user_version = 1;
                 COMMIT;",
            )
            .map_err(db_error)?;
        }
        Ok(Store { conn: Mutex::new(conn) })
    }

    fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn read_connection(r: &rusqlite::Row<'_>) -> rusqlite::Result<SavedConnection> {
        let ssl: String = r.get("ssl_mode")?;
        let ssl_mode = match ssl.as_str() {
            "disable" => SslMode::Disable,
            "require" => SslMode::Require,
            "verify-ca" => SslMode::VerifyCa,
            _ => SslMode::VerifyFull,
        };
        Ok(SavedConnection {
            id: r.get("id")?,
            name: r.get("name")?,
            environment: Environment::parse(&r.get::<_, String>("environment")?),
            config: ConnectionConfig {
                host: r.get("host")?,
                port: r.get::<_, i64>("port")? as u16,
                database: r.get("database")?,
                user: r.get("user")?,
                ssl_mode,
                ssl_root_cert: r.get("ssl_root_cert")?,
                read_only: r.get::<_, i64>("read_only")? != 0,
                application_name: None,
                connect_timeout_secs: None,
            },
            has_password: r.get::<_, i64>("password_saved")? != 0,
            sort_order: r.get("sort_order")?,
            created_at: r.get("created_at")?,
            last_used_at: r.get("last_used_at")?,
        })
    }

    pub fn connections(&self) -> Result<Vec<SavedConnection>> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare("SELECT * FROM connections ORDER BY sort_order, name COLLATE NOCASE, created_at")
            .map_err(db_error)?;
        let rows = stmt.query_map([], Self::read_connection).map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
    }

    pub fn connection(&self, id: &str) -> Result<Option<SavedConnection>> {
        self.conn()
            .query_row("SELECT * FROM connections WHERE id = ?1", [id], Self::read_connection)
            .optional()
            .map_err(db_error)
    }

    pub fn save_connection(&self, c: &SavedConnection) -> Result<()> {
        let ssl = match c.config.ssl_mode {
            SslMode::Disable => "disable",
            SslMode::Require => "require",
            SslMode::VerifyCa => "verify-ca",
            SslMode::VerifyFull => "verify-full",
        };
        let created = if c.created_at == 0 { now_ms() } else { c.created_at };
        self.conn()
            .execute(
                "INSERT INTO connections (id, name, environment, host, port, database, user, ssl_mode, ssl_root_cert,
                                          read_only, password_saved, sort_order, created_at, last_used_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name, environment = excluded.environment, host = excluded.host,
                   port = excluded.port, database = excluded.database, user = excluded.user,
                   ssl_mode = excluded.ssl_mode, ssl_root_cert = excluded.ssl_root_cert,
                   read_only = excluded.read_only, password_saved = excluded.password_saved,
                   sort_order = excluded.sort_order",
                params![
                    c.id,
                    c.name,
                    c.environment.as_str(),
                    c.config.host,
                    c.config.port as i64,
                    c.config.database,
                    c.config.user,
                    ssl,
                    c.config.ssl_root_cert,
                    c.config.read_only as i64,
                    c.has_password as i64,
                    c.sort_order,
                    created,
                    c.last_used_at,
                ],
            )
            .map_err(db_error)?;
        Ok(())
    }

    pub fn set_password_saved(&self, id: &str, saved: bool) -> Result<()> {
        self.conn()
            .execute("UPDATE connections SET password_saved = ?2 WHERE id = ?1", params![id, saved as i64])
            .map_err(db_error)?;
        Ok(())
    }

    pub fn touch_connection(&self, id: &str) -> Result<()> {
        self.conn()
            .execute("UPDATE connections SET last_used_at = ?2 WHERE id = ?1", params![id, now_ms()])
            .map_err(db_error)?;
        Ok(())
    }

    pub fn delete_connection(&self, id: &str) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db_error)?;
        tx.execute("DELETE FROM history WHERE connection_id = ?1", [id]).map_err(db_error)?;
        tx.execute("DELETE FROM saved_queries WHERE connection_id = ?1", [id]).map_err(db_error)?;
        tx.execute("DELETE FROM connections WHERE id = ?1", [id]).map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    pub fn add_history(
        &self,
        connection_id: &str,
        sql: &str,
        duration_ms: Option<i64>,
        rows: Option<i64>,
        error: Option<&str>,
    ) -> Result<()> {
        if sql.trim().is_empty() {
            return Ok(());
        }
        let conn = self.conn();
        conn.execute(
            "INSERT INTO history (connection_id, sql, ran_at, duration_ms, rows, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![connection_id, sql, now_ms(), duration_ms, rows, error],
        )
        .map_err(db_error)?;
        conn.execute(
            "DELETE FROM history WHERE id <= (SELECT id FROM history ORDER BY id DESC LIMIT 1 OFFSET ?1)",
            [HISTORY_LIMIT],
        )
        .map_err(db_error)?;
        Ok(())
    }

    pub fn history(
        &self,
        connection_id: Option<&str>,
        search: Option<&str>,
        limit: usize,
    ) -> Result<Vec<HistoryEntry>> {
        let pattern = search
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{}%", s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")));
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT id, connection_id, sql, ran_at, duration_ms, rows, error FROM history
                 WHERE (?1 IS NULL OR connection_id = ?1) AND (?2 IS NULL OR sql LIKE ?2 ESCAPE '\\')
                 ORDER BY id DESC LIMIT ?3",
            )
            .map_err(db_error)?;
        let rows = stmt
            .query_map(params![connection_id, pattern, limit as i64], |r| {
                Ok(HistoryEntry {
                    id: r.get(0)?,
                    connection_id: r.get(1)?,
                    sql: r.get(2)?,
                    ran_at: r.get(3)?,
                    duration_ms: r.get(4)?,
                    rows: r.get(5)?,
                    error: r.get(6)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
    }

    pub fn clear_history(&self, connection_id: Option<&str>) -> Result<()> {
        self.conn()
            .execute("DELETE FROM history WHERE (?1 IS NULL OR connection_id = ?1)", [connection_id])
            .map_err(db_error)?;
        Ok(())
    }

    pub fn saved_queries(&self, connection_id: Option<&str>) -> Result<Vec<SavedQuery>> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT id, connection_id, name, sql, updated_at FROM saved_queries
                 WHERE (?1 IS NULL OR connection_id IS NULL OR connection_id = ?1)
                 ORDER BY name COLLATE NOCASE",
            )
            .map_err(db_error)?;
        let rows = stmt
            .query_map([connection_id], |r| {
                Ok(SavedQuery {
                    id: r.get(0)?,
                    connection_id: r.get(1)?,
                    name: r.get(2)?,
                    sql: r.get(3)?,
                    updated_at: r.get(4)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
    }

    pub fn save_query(&self, q: &SavedQuery) -> Result<()> {
        self.conn()
            .execute(
                "INSERT INTO saved_queries (id, connection_id, name, sql, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET connection_id = excluded.connection_id, name = excluded.name,
                   sql = excluded.sql, updated_at = excluded.updated_at",
                params![q.id, q.connection_id, q.name, q.sql, now_ms()],
            )
            .map_err(db_error)?;
        Ok(())
    }

    pub fn delete_query(&self, id: &str) -> Result<()> {
        self.conn().execute("DELETE FROM saved_queries WHERE id = ?1", [id]).map_err(db_error)?;
        Ok(())
    }

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        self.conn()
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()
            .map_err(db_error)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.conn()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map_err(db_error)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str, name: &str) -> SavedConnection {
        SavedConnection {
            id: id.into(),
            name: name.into(),
            environment: Environment::Production,
            config: ConnectionConfig {
                host: "db.example.com".into(),
                port: 5433,
                database: "shop".into(),
                user: "app".into(),
                ssl_mode: SslMode::VerifyCa,
                ssl_root_cert: Some("/etc/ca.pem".into()),
                read_only: true,
                application_name: None,
                connect_timeout_secs: None,
            },
            has_password: true,
            sort_order: 0,
            created_at: 0,
            last_used_at: None,
        }
    }

    #[test]
    fn connections_roundtrip() {
        let s = Store::open_in_memory().unwrap();
        assert!(s.connections().unwrap().is_empty());

        s.save_connection(&sample("a", "Shop")).unwrap();
        let got = s.connection("a").unwrap().unwrap();
        assert_eq!(got.name, "Shop");
        assert_eq!(got.environment, Environment::Production);
        assert_eq!(got.config.port, 5433);
        assert_eq!(got.config.ssl_mode, SslMode::VerifyCa);
        assert_eq!(got.config.ssl_root_cert.as_deref(), Some("/etc/ca.pem"));
        assert!(got.config.read_only && got.has_password);
        assert!(got.created_at > 0);

        let created = got.created_at;
        let mut changed = got.clone();
        changed.name = "Shop (renamed)".into();
        changed.created_at = 12345;
        changed.config.ssl_mode = SslMode::Disable;
        s.save_connection(&changed).unwrap();
        let again = s.connection("a").unwrap().unwrap();
        assert_eq!(again.name, "Shop (renamed)");
        assert_eq!(again.created_at, created);
        assert_eq!(again.config.ssl_mode, SslMode::Disable);

        s.set_password_saved("a", false).unwrap();
        assert!(!s.connection("a").unwrap().unwrap().has_password);
        s.touch_connection("a").unwrap();
        assert!(s.connection("a").unwrap().unwrap().last_used_at.is_some());

        assert!(s.connection("missing").unwrap().is_none());
    }

    #[test]
    fn listing_is_ordered_and_case_insensitive() {
        let s = Store::open_in_memory().unwrap();
        for (id, name) in [("1", "zeta"), ("2", "Alpha"), ("3", "beta")] {
            s.save_connection(&sample(id, name)).unwrap();
        }
        let names: Vec<_> = s.connections().unwrap().into_iter().map(|c| c.name).collect();
        assert_eq!(names, ["Alpha", "beta", "zeta"]);
    }

    #[test]
    fn deleting_a_connection_removes_its_history_and_queries_only() {
        let s = Store::open_in_memory().unwrap();
        s.save_connection(&sample("a", "A")).unwrap();
        s.save_connection(&sample("b", "B")).unwrap();
        s.add_history("a", "select 1", Some(3), Some(1), None).unwrap();
        s.add_history("b", "select 2", None, None, Some("boom")).unwrap();
        for (id, conn) in [("q1", Some("a")), ("q2", Some("b")), ("q3", None)] {
            s.save_query(&SavedQuery {
                id: id.into(),
                connection_id: conn.map(String::from),
                name: id.into(),
                sql: "select 1".into(),
                updated_at: 0,
            })
            .unwrap();
        }
        s.delete_connection("a").unwrap();
        assert!(s.connection("a").unwrap().is_none());
        assert!(s.history(Some("a"), None, 10).unwrap().is_empty());
        assert_eq!(s.history(Some("b"), None, 10).unwrap().len(), 1);
        let ids: Vec<_> = s.saved_queries(None).unwrap().into_iter().map(|q| q.id).collect();
        assert_eq!(ids, ["q2", "q3"], "queries of other connections and global ones survive");
    }

    #[test]
    fn history_search_is_literal_and_newest_first() {
        let s = Store::open_in_memory().unwrap();
        s.add_history("a", "select 100%", None, None, None).unwrap();
        s.add_history("a", "select 1_000", None, None, None).unwrap();
        s.add_history("a", "SELECT name FROM users", Some(12), Some(3), None).unwrap();
        s.add_history("a", "   ", None, None, None).unwrap();

        let all = s.history(Some("a"), None, 10).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].sql, "SELECT name FROM users");
        assert_eq!((all[0].duration_ms, all[0].rows), (Some(12), Some(3)));

        assert_eq!(s.history(None, Some("100%"), 10).unwrap().len(), 1);
        assert_eq!(s.history(None, Some("1_0"), 10).unwrap().len(), 1);
        assert_eq!(s.history(None, Some("%"), 10).unwrap().len(), 1);
        assert_eq!(s.history(None, Some("name from"), 10).unwrap().len(), 1, "case-insensitive");
        assert_eq!(s.history(None, None, 2).unwrap().len(), 2, "limit applies");

        s.clear_history(Some("a")).unwrap();
        assert!(s.history(None, None, 10).unwrap().is_empty());
    }

    #[test]
    fn history_is_capped() {
        let s = Store::open_in_memory().unwrap();
        {
            let conn = s.conn();
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..(HISTORY_LIMIT + 50) {
                tx.execute(
                    "INSERT INTO history (connection_id, sql, ran_at) VALUES ('a', ?1, 0)",
                    [format!("select {i}")],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        s.add_history("a", "select last", None, None, None).unwrap();
        let count: i64 = s.conn().query_row("SELECT count(*) FROM history", [], |r| r.get(0)).unwrap();
        assert_eq!(count, HISTORY_LIMIT);
        assert_eq!(s.history(None, None, 1).unwrap()[0].sql, "select last");
    }

    #[test]
    fn settings_and_unknown_ssl_mode() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.setting("k").unwrap(), None);
        s.set_setting("k", "v1").unwrap();
        s.set_setting("k", "v2").unwrap();
        assert_eq!(s.setting("k").unwrap().as_deref(), Some("v2"));

        s.save_connection(&sample("a", "A")).unwrap();
        s.conn().execute("UPDATE connections SET ssl_mode = 'something-new'", []).unwrap();
        assert_eq!(s.connection("a").unwrap().unwrap().config.ssl_mode, SslMode::VerifyFull);
    }

    #[test]
    fn refuses_a_database_from_the_future() {
        let dir = std::env::temp_dir().join(format!("pgkrama-store-{}", uuid::Uuid::new_v4()));
        let path = dir.join("app.db");
        {
            let s = Store::open(&path).unwrap();
            s.conn().execute_batch("PRAGMA user_version = 99").unwrap();
        }
        let err = Store::open(&path).err().expect("must refuse").to_string();
        assert!(err.contains("newer version"), "{err}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn persists_on_disk() {
        let dir = std::env::temp_dir().join(format!("pgkrama-store-{}", uuid::Uuid::new_v4()));
        let path = dir.join("nested").join("app.db");
        Store::open(&path).unwrap().save_connection(&sample("a", "A")).unwrap();
        assert_eq!(Store::open(&path).unwrap().connections().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
