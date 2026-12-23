use crate::api::{AppState, ConnectionInput, OpenedConnection, SessionOpened, TestResult};
use pgkrama_core::Result;
use pgkrama_core::catalog::Catalog;
use pgkrama_core::edit::{ApplyOutcome, Change, Plan};
use pgkrama_core::events::{EventSink, QueryEvent};
use pgkrama_core::splitter::{self, StatementSpan};
use pgkrama_core::store::{HistoryEntry, SavedConnection, SavedQuery};
use pgkrama_core::table::TableRequest;
use tauri::State;
use tauri::ipc::Channel;

struct ChannelSink(Channel<QueryEvent>);

impl EventSink for ChannelSink {
    fn emit(&self, event: QueryEvent) {
        if let Err(e) = self.0.send(event) {
            tracing::debug!("event channel closed: {e}");
        }
    }
}

#[tauri::command]
pub fn connections_list(state: State<'_, AppState>) -> Result<Vec<SavedConnection>> {
    state.connections()
}

#[tauri::command]
pub fn connection_save(state: State<'_, AppState>, input: ConnectionInput) -> Result<SavedConnection> {
    state.save_connection(input)
}

#[tauri::command]
pub async fn connection_delete(state: State<'_, AppState>, id: String) -> Result<()> {
    state.delete_connection(&id).await
}

#[tauri::command]
pub async fn connection_test(state: State<'_, AppState>, input: ConnectionInput) -> Result<TestResult> {
    state.test_connection(input).await
}

#[tauri::command]
pub async fn connection_open(state: State<'_, AppState>, id: String) -> Result<OpenedConnection> {
    state.open_connection(&id).await
}

#[tauri::command]
pub async fn connection_close(state: State<'_, AppState>, id: String) -> Result<()> {
    state.close_connection(&id).await
}

#[tauri::command]
pub fn catalog_get(state: State<'_, AppState>, connection_id: String) -> Result<Catalog> {
    state.catalog_get(&connection_id)
}

#[tauri::command]
pub async fn catalog_refresh(state: State<'_, AppState>, connection_id: String) -> Result<Catalog> {
    state.refresh_catalog(&connection_id).await
}

#[tauri::command]
pub async fn session_open(state: State<'_, AppState>, connection_id: String) -> Result<SessionOpened> {
    state.open_session(&connection_id).await
}

#[tauri::command]
pub async fn session_close(state: State<'_, AppState>, session_id: String) -> Result<()> {
    state.close_session(&session_id).await;
    Ok(())
}

#[tauri::command]
pub async fn query_run(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
    on_event: Channel<QueryEvent>,
) -> Result<()> {
    state.run(&session_id, &sql, &ChannelSink(on_event)).await
}

#[tauri::command]
pub async fn query_fetch_more(
    state: State<'_, AppState>,
    session_id: String,
    cursor_id: u64,
    on_event: Channel<QueryEvent>,
) -> Result<()> {
    state.fetch_more(&session_id, cursor_id, &ChannelSink(on_event)).await
}

#[tauri::command]
pub async fn query_cancel(state: State<'_, AppState>, session_id: String) -> Result<()> {
    state.cancel(&session_id).await
}

#[tauri::command]
pub fn statement_at(sql: String, cursor: usize) -> Option<StatementSpan> {
    splitter::span_at(&sql, cursor)
}

#[tauri::command]
pub async fn table_open(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    request: TableRequest,
    on_event: Channel<QueryEvent>,
) -> Result<()> {
    state.open_table(&session_id, &schema, &table, request, &ChannelSink(on_event)).await
}

#[tauri::command]
pub fn changes_preview(
    state: State<'_, AppState>,
    connection_id: String,
    schema: String,
    table: String,
    changes: Vec<Change>,
) -> Result<Plan> {
    state.preview_changes(&connection_id, &schema, &table, &changes)
}

#[tauri::command]
pub async fn changes_apply(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    changes: Vec<Change>,
    reviewed_hash: Option<String>,
) -> Result<ApplyOutcome> {
    state.apply_changes(&session_id, &schema, &table, changes, reviewed_hash).await
}

#[tauri::command]
pub fn history_list(
    state: State<'_, AppState>,
    connection_id: Option<String>,
    search: Option<String>,
    limit: usize,
) -> Result<Vec<HistoryEntry>> {
    state.history(connection_id.as_deref(), search.as_deref(), limit)
}

#[tauri::command]
pub fn history_clear(state: State<'_, AppState>, connection_id: Option<String>) -> Result<()> {
    state.clear_history(connection_id.as_deref())
}

#[tauri::command]
pub fn saved_queries_list(state: State<'_, AppState>, connection_id: Option<String>) -> Result<Vec<SavedQuery>> {
    state.saved_queries(connection_id.as_deref())
}

#[tauri::command]
pub fn saved_query_save(state: State<'_, AppState>, query: SavedQuery) -> Result<SavedQuery> {
    state.save_query(query)
}

#[tauri::command]
pub fn saved_query_delete(state: State<'_, AppState>, id: String) -> Result<()> {
    state.delete_query(&id)
}
