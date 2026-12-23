import type { Catalog, CatalogColumn, Relation, SchemaInfo } from '../api/types';
import { type Tok, identifierName, isIdentifier, isKeyword, isPunct, splitStatements, tokenize } from './sqlTokens';

export interface CompletionOption {
  label: string;
  apply?: string;
  detail?: string;
  type: 'class' | 'property' | 'namespace' | 'variable';
  boost: number;
}

export interface CompletionResult {
  from: number;
  options: CompletionOption[];
  hint: string;
}

interface TableRef {
  scopeName: string;
  alias: string | null;
  relation: Relation | null;
  cte: boolean;
  displayName: string;
}

interface Index {
  bySchema: Map<string, Relation[]>;
  byName: Map<string, Relation[]>;
  schemas: Map<string, SchemaInfo>;
}

const indexes = new WeakMap<Catalog, Index>();

function indexOf(catalog: Catalog): Index {
  let index = indexes.get(catalog);
  if (!index) {
    index = { bySchema: new Map(), byName: new Map(), schemas: new Map(catalog.schemas.map((s) => [s.name, s])) };
    for (const r of catalog.relations) {
      (index.bySchema.get(r.schema) ?? index.bySchema.set(r.schema, []).get(r.schema)!).push(r);
      (index.byName.get(r.name) ?? index.byName.set(r.name, []).get(r.name)!).push(r);
    }
    indexes.set(catalog, index);
  }
  return index;
}

function resolve(catalog: Catalog, path: string[]): Relation | undefined {
  const index = indexOf(catalog);
  if (path.length >= 2) {
    const schema = path[path.length - 2]!;
    const name = path[path.length - 1]!;
    return index.bySchema.get(schema)?.find((r) => r.name === name);
  }
  const candidates = index.byName.get(path[0]!) ?? [];
  for (const schema of catalog.searchPath) {
    const hit = candidates.find((r) => r.schema === schema);
    if (hit) return hit;
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

const NOT_AN_ALIAS = new Set([
  'on', 'where', 'join', 'left', 'right', 'inner', 'outer', 'cross', 'full', 'natural', 'group', 'order', 'limit',
  'union', 'intersect', 'except', 'using', 'window', 'having', 'lateral', 'offset', 'fetch', 'for', 'returning',
  'set', 'values', 'select', 'as', 'and', 'or', 'not', 'is', 'in', 'tablesample', 'with', 'into', 'from',
]);

function parseRefs(toks: Tok[], catalog: Catalog): TableRef[] {
  const refs: TableRef[] = [];

  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (isPunct(t, '(')) depth++;
    else if (isPunct(t, ')')) depth = Math.max(0, depth - 1);
    if (depth === 0 && isKeyword(t, 'with')) {
      let j = i + 1;
      if (isKeyword(toks[j], 'recursive')) j++;
      while (isIdentifier(toks[j])) {
        const name = identifierName(toks[j]!);
        j++;
        if (isPunct(toks[j], '(')) j = skipParens(toks, j);
        if (!isKeyword(toks[j], 'as')) break;
        j++;
        if (isKeyword(toks[j], 'not')) j++;
        if (isKeyword(toks[j], 'materialized')) j++;
        if (!isPunct(toks[j], '(')) break;
        refs.push({ scopeName: name, alias: null, relation: null, cte: true, displayName: name });
        j = skipParens(toks, j);
        if (isPunct(toks[j], ',')) j++;
        else break;
      }
    }
  }

  const parseOne = (start: number, allowColumnList: boolean): { next: number; ref?: TableRef } => {
    let j = start;
    while (isKeyword(toks[j], 'only') || isKeyword(toks[j], 'lateral')) j++;
    if (!isIdentifier(toks[j])) return { next: j };
    const path = [identifierName(toks[j]!)];
    j++;
    while (isPunct(toks[j], '.') && isIdentifier(toks[j + 1])) {
      path.push(identifierName(toks[j + 1]!));
      j += 2;
    }
    if (isPunct(toks[j], '(')) {
      if (!allowColumnList) return { next: j };
    }
    let alias: string | null = null;
    if (isKeyword(toks[j], 'as')) {
      j++;
      if (isIdentifier(toks[j])) alias = identifierName(toks[j++]!);
    } else if (isIdentifier(toks[j]) && !(toks[j]!.kind === 'word' && NOT_AN_ALIAS.has(toks[j]!.text.toLowerCase()))) {
      alias = identifierName(toks[j++]!);
    }
    const cte = path.length === 1 ? refs.find((r) => r.cte && r.scopeName === path[0]) : undefined;
    const relation = cte ? null : (resolve(catalog, path) ?? null);
    if (!relation && !cte) return { next: j };
    const display = relation ? relation.name : path[0]!;
    return { next: j, ref: { scopeName: alias ?? display, alias, relation, cte: !!cte, displayName: display } };
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind !== 'word') continue;
    const w = t.text.toLowerCase();
    if (w !== 'from' && w !== 'join' && w !== 'update' && w !== 'into') continue;
    if (isKeyword(toks[i - 1], 'distinct')) continue;
    let j = i + 1;
    for (;;) {
      const { next, ref } = parseOne(j, w === 'into');
      if (ref) refs.push(ref);
      j = next;
      if (w === 'from' && isPunct(toks[j], ',')) j++;
      else break;
    }
  }
  return refs;
}

