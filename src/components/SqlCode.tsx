import { Fragment } from 'react';
import { tokenize } from '../lib/sqlTokens';

const KEYWORDS = new Set([
  'select', 'insert', 'into', 'values', 'update', 'set', 'delete', 'from', 'where', 'and', 'or', 'not', 'is', 'distinct',
  'null', 'default', 'true', 'false', 'returning', 'as', 'on', 'join', 'order', 'by', 'group', 'limit', 'in', 'like', 'ilike',
]);

export function SqlCode({ sql }: { sql: string }) {
  const tokens = tokenize(sql, { comments: true });
  const out: React.ReactNode[] = [];
  let at = 0;
  tokens.forEach((t, i) => {
    if (t.start > at) out.push(<Fragment key={`gap${i}`}>{sql.slice(at, t.start)}</Fragment>);
    if (t.kind === 'word' && KEYWORDS.has(t.text.toLowerCase())) out.push(<span key={i} className="kw">{t.text}</span>);
    else if (t.kind === 'string') out.push(<span key={i} className="str">{t.text}</span>);
    else out.push(<Fragment key={i}>{t.text}</Fragment>);
    at = t.end;
  });
  if (at < sql.length) out.push(<Fragment key="tail">{sql.slice(at)}</Fragment>);
  return <pre className="sql">{out}</pre>;
}
