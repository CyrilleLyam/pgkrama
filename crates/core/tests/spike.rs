mod common;

use common::*;
use pgkrama_core::events::QueryEvent;
use pgkrama_core::{QuerySpec, SessionOptions, TxStatus};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

#[tokio::test(flavor = "multi_thread")]
async fn transaction_status_follows_the_server() {
    let db = db_or_skip!();
    let s = db.connect().await;
    assert_eq!(s.tx_status(), TxStatus::Idle);

    run(&s, "begin").await;
    assert_eq!(s.tx_status(), TxStatus::InTransaction);

    let sink = run(&s, "select 1/0").await;
    assert_eq!(sink.error().unwrap().db.unwrap().code, "22012");
    assert_eq!(s.tx_status(), TxStatus::Failed, "an error inside BEGIN fails the block");

    let e = error_of(&s, "select 1").await;
    assert_eq!(e.db.unwrap().code, "25P02");
    assert_eq!(s.tx_status(), TxStatus::Failed);

    run(&s, "rollback").await;
    assert_eq!(s.tx_status(), TxStatus::Idle);

    run(&s, "begin; savepoint a; select 1/0").await;
    assert_eq!(s.tx_status(), TxStatus::Failed);
    run(&s, "rollback to savepoint a").await;
    assert_eq!(s.tx_status(), TxStatus::InTransaction);
    run(&s, "commit").await;
    assert_eq!(s.tx_status(), TxStatus::Idle);

    run(&s, "begin").await;
    let in_block = scalar(&s, "select (transaction_timestamp() < statement_timestamp())::text").await;
    assert_eq!(in_block.as_deref(), Some("true"));
    run(&s, "rollback").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn values_stay_text() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let r = rows(
        &s,
        "select 9007199254740993::int8, 1.10::numeric(5,2), '{\"a\": 1.0,  \"b\":[1,2]}'::json, \
         null::text, 'é😀'::text, 1e308::float8, '2026-12-22 21:58:03+07'::timestamptz at time zone 'UTC'",
    )
    .await;
    let row = &r[0];
    assert_eq!(row[0].as_deref(), Some("9007199254740993"), "past 2^53, no rounding");
    assert_eq!(row[1].as_deref(), Some("1.10"), "numeric scale is kept");
    assert_eq!(row[2].as_deref(), Some("{\"a\": 1.0,  \"b\":[1,2]}"), "json text is verbatim");
    assert_eq!(row[3], None, "NULL is not the string 'NULL'");
    assert_eq!(row[4].as_deref(), Some("é😀"));
    assert_eq!(row[5].as_deref(), Some("1e+308"));
    assert_eq!(row[6].as_deref(), Some("2026-12-22 14:58:03"));
}

#[tokio::test(flavor = "multi_thread")]
async fn describes_column_types() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let sink = run(&s, "select 1::int8 as a, 'x'::text as b, now() as c, '{}'::jsonb as d, 1.5::numeric as e").await;
    let cols = sink.columns().unwrap();
    let described: Vec<_> = cols.iter().map(|c| (c.name.as_str(), c.type_name.as_str())).collect();
    assert_eq!(described, [("a", "int8"), ("b", "text"), ("c", "timestamptz"), ("d", "jsonb"), ("e", "numeric")]);
}

