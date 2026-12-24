use crate::catalog::{Column, Identity, Relation};
use crate::error::{Error, ErrorPayload, Result};
use crate::events::{Cell, VecSink};
use crate::quote::{is_plain_number, quote_literal};
use crate::session::{QuerySpec, Session, SessionInfo};
use crate::sniff::TxStatus;
use crate::table::{param_cast, reject_nul};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use tokio_postgres::types::ToSql;

const LOCK_TIMEOUT: &str = "15s";
const RELOAD_CHUNK: usize = 400;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CellInput {
    Default,
    Null,
    Text { value: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyValue {
    pub column: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnEdit {
    pub column: String,
    pub original: Cell,
    pub value: CellInput,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnValue {
    pub column: String,
    pub value: CellInput,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Change {
    Insert { id: String, values: Vec<ColumnValue> },
    Update { id: String, key: Vec<KeyValue>, edits: Vec<ColumnEdit> },
    Delete { id: String, key: Vec<KeyValue> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Insert,
    Update,
    Delete,
}

impl Change {
    pub fn id(&self) -> &str {
        match self {
            Change::Insert { id, .. } | Change::Update { id, .. } | Change::Delete { id, .. } => id,
        }
    }

    pub fn kind(&self) -> ChangeKind {
        match self {
            Change::Insert { .. } => ChangeKind::Insert,
            Change::Update { .. } => ChangeKind::Update,
            Change::Delete { .. } => ChangeKind::Delete,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedChange {
    pub id: String,
    pub kind: ChangeKind,
    pub display_sql: String,
    #[serde(skip)]
    pub sql: String,
    #[serde(skip)]
    pub params: Vec<Option<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub changes: Vec<PlannedChange>,
    pub hash: String,
}

#[derive(Default)]
struct Binder {
    params: Vec<Option<String>>,
}

impl Binder {
    fn value(&mut self, col: &Column, value: &str) -> (String, String) {
        self.params.push(Some(value.to_string()));
        (param_cast(self.params.len(), col), literal(col, value))
    }

    fn text(&mut self, value: &str) -> (String, String) {
        self.params.push(Some(value.to_string()));
        (format!("${}::text", self.params.len()), quote_literal(value))
    }
}

fn literal(col: &Column, value: &str) -> String {
    let numeric = matches!(col.type_name.as_str(), "int2" | "int4" | "int8" | "float4" | "float8" | "numeric" | "oid");
    if numeric && is_plain_number(value) { value.to_string() } else { quote_literal(value) }
}

fn lookup<'a>(relation: &'a Relation, name: &str) -> Result<&'a Column> {
    relation.column(name).ok_or_else(|| {
        Error::Invalid(format!("{}.{} has no column {name:?}. Refresh the schema.", relation.schema, relation.name))
    })
}

fn not_editable_reason(relation: &Relation) -> Option<String> {
    use crate::catalog::RelationKind::*;
    let what = format!("{}.{}", relation.schema, relation.name);
    match relation.kind {
        View | MaterializedView => Some(format!("{what} is a view. Only tables can be edited.")),
        Foreign => Some(format!("{what} is a foreign table. Only ordinary tables can be edited.")),
        Table | Partitioned if relation.primary_key.is_empty() => Some(format!(
            "{what} has no primary key, so its rows cannot be told apart safely. Add a primary key to edit it."
        )),
        _ => None,
    }
}

fn ordered_key<'a>(relation: &'a Relation, key: &'a [KeyValue]) -> Result<Vec<(&'a Column, &'a str)>> {
    let mut out = Vec::with_capacity(relation.primary_key.len());
    for pk in &relation.primary_key {
        let given = key
            .iter()
            .find(|k| &k.column == pk)
            .ok_or_else(|| Error::Invalid(format!("the row key is missing the primary key column {pk:?}")))?;
        reject_nul(&given.value, "a key value")?;
        out.push((lookup(relation, pk)?, given.value.as_str()));
    }
    if let Some(extra) = key.iter().find(|k| !relation.primary_key.contains(&k.column)) {
        return Err(Error::Invalid(format!("{:?} is not a primary key column", extra.column)));
    }
    if key.len() != relation.primary_key.len() {
        return Err(Error::Invalid("a primary key column was given twice".into()));
    }
    Ok(out)
}

fn returning_key(relation: &Relation) -> String {
    let cols = relation
        .primary_key
        .iter()
        .filter_map(|n| relation.column(n))
        .map(|c| format!("{}::text", c.qname))
        .collect::<Vec<_>>()
        .join(", ");
    format!("RETURNING {cols}")
}

fn key_conditions(relation: &Relation, key: &[KeyValue], binder: &mut Binder) -> Result<(String, String)> {
    let mut sql = Vec::new();
    let mut shown = Vec::new();
    for (col, value) in ordered_key(relation, key)? {
        let (param, inline) = binder.value(col, value);
        sql.push(format!("{} = {param}", col.qname));
        shown.push(format!("{} = {inline}", col.qname));
    }
    Ok((sql.join(" AND "), shown.join(" and ")))
}

fn original_condition(col: &Column, original: &Cell, binder: &mut Binder) -> (String, String) {
    let q = &col.qname;
    match original {
        None => (format!("{q} IS NULL"), format!("{q} is null")),
        Some(text) if col.text_exact => {
            let (param, inline) = binder.text(text);
            (format!("{q}::text IS NOT DISTINCT FROM {param}"), format!("{q}::text is not distinct from {inline}"))
        }
        Some(text) => {
            let (param, inline) = binder.value(col, text);
            (format!("{q} IS NOT DISTINCT FROM {param}"), format!("{q} is not distinct from {inline}"))
        }
    }
}

fn plan_update(relation: &Relation, id: &str, key: &[KeyValue], edits: &[ColumnEdit]) -> Result<PlannedChange> {
    let mut binder = Binder::default();
    let mut set_sql = Vec::new();
    let mut set_shown = Vec::new();
    let mut checks_sql = Vec::new();
    let mut checks_shown = Vec::new();
    let mut seen = HashSet::new();

    for edit in edits {
        let col = lookup(relation, &edit.column)?;
        if !seen.insert(&edit.column) {
            return Err(Error::Invalid(format!("column {:?} is edited twice in one change", edit.column)));
        }
        if col.is_primary_key {
            return Err(Error::Invalid(format!(
                "{:?} is part of the primary key. Editing key columns is not supported yet.",
                col.name
            )));
        }
        if !col.writable() {
            return Err(Error::Invalid(format!("{:?} is computed by the database and cannot be edited", col.name)));
        }
        if let (CellInput::Text { value }, Some(original)) = (&edit.value, &edit.original)
            && value == original
        {
            continue;
        }
        if matches!((&edit.value, &edit.original), (CellInput::Null, None)) {
            continue;
        }
        let (value_sql, value_shown) = match &edit.value {
            CellInput::Default => ("DEFAULT".to_string(), "default".to_string()),
            CellInput::Null => ("NULL".to_string(), "null".to_string()),
            CellInput::Text { value } => {
                reject_nul(value, "a value")?;
                binder.value(col, value)
            }
        };
        set_sql.push(format!("{} = {value_sql}", col.qname));
        set_shown.push(format!("{} = {value_shown}", col.qname));
        if let Some(original) = &edit.original {
            reject_nul(original, "an original value")?;
        }
        let (check, shown) = original_condition(col, &edit.original, &mut binder);
        checks_sql.push(check);
        checks_shown.push(shown);
    }
    if set_sql.is_empty() {
        return Err(Error::Invalid("an update changes nothing".into()));
    }

    let (key_sql, key_shown) = key_conditions(relation, key, &mut binder)?;
    let sql = format!(
        "UPDATE {} SET {} WHERE {key_sql} AND {} {}",
        relation.qname,
        set_sql.join(", "),
        checks_sql.join(" AND "),
        returning_key(relation)
    );
    let display_sql = format!(
        "update {} set {}\nwhere {key_shown} and {};",
        relation.qname,
        set_shown.join(", "),
        checks_shown.join(" and ")
    );
    Ok(PlannedChange { id: id.into(), kind: ChangeKind::Update, display_sql, sql, params: binder.params })
}

fn plan_delete(relation: &Relation, id: &str, key: &[KeyValue]) -> Result<PlannedChange> {
    let mut binder = Binder::default();
    let (key_sql, key_shown) = key_conditions(relation, key, &mut binder)?;
    Ok(PlannedChange {
        id: id.into(),
        kind: ChangeKind::Delete,
        display_sql: format!("delete from {} where {key_shown};", relation.qname),
        sql: format!("DELETE FROM {} WHERE {key_sql} {}", relation.qname, returning_key(relation)),
        params: binder.params,
    })
}

fn plan_insert(relation: &Relation, id: &str, values: &[ColumnValue]) -> Result<PlannedChange> {
    let mut binder = Binder::default();
    let mut names = Vec::new();
    let mut sql_values = Vec::new();
    let mut shown_values = Vec::new();
    let mut seen = HashSet::new();

    for v in values {
        let col = lookup(relation, &v.column)?;
        if !seen.insert(&v.column) {
            return Err(Error::Invalid(format!("column {:?} is set twice in one insert", v.column)));
        }
        if matches!(v.value, CellInput::Default) {
            continue;
        }
        if !col.writable() {
            let why = if col.generated { "computed by the database" } else { "always assigned by the database" };
            return Err(Error::Invalid(format!("{:?} is {why} and cannot be given a value", col.name)));
        }
        names.push(col.qname.clone());
        match &v.value {
            CellInput::Null => {
                sql_values.push("NULL".to_string());
                shown_values.push("null".to_string());
            }
            CellInput::Text { value } => {
                reject_nul(value, "a value")?;
                let (param, inline) = binder.value(col, value);
                sql_values.push(param);
                shown_values.push(inline);
            }
            CellInput::Default => unreachable!(),
        }
    }

    let returning = returning_key(relation);
    let (sql, display_sql) = if names.is_empty() {
        (
            format!("INSERT INTO {} DEFAULT VALUES {returning}", relation.qname),
            format!("insert into {} default values;", relation.qname),
        )
    } else {
        (
            format!(
                "INSERT INTO {} ({}) VALUES ({}) {returning}",
                relation.qname,
                names.join(", "),
                sql_values.join(", ")
            ),
            format!("insert into {} ({})\nvalues ({});", relation.qname, names.join(", "), shown_values.join(", ")),
        )
    };
    Ok(PlannedChange { id: id.into(), kind: ChangeKind::Insert, display_sql, sql, params: binder.params })
}

pub fn plan(relation: &Relation, changes: &[Change]) -> Result<Plan> {
    if let Some(reason) = not_editable_reason(relation) {
        return Err(Error::Invalid(reason));
    }
    if changes.is_empty() {
        return Err(Error::Invalid("there is nothing to save".into()));
    }

    let mut ids = HashSet::new();
    let mut rows_touched: HashSet<Vec<String>> = HashSet::new();
    let mut planned = Vec::with_capacity(changes.len());
    for change in changes {
        if !ids.insert(change.id().to_string()) {
            return Err(Error::Invalid(format!("change {:?} appears twice", change.id())));
        }
        let planned_change = match change {
            Change::Insert { id, values } => plan_insert(relation, id, values)?,
            Change::Update { id, key, edits } => {
                let row: Vec<String> = ordered_key(relation, key)?.into_iter().map(|(_, v)| v.to_string()).collect();
                if !rows_touched.insert(row) {
                    return Err(Error::Invalid("the same row is changed twice; merge the edits first".into()));
                }
                plan_update(relation, id, key, edits)?
            }
            Change::Delete { id, key } => {
                let row: Vec<String> = ordered_key(relation, key)?.into_iter().map(|(_, v)| v.to_string()).collect();
                if !rows_touched.insert(row) {
                    return Err(Error::Invalid("the same row is changed twice; merge the edits first".into()));
                }
                plan_delete(relation, id, key)?
            }
        };
        planned.push(planned_change);
    }

    let mut hasher = DefaultHasher::new();
    relation.oid.hash(&mut hasher);
    for p in &planned {
        p.sql.hash(&mut hasher);
        p.params.hash(&mut hasher);
    }
    Ok(Plan { changes: planned, hash: format!("{:016x}", hasher.finish()) })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedChange {
    pub id: String,
    pub kind: ChangeKind,
    pub key: Vec<String>,
    pub row: Option<Vec<Cell>>,
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ApplyOutcome {
    Saved { changes: Vec<AppliedChange> },
    Conflict { change_id: String, kind: ChangeKind, matched: usize, current: Option<Vec<Cell>>, message: String },
    Failed { change_id: Option<String>, error: ErrorPayload },
}

fn conflict_message(kind: ChangeKind, matched: usize, current_exists: bool) -> String {
    match (kind, matched, current_exists) {
        (ChangeKind::Update, 0, true) => "The row was changed by someone else after you loaded it, or a trigger skipped the update. Nothing was saved.".into(),
        (ChangeKind::Update, 0, false) | (ChangeKind::Delete, 0, false) => {
            "The row no longer exists; someone else deleted it. Nothing was saved.".into()
        }
        (ChangeKind::Delete, 0, true) => "The row could not be deleted (a trigger or policy skipped it). Nothing was saved.".into(),
        (ChangeKind::Insert, 0, _) => "The insert did nothing (a trigger or rule skipped it). Nothing was saved.".into(),
        (_, n, _) => format!("The statement matched {n} rows instead of exactly one. Nothing was saved."),
    }
}

pub async fn fetch_rows(
    session: &Session,
    relation: &Relation,
    keys: &[Vec<String>],
) -> Result<Vec<Option<Vec<Cell>>>> {
    let key_cols: Vec<&Column> = relation.primary_key.iter().map(|n| lookup(relation, n)).collect::<Result<_>>()?;
    let mut out: Vec<Option<Vec<Cell>>> = vec![None; keys.len()];

    for (chunk_no, chunk) in keys.chunks(RELOAD_CHUNK).enumerate() {
        let mut params = Vec::new();
        let mut tuples = Vec::new();
        for (i, key) in chunk.iter().enumerate() {
            let mut parts = vec![(chunk_no * RELOAD_CHUNK + i + 1).to_string()];
            for (col, value) in key_cols.iter().zip(key) {
                params.push(value.clone());
                parts.push(param_cast(params.len(), col));
            }
            tuples.push(format!("({})", parts.join(", ")));
        }
        let key_names: Vec<String> = (1..=key_cols.len()).map(|i| format!("k{i}")).collect();
        let joins: Vec<String> =
            key_cols.iter().zip(&key_names).map(|(c, k)| format!("t.{} = k.{k}", c.qname)).collect();
        let columns: Vec<String> = relation.columns.iter().map(|c| format!("t.{}", c.qname)).collect();
        let sql = format!(
            "SELECT k.ord, {} FROM (VALUES {}) AS k(ord, {}) JOIN {} t ON {} ORDER BY k.ord",
            columns.join(", "),
            tuples.join(", "),
            key_names.join(", "),
            relation.qname,
            joins.join(" AND ")
        );

        let sink = VecSink::new();
        session.run_query(QuerySpec { sql, params }, &sink).await;
        if let Some(e) = sink.error() {
            return Err(Error::Internal(format!("could not re-read the saved rows: {}", e.message)));
        }
        for mut row in sink.rows() {
            let ord: usize = row.remove(0).and_then(|v| v.parse().ok()).unwrap_or(0);
            if ord >= 1 && ord <= keys.len() {
                out[ord - 1] = Some(row);
            }
        }
    }
    Ok(out)
}

pub async fn apply(
    session: &Session,
    relation: &Relation,
    changes: &[Change],
    reviewed_hash: Option<&str>,
    loaded_with: Option<&SessionInfo>,
) -> Result<ApplyOutcome> {
    if session.info().read_only {
        return Err(Error::Invalid(
            "This connection is read-only. Turn off read-only in the connection settings to save changes.".into(),
        ));
    }
    let plan = plan(relation, changes)?;
    if let Some(expected) = reviewed_hash
        && expected != plan.hash
    {
        return Err(Error::Invalid(
            "The changes are no longer what you reviewed. Review them again before saving.".into(),
        ));
    }
    if let Some(info) = loaded_with
        && !info.same_formatting(session.info())
    {
        return Err(Error::Invalid(
            "The session that loaded these rows formats values differently from the one saving them. Reload the table and try again.".into(),
        ));
    }

    let mut keys: Vec<Vec<String>> = Vec::with_capacity(plan.changes.len());
    let mut early: Option<ApplyOutcome> = None;
    {
        let ex = session.exclusive().await;
        if ex.tx_status() != TxStatus::Idle {
            return Err(Error::Invalid("The session has a transaction open. Finish it before saving edits.".into()));
        }
        let client = ex.client();
        client.batch_execute(&format!("BEGIN; SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'")).await?;

        for change in &plan.changes {
            let params: Vec<&(dyn ToSql + Sync)> = change.params.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
            match client.query(&change.sql, &params).await {
                Ok(rows) if rows.len() == 1 => {
                    keys.push(
                        (0..rows[0].len()).map(|i| rows[0].get::<_, Option<String>>(i).unwrap_or_default()).collect(),
                    );
                }
                Ok(rows) => {
                    let _ = client.batch_execute("ROLLBACK").await;
                    early = Some(ApplyOutcome::Conflict {
                        change_id: change.id.clone(),
                        kind: change.kind,
                        matched: rows.len(),
                        current: None,
                        message: String::new(),
                    });
                    break;
                }
                Err(e) => {
                    session.settle().await;
                    let _ = client.batch_execute("ROLLBACK").await;
                    match Error::from(e) {
                        Error::Db(info) => {
                            early = Some(ApplyOutcome::Failed {
                                change_id: Some(change.id.clone()),
                                error: ErrorPayload::from(&Error::Db(info)),
                            });
                            break;
                        }
                        other => return Err(other),
                    }
                }
            }
        }

        if early.is_none()
            && let Err(e) = client.batch_execute("COMMIT").await
        {
            session.settle().await;
            let _ = client.batch_execute("ROLLBACK").await;
            match Error::from(e) {
                Error::Db(info) => {
                    early = Some(ApplyOutcome::Failed { change_id: None, error: ErrorPayload::from(&Error::Db(info)) });
                }
                other => return Err(other),
            }
        }
    }

    if let Some(ApplyOutcome::Conflict { change_id, kind, matched, .. }) = early {
        let planned_key = changes.iter().find(|c| c.id() == change_id).and_then(|c| match c {
            Change::Update { key, .. } | Change::Delete { key, .. } => Some(key.clone()),
            Change::Insert { .. } => None,
        });
        let current = match planned_key {
            Some(key) => {
                let values: Vec<String> =
                    ordered_key(relation, &key)?.into_iter().map(|(_, v)| v.to_string()).collect();
                fetch_rows(session, relation, &[values]).await?.remove(0)
            }
            None => None,
        };
        let message = conflict_message(kind, matched, current.is_some());
        return Ok(ApplyOutcome::Conflict { change_id, kind, matched, current, message });
    }
    if let Some(outcome) = early {
        return Ok(outcome);
    }

    let to_reload: Vec<usize> =
        plan.changes.iter().enumerate().filter(|(_, c)| c.kind != ChangeKind::Delete).map(|(i, _)| i).collect();
    let reload_keys: Vec<Vec<String>> = to_reload.iter().map(|&i| keys[i].clone()).collect();
    let mut reloaded = fetch_rows(session, relation, &reload_keys).await?.into_iter();

    let mut applied = Vec::with_capacity(plan.changes.len());
    for (i, change) in plan.changes.iter().enumerate() {
        let row = if change.kind == ChangeKind::Delete { None } else { reloaded.next().flatten() };
        applied.push(AppliedChange { id: change.id.clone(), kind: change.kind, key: keys[i].clone(), row });
    }
    Ok(ApplyOutcome::Saved { changes: applied })
}

pub fn read_only_columns(relation: &Relation) -> Vec<&str> {
    relation
        .columns
        .iter()
        .filter(|c| c.generated || c.identity == Some(Identity::Always))
        .map(|c| c.name.as_str())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{Relation, RelationKind, TypeKind};

    fn col(name: &str, type_name: &str, type_sql: &str, pk: bool) -> Column {
        Column {
            num: 0,
            name: name.into(),
            qname: if name.chars().all(|c| c.is_ascii_lowercase() || c == '_') {
                name.into()
            } else {
                format!("\"{name}\"")
            },
            quoted: None,
            type_name: type_name.into(),
            type_sql: type_sql.into(),
            type_oid: 0,
            type_kind: TypeKind::Base,
            not_null: pk,
            default_expr: None,
            text_exact: true,
            generated: false,
            identity: None,
            enum_labels: None,
            is_primary_key: pk,
        }
    }

    fn orders() -> Relation {
        let mut flag = col("active", "bool", "boolean", false);
        flag.text_exact = false;
        let mut computed = col("total_cents", "int4", "integer", false);
        computed.generated = true;
        let mut serial = col("seq", "int8", "bigint", false);
        serial.identity = Some(Identity::Always);
        Relation {
            oid: 7,
            schema: "public".into(),
            name: "orders".into(),
            qname: "public.orders".into(),
            quoted_name: None,
            kind: RelationKind::Table,
            is_partition: false,
            columns: vec![
                col("id", "int8", "bigint", true),
                col("status", "order_status", "public.order_status", false),
                col("note", "text", "text", false),
                col("total", "numeric", "numeric(12,2)", false),
                flag,
                computed,
                serial,
            ],
            primary_key: vec!["id".into()],
            foreign_keys: vec![],
            editable: true,
            estimated_rows: None,
        }
    }

    fn key(id: &str) -> Vec<KeyValue> {
        vec![KeyValue { column: "id".into(), value: id.into() }]
    }

    fn text(v: &str) -> CellInput {
        CellInput::Text { value: v.into() }
    }

    fn edit(column: &str, original: Option<&str>, value: CellInput) -> ColumnEdit {
        ColumnEdit { column: column.into(), original: original.map(String::from), value }
    }

    #[test]
    fn update_matches_the_key_and_the_original_value() {
        let p = plan(
            &orders(),
            &[Change::Update {
                id: "u1".into(),
                key: key("90410"),
                edits: vec![edit("status", Some("shipped"), text("refunded"))],
            }],
        )
        .unwrap();
        let c = &p.changes[0];
        assert_eq!(
            c.sql,
            "UPDATE public.orders SET status = $1::text::public.order_status WHERE id = $3::text::bigint AND status::text IS NOT DISTINCT FROM $2::text RETURNING id::text"
        );
        assert_eq!(c.params, [Some("refunded".to_string()), Some("shipped".to_string()), Some("90410".to_string())]);
        assert_eq!(
            c.display_sql,
            "update public.orders set status = 'refunded'\nwhere id = 90410 and status::text is not distinct from 'shipped';"
        );
    }

    #[test]
    fn null_originals_and_null_values() {
        let p = plan(
            &orders(),
            &[Change::Update {
                id: "u".into(),
                key: key("1"),
                edits: vec![edit("note", None, text("hi")), edit("total", Some("9.50"), CellInput::Null)],
            }],
        )
        .unwrap();
        let c = &p.changes[0];
        assert!(c.sql.contains("note = $1::text"), "{}", c.sql);
        assert!(c.sql.contains("total = NULL"), "{}", c.sql);
        assert!(c.sql.contains("note IS NULL"), "{}", c.sql);
        assert!(c.sql.contains("total::text IS NOT DISTINCT FROM"), "{}", c.sql);
        assert!(c.display_sql.contains("total = null"));
    }

    #[test]
    fn types_whose_text_cast_differs_are_compared_by_value() {
        let p = plan(
            &orders(),
            &[Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("active", Some("t"), text("f"))] }],
        )
        .unwrap();
        let c = &p.changes[0];
        assert!(c.sql.contains("active IS NOT DISTINCT FROM $2::text::boolean"), "{}", c.sql);
        assert!(!c.sql.contains("active::text"), "{}", c.sql);
    }

    #[test]
    fn no_op_edits_are_dropped_and_an_empty_update_is_refused() {
        let only_same =
            Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("note", Some("a"), text("a"))] };
        assert!(plan(&orders(), &[only_same]).unwrap_err().to_string().contains("changes nothing"));
        let null_to_null =
            Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("note", None, CellInput::Null)] };
        assert!(plan(&orders(), &[null_to_null]).is_err());
        let mixed = Change::Update {
            id: "u".into(),
            key: key("1"),
            edits: vec![edit("note", Some("a"), text("a")), edit("total", Some("1"), text("2"))],
        };
        let p = plan(&orders(), &[mixed]).unwrap();
        assert!(!p.changes[0].sql.contains("note"), "{}", p.changes[0].sql);
    }

    #[test]
    fn insert_leaves_defaulted_columns_out() {
        let values = vec![
            ColumnValue { column: "id".into(), value: CellInput::Default },
            ColumnValue { column: "status".into(), value: text("pending") },
            ColumnValue { column: "note".into(), value: CellInput::Null },
            ColumnValue { column: "total".into(), value: text("64.00") },
        ];
        let p = plan(&orders(), &[Change::Insert { id: "i".into(), values }]).unwrap();
        let c = &p.changes[0];
        assert_eq!(
            c.sql,
            "INSERT INTO public.orders (status, note, total) VALUES ($1::text::public.order_status, NULL, $2::text::numeric(12,2)) RETURNING id::text"
        );
        assert_eq!(c.display_sql, "insert into public.orders (status, note, total)\nvalues ('pending', null, 64.00);");

        let all_default = plan(&orders(), &[Change::Insert { id: "i".into(), values: vec![] }]).unwrap();
        assert_eq!(all_default.changes[0].sql, "INSERT INTO public.orders DEFAULT VALUES RETURNING id::text");
    }

    #[test]
    fn delete_matches_the_key() {
        let p = plan(&orders(), &[Change::Delete { id: "d".into(), key: key("90407") }]).unwrap();
        assert_eq!(p.changes[0].sql, "DELETE FROM public.orders WHERE id = $1::text::bigint RETURNING id::text");
        assert_eq!(p.changes[0].display_sql, "delete from public.orders where id = 90407;");
    }

    #[test]
    fn composite_keys_are_matched_in_key_order() {
        let mut rel = orders();
        rel.columns[1].is_primary_key = true;
        rel.primary_key = vec!["status".into(), "id".into()];
        let given = vec![
            KeyValue { column: "id".into(), value: "5".into() },
            KeyValue { column: "status".into(), value: "paid".into() },
        ];
        let p = plan(&rel, &[Change::Delete { id: "d".into(), key: given }]).unwrap();
        assert!(
            p.changes[0].sql.contains("WHERE status = $1::text::public.order_status AND id = $2::text::bigint"),
            "{}",
            p.changes[0].sql
        );
        assert!(p.changes[0].sql.ends_with("RETURNING status::text, id::text"), "{}", p.changes[0].sql);
    }

    #[test]
    fn hostile_text_stays_in_parameters_and_is_escaped_for_display() {
        let evil = "x'); DROP TABLE orders; --\\ é😀\n";
        let p = plan(
            &orders(),
            &[Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("note", Some("a"), text(evil))] }],
        )
        .unwrap();
        let c = &p.changes[0];
        assert!(!c.sql.contains("DROP"), "{}", c.sql);
        assert_eq!(c.params[0].as_deref(), Some(evil));
        assert!(c.display_sql.contains("E'x''); DROP TABLE orders; --\\\\ é😀\n'"), "{}", c.display_sql);
    }

    #[test]
    fn refuses_what_it_cannot_do_safely() {
        let rel = orders();
        let one = |c: Change| plan(&rel, &[c]).unwrap_err().to_string();

        assert!(
            one(Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("id", Some("1"), text("2"))] })
                .contains("primary key")
        );
        assert!(
            one(Change::Update {
                id: "u".into(),
                key: key("1"),
                edits: vec![edit("total_cents", Some("1"), text("2"))]
            })
            .contains("computed")
        );
        assert!(
            one(Change::Insert {
                id: "i".into(),
                values: vec![ColumnValue { column: "seq".into(), value: text("5") }]
            })
            .contains("always assigned")
        );
        assert!(
            one(Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("nope", None, text("x"))] })
                .contains("no column")
        );
        assert!(one(Change::Delete { id: "d".into(), key: vec![] }).contains("missing the primary key"));
        assert!(
            one(Change::Delete { id: "d".into(), key: vec![KeyValue { column: "note".into(), value: "x".into() }] })
                .contains("missing")
        );
        assert!(
            one(Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("note", None, text("a\0b"))] })
                .contains("NUL")
        );
        assert!(plan(&rel, &[]).is_err());

        let dup_row = [
            Change::Update { id: "a".into(), key: key("1"), edits: vec![edit("note", None, text("x"))] },
            Change::Delete { id: "b".into(), key: key("1") },
        ];
        assert!(plan(&rel, &dup_row).unwrap_err().to_string().contains("twice"));
        let dup_id =
            [Change::Delete { id: "a".into(), key: key("1") }, Change::Delete { id: "a".into(), key: key("2") }];
        assert!(plan(&rel, &dup_id).unwrap_err().to_string().contains("appears twice"));
    }

    #[test]
    fn views_and_keyless_tables_are_not_editable() {
        let mut view = orders();
        view.kind = RelationKind::View;
        assert!(
            plan(&view, &[Change::Delete { id: "d".into(), key: key("1") }]).unwrap_err().to_string().contains("view")
        );
        let mut keyless = orders();
        keyless.primary_key.clear();
        let err = plan(&keyless, &[Change::Delete { id: "d".into(), key: key("1") }]).unwrap_err().to_string();
        assert!(err.contains("no primary key"), "{err}");
    }

    #[test]
    fn the_plan_hash_changes_with_anything_that_would_change_the_sql() {
        let base = |v: &str| {
            plan(
                &orders(),
                &[Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("note", Some("a"), text(v))] }],
            )
            .unwrap()
            .hash
        };
        assert_eq!(base("x"), base("x"), "deterministic");
        assert_ne!(base("x"), base("y"));
        let other_table = {
            let mut r = orders();
            r.oid = 8;
            plan(
                &r,
                &[Change::Update { id: "u".into(), key: key("1"), edits: vec![edit("note", Some("a"), text("x"))] }],
            )
            .unwrap()
            .hash
        };
        assert_ne!(base("x"), other_table);
    }

    #[test]
    fn json_shape_matches_what_the_ui_sends() {
        let changes: Vec<Change> = serde_json::from_str(
            r#"[
              {"kind":"update","id":"u1","key":[{"column":"id","value":"1"}],
               "edits":[{"column":"note","original":null,"value":{"type":"text","value":"hi"}},
                        {"column":"total","original":"1.00","value":{"type":"null"}}]},
              {"kind":"insert","id":"i1","values":[{"column":"note","value":{"type":"default"}}]},
              {"kind":"delete","id":"d1","key":[{"column":"id","value":"2"}]}
            ]"#,
        )
        .unwrap();
        assert_eq!(changes.len(), 3);
        assert_eq!(changes[0].kind(), ChangeKind::Update);
        assert_eq!(changes[1].id(), "i1");
        plan(&orders(), &changes).unwrap();
    }

    #[test]
    fn read_only_columns_lists_generated_and_identity_always() {
        assert_eq!(read_only_columns(&orders()), ["total_cents", "seq"]);
    }
}
