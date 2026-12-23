use pgkrama_core::ConnectionConfig;
use pgkrama_core::SslMode;
use pgkrama_core::VecSink;
use pgkrama_core::credentials::MemorySecretStore;
use pgkrama_core::edit::{ApplyOutcome, CellInput, Change, ColumnEdit, KeyValue};
use pgkrama_core::events::QueryEvent;
use pgkrama_core::store::{Environment, Store};
use pgkrama_core::table::{Filter, FilterOp, TableRequest};
use pgkrama_lib::api::{AppEvent, AppState, ConnectionInput};
use std::sync::{Arc, Mutex};

struct Db {
    host: String,
    port: u16,
    user: String,
    password: String,
    dbname: String,
}

fn test_db() -> Option<Db> {
    let raw = match std::env::var("PGKRAMA_TEST_PG") {
        Ok(v) => v,
        Err(_) => {
            assert!(
                !std::env::var("PGKRAMA_REQUIRE_DB").is_ok_and(|v| !v.is_empty()),
                "PGKRAMA_TEST_PG is required here"
            );
            return None;
        }
    };
    let get = |key: &str| raw.split_whitespace().find_map(|p| p.strip_prefix(&format!("{key}=")).map(String::from));
    Some(Db {
        host: get("host").unwrap_or("127.0.0.1".into()),
        port: get("port").and_then(|p| p.parse().ok()).unwrap_or(5432),
        user: get("user").unwrap_or("postgres".into()),
        password: get("password").unwrap_or_default(),
        dbname: get("dbname").unwrap_or("postgres".into()),
    })
}

fn input(db: &Db, id: Option<&str>, password: Option<&str>) -> ConnectionInput {
    ConnectionInput {
        id: id.map(String::from),
        name: "Test server".into(),
        environment: Environment::Staging,
        config: ConnectionConfig {
            host: db.host.clone(),
            port: db.port,
            database: db.dbname.clone(),
            user: db.user.clone(),
            ssl_mode: SslMode::Disable,
            ssl_root_cert: None,
            read_only: false,
            application_name: None,
            connect_timeout_secs: None,
        },
        password: password.map(String::from),
        clear_password: false,
    }
}