function skipParens(toks: Tok[], open: number): number {
  let depth = 0;
  for (let j = open; j < toks.length; j++) {
    if (isPunct(toks[j], '(')) depth++;
    else if (isPunct(toks[j], ')') && --depth === 0) return j + 1;
  }
  return toks.length;
}

const TABLE_CONTEXT = new Set(['from', 'join', 'into', 'update', 'table', 'only', 'lateral', 'truncate']);

function inTableContext(before: Tok[]): boolean {
  const prev = before[before.length - 1];
  if (!prev) return false;
  if (prev.kind === 'word' && TABLE_CONTEXT.has(prev.text.toLowerCase())) return true;
  if (!isPunct(prev, ',')) return false;
  for (let i = before.length - 2; i >= 0; i--) {
    const t = before[i]!;
    if (isIdentifier(t) && !(t.kind === 'word' && NOT_AN_ALIAS.has(t.text.toLowerCase()))) continue;
    if (isPunct(t, '.') || isPunct(t, ',') || isKeyword(t, 'as')) continue;
    return isKeyword(t, 'from');
  }
  return false;
}

function columnOption(col: CatalogColumn, owner?: string): CompletionOption {
  const detail = [col.typeName, col.isPrimaryKey ? 'key' : null, owner].filter(Boolean).join(' · ');
  return { label: col.name, apply: col.quoted, detail, type: 'property', boost: 10 };
}

const KIND_LABEL: Record<Relation['kind'], string> = {
  table: 'table',
  partitioned: 'table',
  view: 'view',
  materializedView: 'view',
  foreign: 'foreign table',
};

function relationOption(catalog: Catalog, r: Relation, afterSchema: boolean): CompletionOption {
  const detail = KIND_LABEL[r.kind];
  if (afterSchema || catalog.searchPath.includes(r.schema)) {
    return { label: r.name, apply: r.quotedName, detail, type: 'class', boost: 5 };
  }
  const schema = indexOf(catalog).schemas.get(r.schema)?.quoted ?? r.schema;
  return { label: `${r.schema}.${r.name}`, apply: `${schema}.${r.quotedName ?? r.name}`, detail, type: 'class', boost: 0 };
}

function insideStringOrComment(tokens: Tok[], pos: number): boolean {
  for (const t of tokens) {
    if (t.start >= pos) return false;
    if (t.kind === 'comment') {
      if (t.text.startsWith('--')) {
        if (pos <= t.end) return true;
      } else if (pos < t.end || !t.text.endsWith('*/') || t.text.length < 4) {
        return true;
      }
    } else if (t.kind === 'string' || t.kind === 'quoted') {
      if (pos < t.end) return true;
      if (pos === t.end && !closesProperly(t)) return true;
    }
  }
  return false;
}

function closesProperly(t: Tok): boolean {
  const text = t.text;
  if (text.startsWith('$')) {
    const tag = /^\$[^$]*\$/.exec(text)?.[0];
    return tag !== undefined && text.length >= tag.length * 2 && text.endsWith(tag);
  }
  const quote = t.kind === 'quoted' ? '"' : "'";
  return text.length >= 2 && text.endsWith(quote);
}

