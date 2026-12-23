use serde::{Deserialize, Serialize};
use std::error::Error as StdError;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbErrorInfo {
    pub severity: String,
    pub code: String,
    pub message: String,
    pub detail: Option<String>,
    pub hint: Option<String>,
    pub position: Option<u32>,
    pub schema: Option<String>,
    pub table: Option<String>,
    pub column: Option<String>,
    pub constraint: Option<String>,
    pub context: Option<String>,
}

impl DbErrorInfo {
    pub(crate) fn from_db_error(e: &tokio_postgres::error::DbError) -> Self {
        use tokio_postgres::error::ErrorPosition;
        let position = match e.position() {
            Some(ErrorPosition::Original(p)) => Some(*p),
            _ => None,
        };
        DbErrorInfo {
            severity: e.severity().to_string(),
            code: e.code().code().to_string(),
            message: e.message().to_string(),
            detail: e.detail().map(str::to_string),
            hint: e.hint().map(str::to_string),
            position,
            schema: e.schema().map(str::to_string),
            table: e.table().map(str::to_string),
            column: e.column().map(str::to_string),
            constraint: e.constraint().map(str::to_string),
            context: e.where_().map(str::to_string),
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.code == "57014"
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{}", .0.message)]
    Db(Box<DbErrorInfo>),
    #[error("could not connect: {0}")]
    Connect(String),
    #[error("TLS error: {0}")]
    Tls(String),
    #[error("the connection to the database was lost")]
    ConnectionClosed,
    #[error("{0}")]
    Invalid(String),
    #[error("the result cursor was closed; run the query again to load more rows")]
    CursorClosed,
    #[error("{0}")]
    Internal(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn db_info(&self) -> Option<&DbErrorInfo> {
        match self {
            Error::Db(info) => Some(info),
            _ => None,
        }
    }
}

impl From<tokio_postgres::Error> for Error {
    fn from(e: tokio_postgres::Error) -> Self {
        if let Some(db) = e.as_db_error() {
            return Error::Db(Box::new(DbErrorInfo::from_db_error(db)));
        }
        if e.is_closed() {
            return Error::ConnectionClosed;
        }
        Error::Connect(describe(&e))
    }
}

pub(crate) fn describe(e: &(dyn StdError + 'static)) -> String {
    let mut text = e.to_string();
    let mut source = e.source();
    while let Some(s) = source {
        let part = s.to_string();
        if !text.contains(&part) {
            text.push_str(": ");
            text.push_str(&part);
        }
        source = s.source();
    }
    text
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    pub kind: String,
    pub message: String,
    pub db: Option<DbErrorInfo>,
    pub offset: Option<u32>,
}

impl From<&Error> for ErrorPayload {
    fn from(e: &Error) -> Self {
        let kind = match e {
            Error::Db(_) => "db",
            Error::Connect(_) => "connect",
            Error::Tls(_) => "tls",
            Error::ConnectionClosed => "closed",
            Error::Invalid(_) => "invalid",
            Error::CursorClosed => "cursorClosed",
            Error::Internal(_) => "internal",
        };
        ErrorPayload { kind: kind.to_string(), message: e.to_string(), db: e.db_info().cloned(), offset: None }
    }
}

impl From<Error> for ErrorPayload {
    fn from(e: Error) -> Self {
        (&e).into()
    }
}

impl Serialize for Error {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        ErrorPayload::from(self).serialize(s)
    }
}
