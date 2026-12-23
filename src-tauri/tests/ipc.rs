use pgkrama_core::credentials::MemorySecretStore;
use pgkrama_core::store::Store;
use pgkrama_lib::api::AppState;
use serde_json::{Value, json};
use std::sync::Arc;
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets};
use tauri::webview::InvokeRequest;
use tauri::{WebviewUrl, WebviewWindow, WebviewWindowBuilder};

fn window() -> WebviewWindow<MockRuntime> {
    let state = AppState::new(
        Arc::new(Store::open_in_memory().unwrap()),
        Arc::new(MemorySecretStore::default()),
        Arc::new(|_| {}),
    );
    let app = mock_builder()
        .manage(state)
        .invoke_handler(pgkrama_lib::handler())
        .build(mock_context(noop_assets()))
        .expect("app");
    let window = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default()).build().expect("window");
    std::mem::forget(app);
    window
}

fn call(window: &WebviewWindow<MockRuntime>, cmd: &str, body: Value) -> Result<Value, Value> {
    call_from(window, if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" }, cmd, body)
}

fn call_from(window: &WebviewWindow<MockRuntime>, origin: &str, cmd: &str, body: Value) -> Result<Value, Value> {
    let request = InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: origin.parse().unwrap(),
        body: InvokeBody::Json(body),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.into(),
    };
    get_ipc_response(window, request).map(|body| match body {
        InvokeResponseBody::Json(text) => serde_json::from_str(&text).expect("JSON response"),
        InvokeResponseBody::Raw(_) => panic!("{cmd}: expected a JSON response"),
    })
}

fn connection_input(host: &str, port: u16, password: Option<&str>) -> Value {
    json!({
        "id": null, "name": "Test server", "environment": "staging",
        "config": { "host": host, "port": port, "database": "postgres", "user": "postgres", "sslMode": "disable", "sslRootCert": null, "readOnly": false },
        "password": password, "clearPassword": false,
    })
}

#[test]
fn every_command_accepts_the_arguments_the_typescript_sends() {
    let w = window();
    let channel = json!("__CHANNEL__:1");
    let calls: Vec<(&str, Value)> = vec![
        ("connections_list", json!({})),
        ("connection_save", json!({ "input": connection_input("127.0.0.1", 1, None) })),
        ("connection_delete", json!({ "id": "nope" })),
        ("connection_test", json!({ "input": connection_input("127.0.0.1", 1, None) })),
        ("connection_open", json!({ "id": "nope" })),
        ("connection_close", json!({ "id": "nope" })),
        ("catalog_get", json!({ "connectionId": "nope" })),
        ("catalog_refresh", json!({ "connectionId": "nope" })),
        ("session_open", json!({ "connectionId": "nope" })),
        ("session_close", json!({ "sessionId": "nope" })),
        ("query_run", json!({ "sessionId": "nope", "sql": "select 1", "onEvent": channel })),
        ("query_fetch_more", json!({ "sessionId": "nope", "cursorId": 1, "onEvent": channel })),
        ("query_cancel", json!({ "sessionId": "nope" })),
        ("statement_at", json!({ "sql": "select 1", "cursor": 3 })),
        (
            "table_open",
            json!({ "sessionId": "nope", "schema": "public", "table": "t", "request": { "filters": [], "sort": [] }, "onEvent": channel }),
        ),
        ("changes_preview", json!({ "connectionId": "nope", "schema": "public", "table": "t", "changes": [] })),
        (
            "changes_apply",
            json!({ "sessionId": "nope", "schema": "public", "table": "t", "changes": [], "reviewedHash": null }),
        ),
        ("history_list", json!({ "connectionId": null, "search": null, "limit": 10 })),
        ("history_clear", json!({ "connectionId": null })),
        ("saved_queries_list", json!({ "connectionId": null })),
        (
            "saved_query_save",
            json!({ "query": { "id": "", "connectionId": null, "name": "q", "sql": "select 1", "updatedAt": 0 } }),
        ),
        ("saved_query_delete", json!({ "id": "x" })),
    ];
    for (cmd, body) in calls {
        match call(&w, cmd, body) {
            Ok(_) => {}
            Err(Value::Object(payload)) => {
                assert!(payload.contains_key("kind") && payload.contains_key("message"), "{cmd}: {payload:?}")
            }
            Err(other) => panic!("{cmd}: arguments were rejected: {other}"),
        }
    }
}

