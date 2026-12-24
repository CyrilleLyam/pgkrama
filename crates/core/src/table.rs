use crate::catalog::{Column, Relation};
use crate::error::{Error, Result};
use crate::session::QuerySpec;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterOp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Contains,
    StartsWith,
    IsNull,
    NotNull,
}

impl FilterOp {
    fn needs_value(self) -> bool {
        !matches!(self, FilterOp::IsNull | FilterOp::NotNull)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filter {
    pub column: String,
    pub op: FilterOp,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortKey {
    pub column: String,
    #[serde(default)]
    pub descending: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRequest {
    #[serde(default)]
    pub filters: Vec<Filter>,
    #[serde(default)]
    pub sort: Vec<SortKey>,
}

pub(crate) fn param_cast(index: usize, column: &Column) -> String {
    if column.type_sql == "text" { format!("${index}::text") } else { format!("${index}::text::{}", column.type_sql) }
}

pub(crate) fn reject_nul(value: &str, what: &str) -> Result<()> {
    if value.contains('\0') {
        return Err(Error::Invalid(format!("{what} contains a NUL character, which PostgreSQL cannot store")));
    }
    Ok(())
}

fn column<'a>(relation: &'a Relation, name: &str) -> Result<&'a Column> {
    relation.column(name).ok_or_else(|| {
        Error::Invalid(format!("{}.{} has no column {name:?}. Refresh the schema.", relation.schema, relation.name))
    })
}

pub(crate) fn select_list(relation: &Relation) -> String {
    relation.columns.iter().map(|c| c.qname.as_str()).collect::<Vec<_>>().join(", ")
}

pub fn build_table_query(relation: &Relation, request: &TableRequest) -> Result<QuerySpec> {
    if relation.columns.is_empty() {
        return Err(Error::Invalid(format!("{}.{} has no columns", relation.schema, relation.name)));
    }
    let mut params: Vec<String> = Vec::new();
    let mut conditions: Vec<String> = Vec::new();

    for filter in &request.filters {
        let col = column(relation, &filter.column)?;
        let name = &col.qname;
        if !filter.op.needs_value() {
            conditions.push(match filter.op {
                FilterOp::IsNull => format!("{name} IS NULL"),
                _ => format!("{name} IS NOT NULL"),
            });
            continue;
        }
        let value = filter
            .value
            .as_deref()
            .ok_or_else(|| Error::Invalid(format!("the filter on {} needs a value", filter.column)))?;
        reject_nul(value, "a filter value")?;
        params.push(value.to_string());
        let n = params.len();
        conditions.push(match filter.op {
            FilterOp::Eq => format!("{name} = {}", param_cast(n, col)),
            FilterOp::Ne => format!("{name} IS DISTINCT FROM {}", param_cast(n, col)),
            FilterOp::Lt => format!("{name} < {}", param_cast(n, col)),
            FilterOp::Le => format!("{name} <= {}", param_cast(n, col)),
            FilterOp::Gt => format!("{name} > {}", param_cast(n, col)),
            FilterOp::Ge => format!("{name} >= {}", param_cast(n, col)),
            FilterOp::Contains => format!(
                "{name}::text ILIKE '%' || replace(replace(replace(${n}::text, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'"
            ),
            FilterOp::StartsWith => format!(
                "{name}::text ILIKE replace(replace(replace(${n}::text, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'"
            ),
            FilterOp::IsNull | FilterOp::NotNull => unreachable!(),
        });
    }

    let mut order: Vec<String> = Vec::new();
    for key in &request.sort {
        let col = column(relation, &key.column)?;
        order.push(format!("{}{}", col.qname, if key.descending { " DESC" } else { "" }));
    }
    for pk in &relation.primary_key {
        if !request.sort.iter().any(|k| &k.column == pk) {
            order.push(column(relation, pk)?.qname.clone());
        }
    }

    let mut sql = format!("SELECT {} FROM {}", select_list(relation), relation.qname);
    if !conditions.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&conditions.join(" AND "));
    }
    if !order.is_empty() {
        sql.push_str(" ORDER BY ");
        sql.push_str(&order.join(", "));
    }
    Ok(QuerySpec { sql, params })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{RelationKind, TypeKind};

