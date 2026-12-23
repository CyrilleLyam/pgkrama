use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SslMode {
    Disable,
    Require,
    VerifyCa,
    #[default]
    VerifyFull,
}

fn default_port() -> u16 {
    5432
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub database: String,
    pub user: String,
    #[serde(default)]
    pub ssl_mode: SslMode,
    #[serde(default)]
    pub ssl_root_cert: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub application_name: Option<String>,
    #[serde(default)]
    pub connect_timeout_secs: Option<u64>,
}

impl ConnectionConfig {
    pub fn unix_socket_dir(&self) -> Option<PathBuf> {
        self.host.starts_with('/').then(|| PathBuf::from(&self.host))
    }

    pub fn unix_socket_path(&self) -> Option<PathBuf> {
        self.unix_socket_dir().map(|dir| dir.join(format!(".s.PGSQL.{}", self.port)))
    }

    pub fn is_local(&self) -> bool {
        is_loopback_host(&self.host)
    }

    pub fn display_target(&self) -> String {
        if self.unix_socket_dir().is_some() {
            format!("{}/{}", self.host, self.database)
        } else {
            format!("{}:{}/{}", self.host, self.port, self.database)
        }
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    h.starts_with('/') || h.eq_ignore_ascii_case("localhost") || h == "::1" || h.starts_with("127.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_detection() {
        for h in ["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "/tmp", "/var/run/postgresql"] {
            assert!(is_loopback_host(h), "{h}");
        }
        for h in ["db.example.com", "10.0.0.5", "192.168.1.2", "localhost.example.com", ""] {
            assert!(!is_loopback_host(h), "{h}");
        }
    }

    #[test]
    fn unix_socket_path() {
        let cfg = ConnectionConfig {
            host: "/tmp".into(),
            port: 5433,
            database: "d".into(),
            user: "u".into(),
            ssl_mode: SslMode::Disable,
            ssl_root_cert: None,
            read_only: false,
            application_name: None,
            connect_timeout_secs: None,
        };
        assert_eq!(cfg.unix_socket_path().unwrap(), PathBuf::from("/tmp/.s.PGSQL.5433"));
    }

    #[test]
    fn deserializes_with_defaults() {
        let cfg: ConnectionConfig = serde_json::from_str(r#"{"host":"h","database":"d","user":"u"}"#).unwrap();
        assert_eq!(cfg.port, 5432);
        assert_eq!(cfg.ssl_mode, SslMode::VerifyFull, "verification is on unless switched off");
        assert!(!cfg.read_only);
    }
}
