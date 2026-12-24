use crate::error::{Error, Result};
use crate::session::Session;
use crate::store::now_ms;
use serde::Serialize;
use std::collections::HashMap;
use tokio_postgres::Client;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RelationKind {
    Table,
    Partitioned,
    View,
    MaterializedView,
    Foreign,
}

impl RelationKind {
    fn from_relkind(c: &str) -> Option<RelationKind> {
        match c {
            "r" => Some(RelationKind::Table),
            "p" => Some(RelationKind::Partitioned),
            "v" => Some(RelationKind::View),
            "m" => Some(RelationKind::MaterializedView),
            "f" => Some(RelationKind::Foreign),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TypeKind {
    Base,
    Enum,
    Domain,
    Composite,
    Range,
    Array,
    Other,
}

impl TypeKind {
    fn from_typtype(c: &str, is_array: bool) -> TypeKind {
        if is_array {
            return TypeKind::Array;
        }
        match c {
            "b" => TypeKind::Base,
            "e" => TypeKind::Enum,
            "d" => TypeKind::Domain,
            "c" => TypeKind::Composite,
            "r" | "m" => TypeKind::Range,
            _ => TypeKind::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Identity {
    Always,
    ByDefault,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    pub num: i16,
    #[serde(skip)]
    pub qname: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted: Option<String>,
    pub type_name: String,
    #[serde(skip)]
    pub type_sql: String,
    pub type_oid: u32,
    pub type_kind: TypeKind,
    pub not_null: bool,
    pub default_expr: Option<String>,
    #[serde(skip)]
    pub text_exact: bool,
    pub generated: bool,
    pub identity: Option<Identity>,
    pub enum_labels: Option<Vec<String>>,
    pub is_primary_key: bool,
}

impl Column {
    pub fn writable(&self) -> bool {
        !self.generated && self.identity != Some(Identity::Always)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKey {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relation {
    pub oid: u32,
    pub schema: String,
    pub name: String,
    #[serde(skip)]
    pub qname: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted_name: Option<String>,
    pub kind: RelationKind,
    pub is_partition: bool,
    pub columns: Vec<Column>,
    pub primary_key: Vec<String>,
    pub foreign_keys: Vec<ForeignKey>,
    pub editable: bool,
    pub estimated_rows: Option<i64>,
}

impl Relation {
    pub fn column(&self, name: &str) -> Option<&Column> {
        self.columns.iter().find(|c| c.name == name)
    }

    pub fn column_index(&self, name: &str) -> Option<usize> {
        self.columns.iter().position(|c| c.name == name)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted: Option<String>,
    pub system: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub database: String,
    pub server_version: String,
    pub schemas: Vec<SchemaInfo>,
    pub relations: Vec<Relation>,
    pub search_path: Vec<String>,
    pub loaded_at: i64,
}

impl Catalog {
    pub fn find(&self, schema: &str, name: &str) -> Option<&Relation> {
        self.relations.iter().find(|r| r.schema == schema && r.name == name)
    }

    pub fn by_oid(&self, oid: u32) -> Option<&Relation> {
        self.relations.iter().find(|r| r.oid == oid)
    }
}

const RELATION_KINDS: &str = "('r','p','v','m','f')";
const SCHEMA_FILTER: &str = "n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp\\_%' AND n.nspname NOT LIKE 'pg\\_toast\\_temp\\_%'";

fn oid(row: &tokio_postgres::Row, col: &str) -> u32 {
    row.get::<_, i64>(col) as u32
}

pub async fn load(session: &Session) -> Result<Catalog> {
    let client = session.client();
    let search_path: Vec<String> = client.query_one("SELECT current_schemas(false)::text[]", &[]).await?.get(0);

    client.batch_execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    let loaded = load_in_transaction(client).await;
    let _ = client.batch_execute(if loaded.is_ok() { "COMMIT" } else { "ROLLBACK" }).await;

    let (schemas, relations) = loaded?;
    let database: String = client.query_one("SELECT current_database()", &[]).await?.get(0);
    Ok(Catalog {
        database,
        server_version: session.info().server_version.clone(),
        schemas,
        relations,
        search_path,
        loaded_at: now_ms(),
    })
}

async fn load_in_transaction(client: &Client) -> Result<(Vec<SchemaInfo>, Vec<Relation>)> {
    client.batch_execute("SET LOCAL search_path = pg_catalog").await?;

    let schema_rows = client
        .query(
            &format!(
                "SELECT n.nspname::text, quote_ident(n.nspname) FROM pg_namespace n WHERE {SCHEMA_FILTER} ORDER BY n.nspname"
            ),
            &[],
        )
        .await?;
    let schemas: Vec<SchemaInfo> = schema_rows
        .iter()
        .map(|r| {
            let name: String = r.get(0);
            let quoted: String = r.get(1);
            let system = name == "pg_catalog" || name == "information_schema";
            SchemaInfo { quoted: (quoted != name).then_some(quoted), name, system }
        })
        .collect();

    let relation_rows = client
        .query(
            &format!(
                "SELECT c.oid::int8 AS oid, n.nspname::text AS schema, c.relname::text AS name,
                        quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS qname,
                        quote_ident(c.relname) AS qrel,
                        c.relkind::text AS kind, c.relispartition AS is_partition,
                        CASE WHEN c.reltuples >= 0 THEN c.reltuples::int8 END AS estimate
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relkind IN {RELATION_KINDS} AND {SCHEMA_FILTER}
                 ORDER BY n.nspname, c.relname"
            ),
            &[],
        )
        .await?;

    let mut relations: Vec<Relation> = Vec::with_capacity(relation_rows.len());
    let mut by_oid: HashMap<u32, usize> = HashMap::with_capacity(relation_rows.len());
    for r in &relation_rows {
        let Some(kind) = RelationKind::from_relkind(&r.get::<_, String>("kind")) else { continue };
        by_oid.insert(oid(r, "oid"), relations.len());
        let name: String = r.get("name");
        let quoted_name: String = r.get("qrel");
        relations.push(Relation {
            oid: oid(r, "oid"),
            schema: r.get("schema"),
            quoted_name: (quoted_name != name).then_some(quoted_name),
            name,
            qname: r.get("qname"),
            kind,
            is_partition: r.get("is_partition"),
            columns: Vec::new(),
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            editable: false,
            estimated_rows: r.get("estimate"),
        });
    }

    let mut enum_labels: HashMap<u32, Vec<String>> = HashMap::new();
    for r in client
        .query("SELECT e.enumtypid::int8 AS typ, e.enumlabel::text AS label FROM pg_enum e ORDER BY e.enumtypid, e.enumsortorder", &[])
        .await?
    {
        enum_labels.entry(oid(&r, "typ")).or_default().push(r.get("label"));
    }

    let column_rows = client
        .query(
            &format!(
                "SELECT a.attrelid::int8 AS rel, a.attnum AS num, a.attname::text AS name, quote_ident(a.attname) AS qname,
                        COALESCE(et.typname::text || '[]', t.typname::text) AS type_name,
                        format_type(a.atttypid, a.atttypmod) AS type_sql,
                        a.atttypid::int8 AS type_oid, t.typtype::text AS typtype,
                        (t.typcategory = 'A') AS is_array,
                        a.attnotnull AS not_null,
                        a.attgenerated::text AS generated, a.attidentity::text AS identity,
                        pg_get_expr(d.adbin, d.adrelid) AS default_expr,
                        (t.typtype <> 'd' AND NOT EXISTS (
                            SELECT 1 FROM pg_cast k
                            WHERE k.castsource = a.atttypid AND k.casttarget = 'text'::regtype AND k.castmethod = 'f'
                        )) AS text_exact
                 FROM pg_attribute a
                 JOIN pg_class c ON c.oid = a.attrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 JOIN pg_type t ON t.oid = a.atttypid
                 LEFT JOIN pg_type et ON et.oid = t.typelem AND t.typcategory = 'A'
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                 WHERE a.attnum > 0 AND NOT a.attisdropped
                   AND c.relkind IN {RELATION_KINDS} AND {SCHEMA_FILTER}
                 ORDER BY a.attrelid, a.attnum"
            ),
            &[],
        )
        .await?;
    for r in &column_rows {
        let Some(&idx) = by_oid.get(&oid(r, "rel")) else { continue };
        let type_oid = oid(r, "type_oid");
        let type_kind = TypeKind::from_typtype(&r.get::<_, String>("typtype"), r.get("is_array"));
        let identity = match r.get::<_, String>("identity").as_str() {
            "a" => Some(Identity::Always),
            "d" => Some(Identity::ByDefault),
            _ => None,
        };
        let name: String = r.get("name");
        let qname: String = r.get("qname");
        relations[idx].columns.push(Column {
            num: r.get("num"),
            quoted: (qname != name).then(|| qname.clone()),
            name,
            qname,
            type_name: r.get("type_name"),
            type_sql: r.get("type_sql"),
            type_oid,
            type_kind,
            not_null: r.get("not_null"),
            default_expr: r.get("default_expr"),
            text_exact: r.get("text_exact"),
            generated: !r.get::<_, String>("generated").is_empty(),
            identity,
            enum_labels: if type_kind == TypeKind::Enum { enum_labels.get(&type_oid).cloned() } else { None },
            is_primary_key: false,
        });
    }

    let constraint_rows = client
        .query(
            "SELECT con.conrelid::int8 AS rel, con.contype::text AS kind, con.conname::text AS name,
                    ARRAY(SELECT a.attname::text
                          FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                          JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                          ORDER BY k.ord) AS cols,
                    con.confrelid::int8 AS ref_rel,
                    ARRAY(SELECT a.attname::text
                          FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
                          JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                          ORDER BY k.ord) AS ref_cols
             FROM pg_constraint con
             WHERE con.contype IN ('p', 'f') AND con.conrelid <> 0
             ORDER BY con.conrelid, con.conname",
            &[],
        )
        .await?;
    for r in &constraint_rows {
        let Some(&idx) = by_oid.get(&oid(r, "rel")) else { continue };
        let cols: Vec<String> = r.get("cols");
        match r.get::<_, String>("kind").as_str() {
            "p" => {
                for column in relations[idx].columns.iter_mut() {
                    column.is_primary_key = cols.contains(&column.name);
                }
                relations[idx].primary_key = cols;
            }
            "f" => {
                let Some(&ref_idx) = by_oid.get(&oid(r, "ref_rel")) else { continue };
                let (ref_schema, ref_table) = (relations[ref_idx].schema.clone(), relations[ref_idx].name.clone());
                relations[idx].foreign_keys.push(ForeignKey {
                    name: r.get("name"),
                    columns: cols,
                    ref_schema,
                    ref_table,
                    ref_columns: r.get("ref_cols"),
                });
            }
            _ => {}
        }
    }

    for relation in &mut relations {
        relation.editable = matches!(relation.kind, RelationKind::Table | RelationKind::Partitioned)
            && !relation.primary_key.is_empty();
    }
    Ok((schemas, relations))
}

impl From<RelationKind> for &'static str {
    fn from(kind: RelationKind) -> Self {
        match kind {
            RelationKind::Table => "table",
            RelationKind::Partitioned => "partitioned table",
            RelationKind::View => "view",
            RelationKind::MaterializedView => "materialized view",
            RelationKind::Foreign => "foreign table",
        }
    }
}

pub fn require_relation<'a>(catalog: &'a Catalog, schema: &str, name: &str) -> Result<&'a Relation> {
    catalog.find(schema, name).ok_or_else(|| {
        Error::Invalid(format!(
            "{schema}.{name} is not in the catalog. It may have been dropped or renamed; refresh the schema."
        ))
    })
}
