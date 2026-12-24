use crate::error::ErrorPayload;
use crate::sniff::TxStatus;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;

pub type Cell = Option<String>;
pub type Row = Vec<Cell>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub type_name: String,
    pub type_oid: u32,
    #[serde(default)]
    pub table_oid: u32,
    #[serde(default)]
    pub column_id: i16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeInfo {
    pub severity: String,
    pub code: String,
    pub message: String,
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "event", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum QueryEvent {
    StatementStart {
        index: usize,
        verb: String,
    },
    Columns {
        index: usize,
        columns: Vec<ColumnInfo>,
    },
    Rows {
        index: usize,
        rows: Vec<Row>,
    },
    StatementDone {
        index: usize,
        verb: String,
        command_rows: u64,
        rows_returned: u64,
        has_more: bool,
        cursor_id: Option<u64>,
        truncated: bool,
        first_page_ms: u64,
        elapsed_ms: u64,
        tx_status: TxStatus,
    },
    PageDone {
        index: usize,
        rows_returned: u64,
        has_more: bool,
        cursor_id: Option<u64>,
        elapsed_ms: u64,
        tx_status: TxStatus,
    },
    Error {
        index: usize,
        error: ErrorPayload,
    },
    Notice {
        notice: NoticeInfo,
    },
    ScriptDone {
        statements: usize,
        failed: bool,
        elapsed_ms: u64,
        tx_status: TxStatus,
    },
}

pub trait EventSink: Send + Sync {
    fn emit(&self, event: QueryEvent);
}

impl<F> EventSink for F
where
    F: Fn(QueryEvent) + Send + Sync,
{
    fn emit(&self, event: QueryEvent) {
        self(event)
    }
}

#[derive(Default)]
pub struct VecSink(Mutex<Vec<QueryEvent>>);

impl VecSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn events(&self) -> Vec<QueryEvent> {
        self.0.lock().unwrap().clone()
    }

    pub fn take(&self) -> Vec<QueryEvent> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }

    pub fn rows(&self) -> Vec<Row> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                QueryEvent::Rows { rows, .. } => Some(rows.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    }

    pub fn columns(&self) -> Option<Vec<ColumnInfo>> {
        self.0.lock().unwrap().iter().rev().find_map(|e| match e {
            QueryEvent::Columns { columns, .. } => Some(columns.clone()),
            _ => None,
        })
    }

    pub fn error(&self) -> Option<ErrorPayload> {
        self.0.lock().unwrap().iter().find_map(|e| match e {
            QueryEvent::Error { error, .. } => Some(error.clone()),
            _ => None,
        })
    }
}

impl EventSink for VecSink {
    fn emit(&self, event: QueryEvent) {
        self.0.lock().unwrap().push(event);
    }
}