    pub(crate) fn col(name: &str, ty: &str, pk: bool) -> Column {
        Column {
            num: 0,
            name: name.into(),
            qname: if name.chars().all(|c| c.is_ascii_lowercase() || c == '_') {
                name.into()
            } else {
                format!("\"{name}\"")
            },
            quoted: None,
            type_name: ty.into(),
            type_sql: ty.into(),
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

    pub(crate) fn orders() -> Relation {
        Relation {
            oid: 1,
            schema: "public".into(),
            name: "orders".into(),
            qname: "public.orders".into(),
            quoted_name: None,
            kind: RelationKind::Table,
            is_partition: false,
            columns: vec![
                col("id", "bigint", true),
                col("status", "public.order_status", false),
                col("note", "text", false),
                col("Weird Name", "integer", false),
            ],
            primary_key: vec!["id".into()],
            foreign_keys: vec![],
            editable: true,
            estimated_rows: None,
        }
    }

    #[test]
    fn plain_query_is_ordered_by_the_primary_key() {
        let q = build_table_query(&orders(), &TableRequest::default()).unwrap();
        assert_eq!(q.sql, "SELECT id, status, note, \"Weird Name\" FROM public.orders ORDER BY id");
        assert!(q.params.is_empty());
    }

    #[test]
    fn filters_bind_values_and_cast_by_column_type() {
        let req = TableRequest {
            filters: vec![
                Filter { column: "status".into(), op: FilterOp::Eq, value: Some("paid".into()) },
                Filter { column: "id".into(), op: FilterOp::Ge, value: Some("100".into()) },
                Filter { column: "note".into(), op: FilterOp::IsNull, value: None },
                Filter { column: "Weird Name".into(), op: FilterOp::Ne, value: Some("1".into()) },
            ],
            sort: vec![SortKey { column: "note".into(), descending: true }],
        };
        let q = build_table_query(&orders(), &req).unwrap();
        assert_eq!(
            q.sql,
            "SELECT id, status, note, \"Weird Name\" FROM public.orders WHERE status = $1::text::public.order_status AND id >= $2::text::bigint AND note IS NULL AND \"Weird Name\" IS DISTINCT FROM $3::text::integer ORDER BY note DESC, id"
        );
        assert_eq!(q.params, ["paid", "100", "1"]);
    }

    #[test]
    fn values_never_reach_the_sql_text() {
        let evil = "x'; DROP TABLE orders; --";
        let req = TableRequest {
            filters: vec![Filter { column: "note".into(), op: FilterOp::Contains, value: Some(evil.into()) }],
            sort: vec![],
        };
        let q = build_table_query(&orders(), &req).unwrap();
        assert!(!q.sql.contains("DROP"), "{}", q.sql);
        assert_eq!(q.params, [evil]);
        assert!(q.sql.contains("note::text ILIKE '%' || replace("), "{}", q.sql);
    }

    #[test]
    fn sorting_by_the_key_does_not_repeat_it() {
        let req = TableRequest { filters: vec![], sort: vec![SortKey { column: "id".into(), descending: true }] };
        assert!(build_table_query(&orders(), &req).unwrap().sql.ends_with("ORDER BY id DESC"));
    }

    #[test]
    fn unknown_columns_missing_values_and_nul_are_rejected() {
        let bad = |f: Filter| {
            build_table_query(&orders(), &TableRequest { filters: vec![f], sort: vec![] }).unwrap_err().to_string()
        };
        assert!(bad(Filter { column: "nope".into(), op: FilterOp::Eq, value: Some("1".into()) }).contains("no column"));
        assert!(bad(Filter { column: "id".into(), op: FilterOp::Eq, value: None }).contains("needs a value"));
        assert!(bad(Filter { column: "note".into(), op: FilterOp::Eq, value: Some("a\0b".into()) }).contains("NUL"));
        let sort = TableRequest { filters: vec![], sort: vec![SortKey { column: "nope".into(), descending: false }] };
        assert!(build_table_query(&orders(), &sort).is_err());
    }
}