#[tokio::test(flavor = "multi_thread")]
async fn pages_a_million_rows_and_leaves_no_transaction_behind() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let sql = "select g as id, md5(g::text) as hash, (g::numeric / 7)::numeric(20,6) as ratio from generate_series(1, 1000000) g";

    let started = Instant::now();
    let sink = Arc::new(CountingSink::default());
    s.run_script(sql, sink.as_ref()).await;
    assert!(sink.error.lock().unwrap().is_none(), "{:?}", sink.error.lock().unwrap());
    let first_page = started.elapsed();
    assert_eq!(sink.rows.load(Ordering::Relaxed), 1000, "first page is exactly one page");
    let cursor = sink.cursor().expect("a cursor stays open for the rest");
    assert_eq!(s.tx_status(), TxStatus::InTransaction, "the runner holds a transaction while paging");

    let mut pages = 1;
    let mut slowest_page = Duration::ZERO;
    while let Some(id) = sink.cursor() {
        let t = Instant::now();
        s.fetch_more(id, sink.as_ref()).await;
        slowest_page = slowest_page.max(t.elapsed());
        assert!(sink.error.lock().unwrap().is_none(), "{:?}", sink.error.lock().unwrap());
        pages += 1;
        assert_eq!(id, cursor, "one cursor serves every page");
    }
    let total = started.elapsed();

    assert_eq!(sink.rows.load(Ordering::Relaxed), 1_000_000);
    assert_eq!(pages, 1001, "1000 full pages plus the empty page that proves the end");
    assert_eq!(s.tx_status(), TxStatus::Idle, "the transaction the runner opened is committed");

    eprintln!(
        "SPIKE 1M rows: first page {} ms (server-reported {} ms), slowest page {} ms, total {:.2} s, {} batches",
        first_page.as_millis(),
        sink.first_page_ms.load(Ordering::Relaxed),
        slowest_page.as_millis(),
        total.as_secs_f64(),
        sink.batches.load(Ordering::Relaxed),
    );
    assert!(first_page < Duration::from_secs(2), "first rows must appear quickly, took {first_page:?}");
    assert!(slowest_page < Duration::from_secs(2), "no page may stall the UI, slowest {slowest_page:?}");

    assert_eq!(scalar(&s, "select 41 + 1").await.as_deref(), Some("42"));
}

#[tokio::test(flavor = "multi_thread")]
async fn page_contents_are_complete_and_ordered() {
    let db = db_or_skip!();
    let s = db.connect_with(SessionOptions { page_size: 100, batch_rows: 30, ..Default::default() }).await;
    let sink = pgkrama_core::VecSink::new();
    s.run_script("select g from generate_series(1, 450) g", &sink).await;
    let mut cursor = latest_cursor(&sink);
    while let Some(id) = cursor {
        s.fetch_more(id, &sink).await;
        cursor = latest_cursor(&sink);
    }
    let values: Vec<i64> = sink.rows().iter().map(|r| r[0].as_deref().unwrap().parse().unwrap()).collect();
    assert_eq!(values, (1..=450).collect::<Vec<_>>());
}

