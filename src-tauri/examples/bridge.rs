use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, Method, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{Stream, StreamExt};
use pgkrama_core::credentials::MemorySecretStore;
use pgkrama_core::edit::Change;
use pgkrama_core::events::{EventSink, QueryEvent};
use pgkrama_core::splitter;
use pgkrama_core::store::{SavedQuery, Store};
use pgkrama_core::table::TableRequest;
use pgkrama_core::{Error, ErrorPayload, Result};
use pgkrama_lib::api::{AppEvent, AppState};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc};
use tokio_stream::wrappers::{BroadcastStream, UnboundedReceiverStream};
use tower_http::cors::CorsLayer;

struct Bridge {
    app: AppState,
    events: broadcast::Sender<String>,
}

fn arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T> {
    serde_json::from_value(args.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|e| Error::Invalid(format!("bad argument {key:?}: {e}")))
}

fn text(args: &Value, key: &str) -> Result<String> {
    arg(args, key)
}

fn json_of<T: serde::Serialize>(result: Result<T>) -> Result<Value> {
    result.and_then(|v| serde_json::to_value(v).map_err(|e| Error::Internal(e.to_string())))
}

fn envelope(result: Result<Value>) -> Json<Value> {
    match result {
        Ok(value) => Json(json!({ "ok": true, "value": value })),
        Err(e) => Json(json!({ "ok": false, "error": ErrorPayload::from(&e) })),
    }
}

async fn rpc(State(b): State<Arc<Bridge>>, Path(command): Path<String>, Json(a): Json<Value>) -> Json<Value> {
    let app = &b.app;
    let result: Result<Value> = async {
        match command.as_str() {
            "reset" => {
                app.close_all().await;
                for c in app.connections()? {
                    app.delete_connection(&c.id).await?;
                }
                Ok(Value::Null)
            }
            "connections_list" => json_of(app.connections()),
            "connection_save" => json_of(app.save_connection(arg(&a, "input")?)),
            "connection_delete" => json_of(app.delete_connection(&text(&a, "id")?).await),
            "connection_test" => json_of(app.test_connection(arg(&a, "input")?).await),
            "connection_open" => json_of(app.open_connection(&text(&a, "id")?).await),
            "connection_close" => json_of(app.close_connection(&text(&a, "id")?).await),
            "catalog_get" => json_of(app.catalog_get(&text(&a, "connectionId")?)),
            "catalog_refresh" => json_of(app.refresh_catalog(&text(&a, "connectionId")?).await),
            "session_open" => json_of(app.open_session(&text(&a, "connectionId")?).await),
            "session_close" => {
                app.close_session(&text(&a, "sessionId")?).await;
                Ok(Value::Null)
            }
            "query_cancel" => json_of(app.cancel(&text(&a, "sessionId")?).await),
            "statement_at" => Ok(json!(splitter::span_at(&text(&a, "sql")?, arg::<usize>(&a, "cursor")?))),
            "changes_preview" => {
                let changes: Vec<Change> = arg(&a, "changes")?;
                json_of(app.preview_changes(
                    &text(&a, "connectionId")?,
                    &text(&a, "schema")?,
                    &text(&a, "table")?,
                    &changes,
                ))
            }
            "changes_apply" => {
                let changes: Vec<Change> = arg(&a, "changes")?;
                let hash: Option<String> = arg(&a, "reviewedHash")?;
                json_of(
                    app.apply_changes(
                        &text(&a, "sessionId")?,
                        &text(&a, "schema")?,
                        &text(&a, "table")?,
                        changes,
                        hash,
                    )
                    .await,
                )
            }
            "history_list" => {
                let connection: Option<String> = arg(&a, "connectionId")?;
                let search: Option<String> = arg(&a, "search")?;
                json_of(app.history(connection.as_deref(), search.as_deref(), arg(&a, "limit")?))
            }
            "history_clear" => {
                let connection: Option<String> = arg(&a, "connectionId")?;
                json_of(app.clear_history(connection.as_deref()))
            }
            "saved_queries_list" => {
                let connection: Option<String> = arg(&a, "connectionId")?;
                json_of(app.saved_queries(connection.as_deref()))
            }
            "saved_query_save" => json_of(app.save_query(arg::<SavedQuery>(&a, "query")?)),
            "saved_query_delete" => json_of(app.delete_query(&text(&a, "id")?)),
            other => Err(Error::Invalid(format!("unknown command {other:?}"))),
        }
    }
    .await;
    envelope(result)
}

