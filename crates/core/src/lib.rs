#![deny(unsafe_code)]

pub mod catalog;
pub mod config;
pub mod connect;
pub mod credentials;
pub mod edit;
pub mod error;
pub mod events;
pub mod quote;
pub mod session;
pub mod sniff;
pub mod splitter;
pub mod store;
pub mod table;
pub mod tls;

pub use config::{ConnectionConfig, SslMode};
pub use error::{DbErrorInfo, Error, ErrorPayload, Result};
pub use events::{ColumnInfo, EventSink, QueryEvent, VecSink};
pub use session::{QuerySpec, Session, SessionOptions};
pub use sniff::TxStatus;