#[test]
fn the_test_can_tell_a_wrong_argument_name_from_a_domain_error() {
    let w = window();
    let wrong = call(&w, "catalog_get", json!({ "connection_id": "nope" })).unwrap_err();
    assert!(wrong.is_string() && wrong.as_str().unwrap().contains("connectionId"), "{wrong}");
    let right = call(&w, "catalog_get", json!({ "connectionId": "nope" })).unwrap_err();
    assert_eq!(right["kind"], "invalid");
    assert!(right["message"].as_str().unwrap().contains("not open"));
}

#[test]
fn responses_have_the_shapes_types_ts_expects() {
    let w = window();
    let saved =
        call(&w, "connection_save", json!({ "input": connection_input("db.example.com", 5432, Some("s3cret")) }))
            .unwrap();
    assert_eq!(saved["name"], "Test server");
    assert_eq!(saved["environment"], "staging");
    assert_eq!(saved["hasPassword"], true);
    assert_eq!(saved["config"]["sslMode"], "disable");
    assert!(saved["createdAt"].as_i64().unwrap() > 0);
    assert!(!saved.to_string().contains("s3cret"), "the password must not come back");

    let list = call(&w, "connections_list", json!({})).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert!(!list.to_string().contains("s3cret"));

    let span = call(&w, "statement_at", json!({ "sql": "select 1; select 'é😀'", "cursor": 20 })).unwrap();
    assert_eq!(span["text"], "select 'é😀'");
    assert_eq!(span["start"], 10);
    assert_eq!(span["info"]["verb"], "SELECT");
    assert_eq!(span["info"]["cursorEligible"], true);
    assert_eq!(call(&w, "statement_at", json!({ "sql": "   ", "cursor": 1 })).unwrap(), Value::Null);

    let query = call(
        &w,
        "saved_query_save",
        json!({ "query": { "id": "", "connectionId": null, "name": "q", "sql": "select 1", "updatedAt": 0 } }),
    )
    .unwrap();
    assert!(!query["id"].as_str().unwrap().is_empty());
    assert_eq!(call(&w, "saved_queries_list", json!({ "connectionId": null })).unwrap().as_array().unwrap().len(), 1);

    let refused = call(&w, "connection_save", json!({ "input": { "name": "", "config": {} } })).unwrap_err();
    assert!(refused.is_string() || refused["kind"] == "invalid", "{refused}");

    call(&w, "connection_delete", json!({ "id": saved["id"] })).unwrap();
    assert_eq!(call(&w, "connections_list", json!({})).unwrap(), json!([]));
}