fn unique() -> String {
    format!(
        "app_flow_{}_{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos()
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_browse_edit_and_leave_an_audit_trail() {
    let Some(db) = test_db() else {
        eprintln!("skipped: set PGKRAMA_TEST_PG");
        return;
    };
    let events: Arc<Mutex<Vec<String>>> = Arc::default();
    let hook = {
        let events = events.clone();
        Arc::new(move |e: AppEvent| events.lock().unwrap().push(format!("{e:?}")))
    };
    let state = AppState::new(Arc::new(Store::open_in_memory().unwrap()), Arc::new(MemorySecretStore::default()), hook);

    let saved = state.save_connection(input(&db, None, Some(&db.password))).unwrap();
    assert!(saved.has_password);
    let tested = state.test_connection(input(&db, Some(&saved.id), None)).await.expect("the saved password is used");
    assert!(tested.server_version.starts_with(|c: char| c.is_ascii_digit()), "{}", tested.server_version);
    assert!(!tested.encrypted);

    let opened = state.open_connection(&saved.id).await.unwrap();
    for payload in
        [serde_json::to_string(&opened).unwrap(), serde_json::to_string(&state.connections().unwrap()).unwrap()]
    {
        assert!(!payload.contains(&db.password), "the password must never reach the UI");
    }
    assert!(opened.catalog.find("pg_catalog", "pg_class").is_some());

    let session = state.open_session(&saved.id).await.unwrap();
    let sid = session.session_id;
    let schema = unique();

    let sink = VecSink::new();
    state
        .run(
            &sid,
            &format!(
                "create schema {schema}; create table {schema}.items (id int primary key, name text, qty int); \
                 insert into {schema}.items select g, 'item ' || g, g * 10 from generate_series(1, 25) g"
            ),
            &sink,
        )
        .await
        .unwrap();
    assert!(sink.error().is_none(), "{:?}", sink.error());
    assert!(events.lock().unwrap().iter().any(|e| e.contains("CatalogChanged")), "{:?}", events.lock().unwrap());
    let catalog = state.catalog_get(&saved.id).unwrap();
    let items = catalog.find(&schema, "items").expect("new table is in the refreshed catalog");
    assert!(items.editable);

    let sink = VecSink::new();
    let request = TableRequest {
        filters: vec![Filter { column: "qty".into(), op: FilterOp::Ge, value: Some("200".into()) }],
        sort: vec![],
    };
    state.open_table(&sid, &schema, "items", request, &sink).await.unwrap();
    assert_eq!(sink.rows().len(), 6, "items 20..25");
    assert_eq!(sink.columns().unwrap().iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "name", "qty"]);

    let changes = vec![
        Change::Update {
            id: "u1".into(),
            key: vec![KeyValue { column: "id".into(), value: "20".into() }],
            edits: vec![ColumnEdit {
                column: "name".into(),
                original: Some("item 20".into()),
                value: CellInput::Text { value: "renamed".into() },
            }],
        },
        Change::Delete { id: "d1".into(), key: vec![KeyValue { column: "id".into(), value: "25".into() }] },
    ];
    let plan = state.preview_changes(&saved.id, &schema, "items", &changes).unwrap();
    assert_eq!(plan.changes.len(), 2);
    assert!(plan.changes[0].display_sql.starts_with(&format!("update {schema}.items set name = 'renamed'")));

    let tampered = state.apply_changes(&sid, &schema, "items", changes.clone(), Some("0000000000000000".into())).await;
    assert!(tampered.is_err());

    let outcome = state.apply_changes(&sid, &schema, "items", changes.clone(), Some(plan.hash.clone())).await.unwrap();
    match outcome {
        ApplyOutcome::Saved { changes } => assert_eq!(changes.len(), 2),
        other => panic!("{other:?}"),
    }

    match state.apply_changes(&sid, &schema, "items", changes[..1].to_vec(), None).await.unwrap() {
        ApplyOutcome::Conflict { matched: 0, .. } => {}
        other => panic!("{other:?}"),
    }

    let history = state.history(Some(&saved.id), None, 20).unwrap();
    assert!(history.iter().any(|h| h.sql.contains("create schema") && h.error.is_none()));
    assert!(
        history.iter().any(|h| h.sql.contains("renamed")
            && h.sql.contains("delete from")
            && h.error.is_none()
            && h.rows == Some(2))
    );
    assert!(history.iter().any(|h| h.error.as_deref().is_some_and(|e| e.contains("Nothing was saved"))));

    let sink = VecSink::new();
    state.run(&sid, "select g from generate_series(1, 2500) g", &sink).await.unwrap();
    let cursor = sink.events().iter().rev().find_map(|e| match e {
        QueryEvent::StatementDone { cursor_id, .. } => *cursor_id,
        _ => None,
    });
    let cursor = cursor.expect("1000 rows loaded, more available");
    state.fetch_more(&sid, cursor, &sink).await.unwrap();
    assert_eq!(sink.rows().len(), 2000);

    state.run(&sid, &format!("drop schema {schema} cascade"), &VecSink::new()).await.unwrap();
    state.close_connection(&saved.id).await.unwrap();
    assert!(state.open_session(&saved.id).await.is_err(), "a closed connection has no sessions");
    state.delete_connection(&saved.id).await.unwrap();
    assert!(state.connections().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_password_is_reported_as_a_database_error() {
    let Some(db) = test_db() else { return };
    let state = AppState::new(
        Arc::new(Store::open_in_memory().unwrap()),
        Arc::new(MemorySecretStore::default()),
        Arc::new(|_| {}),
    );
    let err = state.test_connection(input(&db, None, Some("definitely-wrong"))).await.unwrap_err();
    assert_eq!(err.db_info().map(|d| d.code.as_str()), Some("28P01"), "{err}");
}

async fn backends(db: &Db) -> i64 {
    use pgkrama_core::{Session, SessionOptions};
    let config = ConnectionConfig {
        host: db.host.clone(),
        port: db.port,
        database: db.dbname.clone(),
        user: db.user.clone(),
        ssl_mode: SslMode::Disable,
        ssl_root_cert: None,
        read_only: false,
        application_name: Some("pgkrama-observer".into()),
        connect_timeout_secs: Some(5),
    };
    let observer = Session::connect(&config, Some(&db.password), SessionOptions::default()).await.unwrap();
    let sink = VecSink::new();
    observer.run_script("select count(*) from pg_stat_activity where application_name = 'pgkrama'", &sink).await;
    sink.rows()[0][0].as_deref().unwrap().parse().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_everything_releases_the_servers_connections() {
    let Some(db) = test_db() else { return };
    let state = AppState::new(
        Arc::new(Store::open_in_memory().unwrap()),
        Arc::new(MemorySecretStore::default()),
        Arc::new(|_| {}),
    );
    let before = backends(&db).await;

    let saved = state.save_connection(input(&db, None, Some(&db.password))).unwrap();
    state.open_connection(&saved.id).await.unwrap();
    for _ in 0..3 {
        state.open_session(&saved.id).await.unwrap();
    }
    assert!(backends(&db).await >= before + 4, "a catalog session and three tab sessions are open");

    state.close_all().await;
    let mut after = i64::MAX;
    for _ in 0..40 {
        after = backends(&db).await;
        if after <= before {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(after <= before, "{after} backends left, {before} before");
    assert!(state.open_session(&saved.id).await.is_err(), "nothing is open any more");
}
