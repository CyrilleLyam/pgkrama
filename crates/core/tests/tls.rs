mod common;

use common::*;
use pgkrama_core::{Error, Session, SessionOptions, SslMode, TxStatus};
use std::time::Duration;

async fn connect(db: &TestDb, host: &str, mode: SslMode, ca: Option<&str>) -> Result<std::sync::Arc<Session>, Error> {
    let mut cfg = db.config.clone();
    cfg.host = host.into();
    cfg.ssl_mode = mode;
    cfg.ssl_root_cert = ca.map(String::from);
    Session::connect(&cfg, Some(&db.password), SessionOptions::default()).await
}

async fn is_encrypted(s: &Session) -> bool {
    scalar(s, "select coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false)::text")
        .await
        .as_deref()
        == Some("true")
}

#[tokio::test(flavor = "multi_thread")]
async fn verify_full_connects_when_the_ca_and_host_name_match() {
    let (db, ca) = tls_db_or_skip!();
    let s = connect(&db, "localhost", SslMode::VerifyFull, Some(&ca)).await.expect("verified TLS connection");
    assert!(is_encrypted(&s).await, "the server must report an encrypted session");
}

#[tokio::test(flavor = "multi_thread")]
async fn everything_works_over_tls_including_the_status_sniffer_paging_and_cancel() {
    let (db, ca) = tls_db_or_skip!();
    let s = connect(&db, "localhost", SslMode::VerifyFull, Some(&ca)).await.unwrap();

    assert_eq!(s.tx_status(), TxStatus::Idle);
    run(&s, "begin").await;
    assert_eq!(s.tx_status(), TxStatus::InTransaction);
    run(&s, "select 1/0").await;
    assert_eq!(s.tx_status(), TxStatus::Failed);
    run(&s, "rollback").await;
    assert_eq!(s.tx_status(), TxStatus::Idle);

    let sink = pgkrama_core::VecSink::new();
    s.run_script("select g from generate_series(1, 3500) g", &sink).await;
    assert_eq!(s.tx_status(), TxStatus::InTransaction);
    let mut cursor = last_cursor(&sink);
    while let Some(id) = cursor {
        s.fetch_more(id, &sink).await;
        cursor = last_cursor(&sink);
    }
    assert_eq!(sink.rows().len(), 3500);
    assert_eq!(s.tx_status(), TxStatus::Idle);

    let runner = {
        let s = s.clone();
        tokio::spawn(async move {
            let sink = pgkrama_core::VecSink::new();
            s.run_script("select pg_sleep(60)", &sink).await;
            sink
        })
    };
    tokio::time::sleep(Duration::from_millis(400)).await;
    s.cancel().await.expect("cancel over TLS");
    let sink = runner.await.unwrap();
    assert!(sink.error().unwrap().db.unwrap().is_cancelled());
    assert_eq!(scalar(&s, "select 'still here'").await.as_deref(), Some("still here"));
}

fn last_cursor(sink: &pgkrama_core::VecSink) -> Option<u64> {
    use pgkrama_core::events::QueryEvent;
    sink.events().iter().rev().find_map(|e| match e {
        QueryEvent::StatementDone { cursor_id, .. } | QueryEvent::PageDone { cursor_id, .. } => Some(*cursor_id),
        _ => None,
    })?
}

#[tokio::test(flavor = "multi_thread")]
async fn verify_full_rejects_an_untrusted_issuer() {
    let (db, _ca) = tls_db_or_skip!();
    let err = connect(&db, "localhost", SslMode::VerifyFull, None).await.err().expect("must fail");
    assert!(matches!(err, Error::Tls(_)), "{err:?}");
    let text = err.to_string().to_lowercase();
    assert!(text.contains("certificate") || text.contains("unknownissuer"), "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn verify_full_rejects_a_host_name_mismatch() {
    let (db, ca) = tls_db_or_skip!();
    let err = connect(&db, "127.0.0.1", SslMode::VerifyFull, Some(&ca)).await.err().expect("must fail");
    assert!(matches!(err, Error::Tls(_)), "{err:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn verify_ca_forgives_the_host_name_but_not_the_issuer() {
    let (db, ca) = tls_db_or_skip!();
    let s = connect(&db, "127.0.0.1", SslMode::VerifyCa, Some(&ca)).await.expect("chain is trusted, host name ignored");
    assert!(is_encrypted(&s).await);

    let err = connect(&db, "127.0.0.1", SslMode::VerifyCa, None).await.err().expect("untrusted chain");
    assert!(matches!(err, Error::Tls(_)), "{err:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn require_encrypts_but_accepts_any_certificate() {
    let (db, _ca) = tls_db_or_skip!();
    let s = connect(&db, "127.0.0.1", SslMode::Require, None).await.expect("opt-out connects");
    assert!(is_encrypted(&s).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn disable_does_not_encrypt() {
    let (db, _ca) = tls_db_or_skip!();
    let s = connect(&db, "127.0.0.1", SslMode::Disable, None).await.unwrap();
    assert!(!is_encrypted(&s).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_without_tls_is_refused_when_tls_is_required() {
    let db = db_or_skip!();
    let err = connect(&db, "127.0.0.1", SslMode::VerifyFull, None).await.err().expect("must fail");
    assert!(matches!(err, Error::Tls(_) | Error::Connect(_)), "{err:?}");
    assert!(err.to_string().to_lowercase().contains("tls") || err.to_string().to_lowercase().contains("ssl"), "{err}");
}