#[test]
fn a_real_session_through_the_command_layer() {
    let Ok(raw) = std::env::var("PGKRAMA_TEST_PG") else {
        assert!(!std::env::var("PGKRAMA_REQUIRE_DB").is_ok_and(|v| !v.is_empty()), "PGKRAMA_TEST_PG is required here");
        eprintln!("skipped: set PGKRAMA_TEST_PG");
        return;
    };
    let get = |key: &str| {
        raw.split_whitespace().find_map(|p| p.strip_prefix(&format!("{key}=")).map(String::from)).unwrap_or_default()
    };
    let (host, port, password) = (get("host"), get("port").parse::<u16>().unwrap(), get("password"));

    let w = window();
    let saved =
        call(&w, "connection_save", json!({ "input": connection_input(&host, port, Some(&password)) })).unwrap();
    let id = saved["id"].as_str().unwrap().to_string();

    let mut again = connection_input(&host, port, None);
    again["id"] = json!(id);
    let tested = call(&w, "connection_test", json!({ "input": again })).unwrap();
    assert!(tested["serverVersion"].as_str().unwrap().chars().next().unwrap().is_ascii_digit());
    assert_eq!(tested["encrypted"], false);

    let opened = call(&w, "connection_open", json!({ "id": id })).unwrap();
    assert!(!opened.to_string().contains(&password));
    assert!(opened["catalog"]["relations"].as_array().unwrap().iter().any(|r| r["name"] == "pg_class"));
    assert_eq!(opened["catalog"]["searchPath"][0], "public");

    let session = call(&w, "session_open", json!({ "connectionId": id })).unwrap();
    let sid = session["sessionId"].as_str().unwrap().to_string();
    assert_eq!(session["info"]["readOnly"], false);

    let schema = format!("ipc_{}", std::process::id());
    let script = format!(
        "create schema {schema}; create table {schema}.t (id int primary key, v text); insert into {schema}.t values (1, 'a'), (2, 'b')"
    );
    call(&w, "query_run", json!({ "sessionId": sid, "sql": script, "onEvent": "__CHANNEL__:1" })).unwrap();
    let catalog = call(&w, "catalog_get", json!({ "connectionId": id })).unwrap();
    let table = catalog["relations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["schema"] == schema.as_str() && r["name"] == "t")
        .expect("DDL refreshed the catalog");
    assert_eq!(table["editable"], true);
    assert_eq!(table["primaryKey"], json!(["id"]));
    assert_eq!(table["columns"][1]["typeName"], "text");
    assert!(
        table["columns"][0].get("qname").is_none() && table["columns"][0].get("typeSql").is_none(),
        "SQL-building fields stay in Rust"
    );

    let changes = json!([{ "kind": "update", "id": "u:[\"1\"]", "key": [{ "column": "id", "value": "1" }],
                           "edits": [{ "column": "v", "original": "a", "value": { "type": "text", "value": "changed" } }] }]);
    let plan =
        call(&w, "changes_preview", json!({ "connectionId": id, "schema": schema, "table": "t", "changes": changes }))
            .unwrap();
    assert_eq!(plan["changes"][0]["kind"], "update");
    assert!(plan["changes"][0]["displaySql"].as_str().unwrap().contains("set v = 'changed'"));
    let hash = plan["hash"].as_str().unwrap();

    let stale = call(
        &w,
        "changes_apply",
        json!({ "sessionId": sid, "schema": schema, "table": "t", "changes": changes, "reviewedHash": "0000000000000000" }),
    );
    assert_eq!(stale.unwrap_err()["kind"], "invalid");

    let saved_changes = call(
        &w,
        "changes_apply",
        json!({ "sessionId": sid, "schema": schema, "table": "t", "changes": changes, "reviewedHash": hash }),
    )
    .unwrap();
    assert_eq!(saved_changes["status"], "saved");
    assert_eq!(saved_changes["changes"][0]["row"], json!(["1", "changed"]));
    assert_eq!(saved_changes["changes"][0]["key"], json!(["1"]));

    let conflict = call(
        &w,
        "changes_apply",
        json!({ "sessionId": sid, "schema": schema, "table": "t", "changes": changes, "reviewedHash": null }),
    )
    .unwrap();
    assert_eq!(conflict["status"], "conflict");
    assert_eq!(conflict["matched"], 0);
    assert_eq!(conflict["current"], json!(["1", "changed"]));
    assert_eq!(conflict["changeId"], "u:[\"1\"]");

    let history = call(&w, "history_list", json!({ "connectionId": id, "search": "changed", "limit": 10 })).unwrap();
    assert!(
        history
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["sql"].as_str().unwrap().contains("set v = 'changed'") && h["error"].is_null())
    );

    call(
        &w,
        "query_run",
        json!({ "sessionId": sid, "sql": format!("drop schema {schema} cascade"), "onEvent": "__CHANNEL__:2" }),
    )
    .unwrap();
    call(&w, "session_close", json!({ "sessionId": sid })).unwrap();
    call(&w, "connection_close", json!({ "id": id })).unwrap();
    call(&w, "connection_delete", json!({ "id": id })).unwrap();
}

#[test]
fn a_page_from_another_origin_cannot_call_commands() {
    let w = window();
    for origin in ["https://evil.example/", "http://localhost:8080/", "https://tauri.localhost/"] {
        for cmd in ["connections_list", "connection_open", "query_run", "changes_apply"] {
            let result = call_from(
                &w,
                origin,
                cmd,
                json!({ "id": "x", "sessionId": "x", "sql": "select 1", "schema": "s", "table": "t", "changes": [], "onEvent": "__CHANNEL__:1" }),
            );
            let refusal = result.expect_err(&format!("{cmd} from {origin} must be refused"));
            assert!(refusal.as_str().is_some_and(|m| m.contains("not allowed")), "{cmd} from {origin}: {refusal}");
        }
    }
    assert!(call(&w, "connections_list", json!({})).is_ok());
}