fn latest_cursor(sink: &pgkrama_core::VecSink) -> Option<u64> {
    sink.events().iter().rev().find_map(|e| match e {
        QueryEvent::StatementDone { cursor_id, .. } | QueryEvent::PageDone { cursor_id, .. } => Some(*cursor_id),
        _ => None,
    })?
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_stops_a_running_fetch_and_the_session_stays_usable() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let observer = db.connect().await;

    let runner = {
        let s = s.clone();
        tokio::spawn(async move {
            let sink = pgkrama_core::VecSink::new();
            let t = Instant::now();
            s.run_script("select pg_sleep(60)", &sink).await;
            (sink, t.elapsed())
        })
    };

    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(s.is_running());
    let cancelled_at = Instant::now();
    s.cancel().await.expect("cancel request");
    let (sink, ran_for) = runner.await.unwrap();
    let reaction = cancelled_at.elapsed();

    let error = sink.error().expect("the statement fails");
    assert!(error.db.as_ref().is_some_and(|d| d.is_cancelled()), "{error:?}");
    assert!(ran_for < Duration::from_secs(5), "ran for {ran_for:?}");
    eprintln!("SPIKE cancel: statement stopped {} ms after the request", reaction.as_millis());
    assert!(reaction < Duration::from_secs(2));

    assert_eq!(s.tx_status(), TxStatus::Idle);
    assert_eq!(scalar(&s, "select 'alive'").await.as_deref(), Some("alive"));
    let state = scalar(
        &observer,
        "select state || '/' || coalesce(xact_start::text, 'no-xact') from pg_stat_activity \
         where application_name = 'pgkrama-tests' and pid <> pg_backend_pid() \
         and query not like 'select ''alive''%' order by backend_start limit 1",
    )
    .await;
    eprintln!("SPIKE backend state after cancel: {state:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_interrupts_the_direct_path_too() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let runner = {
        let s = s.clone();
        tokio::spawn(async move {
            let sink = pgkrama_core::VecSink::new();
            s.run_script("explain analyze select pg_sleep(60)", &sink).await;
            sink
        })
    };
    tokio::time::sleep(Duration::from_millis(400)).await;
    s.cancel().await.unwrap();
    let sink = runner.await.unwrap();
    assert!(sink.error().unwrap().db.unwrap().is_cancelled());
    assert_eq!(s.tx_status(), TxStatus::Idle);
    assert_eq!(scalar(&s, "select 1").await.as_deref(), Some("1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_when_nothing_runs_does_nothing() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let sink = pgkrama_core::VecSink::new();
    s.run_script("select g from generate_series(1, 5000) g", &sink).await;
    let cursor = latest_cursor(&sink).expect("cursor open");

    s.cancel().await.unwrap();
    s.cancel().await.unwrap();
    s.fetch_more(cursor, &sink).await;
    assert!(sink.error().is_none(), "{:?}", sink.error());
    assert_eq!(sink.rows().len(), 2000);
    assert_eq!(scalar(&s, "select 7").await.as_deref(), Some("7"));
}

#[tokio::test(flavor = "multi_thread")]
async fn cursor_inside_a_user_transaction_leaves_it_alone() {
    let db = db_or_skip!();
    let s = db.connect().await;

    run(&s, "begin").await;
    run(&s, "create temp table pgk_t as select g as id from generate_series(1, 2500) g").await;
    let sink = pgkrama_core::VecSink::new();
    s.run_script("select * from pgk_t order by id", &sink).await;
    assert!(sink.error().is_none(), "{:?}", sink.error());
    assert_eq!(s.tx_status(), TxStatus::InTransaction);

    let mut cursor = latest_cursor(&sink);
    while let Some(id) = cursor {
        s.fetch_more(id, &sink).await;
        cursor = latest_cursor(&sink);
    }
    assert_eq!(sink.rows().len(), 2500);
    assert_eq!(s.tx_status(), TxStatus::InTransaction, "the runner must not end the user's transaction");

    assert_eq!(scalar(&s, "select count(*) from pgk_t").await.as_deref(), Some("2500"));
    run(&s, "rollback").await;
    assert_eq!(s.tx_status(), TxStatus::Idle);
    let e = error_of(&s, "select * from pgk_t").await;
    assert_eq!(e.db.unwrap().code, "42P01", "rolled back with the transaction");
}

#[tokio::test(flavor = "multi_thread")]
async fn user_settings_stick_to_the_session() {
    let db = db_or_skip!();
    let s = db.connect().await;
    run(&s, "set search_path to pg_catalog").await;
    run(&s, "set time zone 'Asia/Phnom_Penh'").await;
    assert_eq!(scalar(&s, "show timezone").await.as_deref(), Some("Asia/Phnom_Penh"));
    assert_eq!(scalar(&s, "show search_path").await.as_deref(), Some("pg_catalog"));
    let other = db.connect().await;
    assert_ne!(scalar(&other, "show search_path").await.as_deref(), Some("pg_catalog"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_statement_closes_the_previous_cursor() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let sink = pgkrama_core::VecSink::new();
    s.run_script("select g from generate_series(1, 5000) g", &sink).await;
    let old = latest_cursor(&sink).unwrap();
    assert_eq!(s.tx_status(), TxStatus::InTransaction);

    assert_eq!(scalar(&s, "select 2").await.as_deref(), Some("2"));
    assert_eq!(s.tx_status(), TxStatus::Idle);

    let after = pgkrama_core::VecSink::new();
    s.fetch_more(old, &after).await;
    assert_eq!(after.error().unwrap().kind, "cursorClosed");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_idle_cursor_is_closed_so_vacuum_is_not_held_back() {
    let db = db_or_skip!();
    let statuses = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = statuses.clone();
    let s = db
        .connect_with(SessionOptions {
            idle_close: Duration::from_millis(300),
            on_status: Some(Arc::new(move |st| seen.lock().unwrap().push(st))),
            ..Default::default()
        })
        .await;

    let sink = pgkrama_core::VecSink::new();
    s.run_script("select g from generate_series(1, 5000) g", &sink).await;
    let cursor = latest_cursor(&sink).unwrap();
    assert_eq!(s.tx_status(), TxStatus::InTransaction);

    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        s.fetch_more(cursor, &sink).await;
    }
    assert_eq!(s.tx_status(), TxStatus::InTransaction, "still in use");

    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(s.tx_status(), TxStatus::Idle, "idle cursor closed, transaction committed");
    let notices = statuses.lock().unwrap().clone();
    assert!(notices.iter().any(|n| n.reason == "idle-close" && !n.cursor_open), "{notices:?}");

    let after = pgkrama_core::VecSink::new();
    s.fetch_more(cursor, &after).await;
    assert_eq!(after.error().unwrap().kind, "cursorClosed");
}

#[tokio::test(flavor = "multi_thread")]
async fn data_modifying_statements_stream_directly_and_commit() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let table = unique("pgk_direct");
    run(&s, &format!("create table public.{table} (id int primary key, v text)")).await;

    let sink =
        run(&s, &format!("insert into public.{table} select g, 'v' || g from generate_series(1, 5) g returning id, v"))
            .await;
    assert_eq!(sink.rows().len(), 5);
    let done = sink.events().into_iter().find_map(|e| match e {
        QueryEvent::StatementDone { command_rows, has_more, cursor_id, verb, .. } => {
            Some((command_rows, has_more, cursor_id, verb))
        }
        _ => None,
    });
    assert_eq!(done, Some((5, false, None, "INSERT".to_string())));
    assert_eq!(s.tx_status(), TxStatus::Idle, "autocommit: nothing left open");

    let sink =
        run(&s, &format!("with d as (delete from public.{table} where id <= 2 returning id) select count(*) from d"))
            .await;
    assert_eq!(sink.rows()[0][0].as_deref(), Some("2"));
    assert_eq!(
        scalar(&s, &format!("select count(*) from public.{table}")).await.as_deref(),
        Some("3"),
        "the CTE's delete was committed"
    );

    let sink = run(&s, &format!("update public.{table} set v = 'x'")).await;
    assert!(sink.columns().is_none());
    assert!(sink.events().iter().any(|e| matches!(e, QueryEvent::StatementDone { command_rows: 3, .. })));

    run(&s, &format!("drop table public.{table}")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn huge_direct_results_are_capped_but_the_statement_completes() {
    let db = db_or_skip!();
    let s = db.connect_with(SessionOptions { max_direct_rows: 1000, ..Default::default() }).await;
    let table = unique("pgk_cap");
    run(&s, &format!("create table public.{table} (id int)")).await;

    let sink =
        run(&s, &format!("insert into public.{table} select g from generate_series(1, 20000) g returning id")).await;
    assert_eq!(sink.rows().len(), 1000);
    let done = sink.events().into_iter().find_map(|e| match e {
        QueryEvent::StatementDone { command_rows, truncated, rows_returned, .. } => {
            Some((command_rows, truncated, rows_returned))
        }
        _ => None,
    });
    assert_eq!(done, Some((20000, true, 1000)), "everything was inserted, only the display was capped");
    assert_eq!(scalar(&s, &format!("select count(*) from public.{table}")).await.as_deref(), Some("20000"));
    run(&s, &format!("drop table public.{table}")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn scripts_stop_at_the_first_error_and_point_at_it() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let script = "select 1; selec 2; select 3";
    let sink = run(&s, script).await;
    let events = sink.events();

    assert!(events.iter().any(|e| matches!(e, QueryEvent::StatementDone { index: 0, .. })));
    let error = events.iter().find_map(|e| match e {
        QueryEvent::Error { index, error } => Some((*index, error.clone())),
        _ => None,
    });
    let (index, error) = error.expect("syntax error");
    assert_eq!(index, 1);
    assert_eq!(error.db.as_ref().unwrap().code, "42601");
    assert_eq!(error.offset, Some(10), "points at 'selec' in the whole script");
    assert!(
        !events.iter().any(|e| matches!(e, QueryEvent::StatementStart { index: 2, .. })),
        "statement 3 must not run"
    );
    assert!(matches!(events.last(), Some(QueryEvent::ScriptDone { failed: true, statements: 3, .. })));
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_carry_position_detail_and_hint() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let e = error_of(&s, "select * from does_not_exist").await;
    let db_error = e.db.unwrap();
    assert_eq!(db_error.code, "42P01");
    assert_eq!(db_error.position, Some(15));
    assert_eq!(e.offset, Some(14));

    let e = error_of(&s, "select '😀😀', nope").await;
    let db_error = e.db.unwrap();
    assert_eq!(db_error.code, "42703");
    assert_eq!(db_error.position, Some(14));
    assert_eq!(e.offset, Some(15), "each emoji is two UTF-16 units but one character");
}

#[tokio::test(flavor = "multi_thread")]
async fn notices_are_delivered() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let sink = run(&s, "do $$ begin raise notice 'hello %', 42; end $$").await;
    let notice = sink.events().into_iter().find_map(|e| match e {
        QueryEvent::Notice { notice } => Some(notice),
        _ => None,
    });
    assert_eq!(notice.unwrap().message, "hello 42");
}

#[tokio::test(flavor = "multi_thread")]
async fn parameterized_reads_page_through_a_cursor() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let sink = pgkrama_core::VecSink::new();
    s.run_query(
        QuerySpec {
            sql: "select g, g::text as t from generate_series(1, 100) g where g >= $1::text::int4 and g::text <> $2::text".into(),
            params: vec!["95".into(), "97".into()],
        },
        &sink,
    )
    .await;
    assert!(sink.error().is_none(), "{:?}", sink.error());
    let got: Vec<_> = sink.rows().iter().map(|r| r[0].clone().unwrap()).collect();
    assert_eq!(got, ["95", "96", "98", "99", "100"]);
    assert_eq!(s.tx_status(), TxStatus::Idle);

    let bad = pgkrama_core::VecSink::new();
    s.run_query(QuerySpec { sql: "select 1 where $1::text::int4 = 1".into(), params: vec!["abc".into()] }, &bad).await;
    assert_eq!(bad.error().unwrap().db.unwrap().code, "22P02");
    assert_eq!(s.tx_status(), TxStatus::Idle);
}

#[tokio::test(flavor = "multi_thread")]
async fn constructs_that_cannot_be_cursors_still_run() {
    let db = db_or_skip!();
    let s = db.connect().await;
    let table = unique("pgk_into");
    run(&s, &format!("select 1 as a into public.{table}")).await;
    assert_eq!(scalar(&s, &format!("select a from public.{table}")).await.as_deref(), Some("1"));
    run(&s, &format!("drop table public.{table}")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn read_only_connections_refuse_writes() {
    let db = db_or_skip!();
    let mut cfg = db.config.clone();
    cfg.read_only = true;
    let s = pgkrama_core::Session::connect(&cfg, Some(&db.password), SessionOptions::default()).await.unwrap();
    assert!(s.info().read_only);

    let e = error_of(&s, "create table public.pgk_read_only_probe (a int)").await;
    assert_eq!(e.db.unwrap().code, "25006");
    assert_eq!(scalar(&s, "select 1").await.as_deref(), Some("1"), "reads still work");
    assert_eq!(s.tx_status(), TxStatus::Idle);

    run(&s, "set default_transaction_read_only = off").await;
    let table = unique("pgk_ro_off");
    run(&s, &format!("create table public.{table} (a int)")).await;
    run(&s, &format!("drop table public.{table}")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn connection_failures_are_reported_clearly() {
    let db = db_or_skip!();

    let mut wrong_password = db.config.clone();
    wrong_password.application_name = None;
    let e = pgkrama_core::Session::connect(&wrong_password, Some("definitely-wrong"), SessionOptions::default())
        .await
        .err()
        .unwrap();
    assert_eq!(e.db_info().map(|d| d.code.as_str()), Some("28P01"), "{e}");

    let mut no_such_db = db.config.clone();
    no_such_db.database = "no_such_database_here".into();
    let e =
        pgkrama_core::Session::connect(&no_such_db, Some(&db.password), SessionOptions::default()).await.err().unwrap();
    assert_eq!(e.db_info().map(|d| d.code.as_str()), Some("3D000"), "{e}");

    let mut refused = db.config.clone();
    refused.port = 1;
    let e =
        pgkrama_core::Session::connect(&refused, Some(&db.password), SessionOptions::default()).await.err().unwrap();
    assert!(e.to_string().contains("could not connect"), "{e}");
}

#[tokio::test(flavor = "multi_thread")]
async fn two_sessions_of_one_connection_format_values_identically() {
    let db = db_or_skip!();
    let a = db.connect().await;
    let b = db.connect().await;
    assert!(a.info().same_formatting(b.info()));
    assert!(a.info().server_version_num >= 150000, "tests expect PostgreSQL 15 or newer");
}