struct LineSink(mpsc::UnboundedSender<String>);

impl EventSink for LineSink {
    fn emit(&self, event: QueryEvent) {
        let _ = self.0.send(json!({ "event": event }).to_string());
    }
}

async fn stream_command(State(b): State<Arc<Bridge>>, Path(command): Path<String>, Json(a): Json<Value>) -> Response {
    let (tx, rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let sink = LineSink(tx.clone());
        let result: Result<()> = async {
            let sid = text(&a, "sessionId")?;
            match command.as_str() {
                "query_run" => b.app.run(&sid, &text(&a, "sql")?, &sink).await,
                "query_fetch_more" => b.app.fetch_more(&sid, arg(&a, "cursorId")?, &sink).await,
                "table_open" => {
                    let request: TableRequest = arg(&a, "request")?;
                    b.app.open_table(&sid, &text(&a, "schema")?, &text(&a, "table")?, request, &sink).await
                }
                other => Err(Error::Invalid(format!("unknown streaming command {other:?}"))),
            }
        }
        .await;
        let last = match result {
            Ok(()) => json!({ "done": true }),
            Err(e) => json!({ "error": ErrorPayload::from(&e) }),
        };
        let _ = tx.send(last.to_string());
    });
    let body = Body::from_stream(UnboundedReceiverStream::new(rx).map(|line| Ok::<_, Infallible>(format!("{line}\n"))));
    ([(header::CONTENT_TYPE, "application/x-ndjson"), (header::CACHE_CONTROL, "no-store")], body).into_response()
}

async fn events(State(b): State<Arc<Bridge>>) -> Sse<impl Stream<Item = std::result::Result<Event, Infallible>>> {
    let stream = BroadcastStream::new(b.events.subscribe())
        .filter_map(|m| async move { m.ok().map(|line| Ok(Event::default().data(line))) });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::args().skip_while(|a| a != "--port").nth(1).and_then(|p| p.parse().ok()).unwrap_or(4310);

    let (events_tx, _) = broadcast::channel::<String>(64);
    let hook = {
        let tx = events_tx.clone();
        Arc::new(move |e: AppEvent| {
            let line = match e {
                AppEvent::SessionStatus(p) => json!({ "type": "session-status", "payload": p }),
                AppEvent::CatalogChanged { connection_id } => {
                    json!({ "type": "catalog-changed", "payload": connection_id })
                }
            };
            let _ = tx.send(line.to_string());
        })
    };
    let app =
        AppState::new(Arc::new(Store::open_in_memory().expect("store")), Arc::new(MemorySecretStore::default()), hook);
    let bridge = Arc::new(Bridge { app, events: events_tx });

    let cors = CorsLayer::new()
        .allow_origin([
            "http://localhost:1420".parse::<HeaderValue>().unwrap(),
            "http://127.0.0.1:1420".parse().unwrap(),
        ])
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE]);

    let router = Router::new()
        .route("/health", get(|| async { "pgkrama test bridge" }))
        .route("/rpc/{command}", post(rpc))
        .route("/stream/{command}", post(stream_command))
        .route("/events", get(events))
        .layer(cors)
        .with_state(bridge);

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr).await.expect("bind");
    println!("bridge listening on http://{addr}");
    axum::serve(listener, router).await.expect("serve");
}