export function completionsAt(text: string, pos: number, catalog: Catalog | null, explicit = false): CompletionResult | null {
  if (!catalog) return null;

  const all = tokenize(text, { comments: true });
  if (insideStringOrComment(all, pos)) return null;

  let from = pos;
  while (from > 0 && /[A-Za-z0-9_$\u0080-￿]/.test(text[from - 1]!)) from--;
  const prefix = text.slice(from, pos);

  const code = all.filter((t) => t.kind !== 'comment');
  const statements = splitStatements(code);
  const statement = statements.find((s) => pos >= s.start && pos <= s.end) ?? statements[statements.length - 1]!;
  const toks = statement.tokens;
  const before = toks.filter((t) => t.end <= from);
  const prev = before[before.length - 1];

  const index = indexOf(catalog);
  const refs = parseRefs(toks, catalog);

  if (isPunct(prev, '.') && prev!.end === from) {
    const path: string[] = [];
    let k = before.length - 2;
    while (k >= 0 && isIdentifier(before[k])) {
      path.unshift(identifierName(before[k]!));
      if (k - 1 >= 0 && isPunct(before[k - 1], '.')) k -= 2;
      else break;
    }
    if (path.length === 0) return null;

    if (path.length === 1) {
      const name = path[0]!;
      const ref = refs.find((r) => r.scopeName === name) ?? refs.find((r) => r.relation?.name === name);
      if (ref?.relation) {
        const owner = ref.alias ? `${ref.relation.name} (${ref.alias})` : ref.relation.name;
        return { from, options: ref.relation.columns.map((c) => columnOption(c)), hint: `Columns of ${owner}` };
      }
      if (ref?.cte) return null;
      if (index.schemas.has(name)) {
        const tables = (index.bySchema.get(name) ?? []).map((r) => relationOption(catalog, r, true));
        return { from, options: tables, hint: `Tables in ${name}` };
      }
      const direct = resolve(catalog, [name]);
      if (direct) return { from, options: direct.columns.map((c) => columnOption(c)), hint: `Columns of ${direct.name}` };
      return null;
    }
    const relation = resolve(catalog, path);
    if (relation) return { from, options: relation.columns.map((c) => columnOption(c)), hint: `Columns of ${relation.schema}.${relation.name}` };
    return null;
  }

  if (prefix === '' && !explicit) return null;

  if (inTableContext(before)) {
    const options: CompletionOption[] = [];
    for (const r of catalog.relations) {
      const inPath = catalog.searchPath.includes(r.schema);
      if (inPath || prefix.length >= 2) options.push(relationOption(catalog, r, false));
    }
    for (const ref of refs) if (ref.cte) options.push({ label: ref.scopeName, type: 'variable', detail: 'WITH query', boost: 8 });
    for (const s of catalog.schemas) {
      if (s.system && prefix === '') continue;
      options.push({ label: s.name, apply: s.quoted, type: 'namespace', detail: 'schema', boost: -1 });
    }
    return { from, options, hint: 'Tables and views' };
  }

  const options: CompletionOption[] = [];
  const seen = new Map<string, number>();
  for (const ref of refs) {
    if (!ref.relation) continue;
    for (const c of ref.relation.columns) seen.set(c.name, (seen.get(c.name) ?? 0) + 1);
  }
  const owners: string[] = [];
  for (const ref of refs) {
    if (!ref.relation) continue;
    owners.push(ref.alias ? `${ref.relation.name} (${ref.alias})` : ref.relation.name);
    for (const c of ref.relation.columns) options.push(columnOption(c, (seen.get(c.name) ?? 0) > 1 ? ref.scopeName : undefined));
    options.push({ label: ref.scopeName, type: 'variable', detail: ref.relation.name === ref.scopeName ? 'table' : `alias of ${ref.relation.name}`, boost: 6 });
  }
  if (options.length === 0) return null;
  return { from, options, hint: owners.length > 0 ? `Columns of ${owners.join(', ')}` : 'Columns' };
}
