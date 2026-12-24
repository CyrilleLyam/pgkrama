import type { Change, ChangeKind, PlannedChange, Relation, Row } from '../api/types';
import { plural } from '../lib/format';
import { describeChange } from '../lib/staging';
import { copyAndTell } from '../state/clipboard';
import { type Tab, relationOf, sourceTable, useApp } from '../state/store';
import { EnvBadge } from './EnvBadge';
import { Modal } from './Modal';
import { ErrorBanner } from './QueryView';
import { SqlCode } from './SqlCode';

const ICON: Record<ChangeKind, string> = { update: '•', delete: '−', insert: '+' };

function ConflictTable({ tab, relation, changeId, current }: { tab: Tab; relation: Relation; changeId: string; current: Row }) {
  const staged = tab.staging.updates.get(changeId.slice(2));
  if (!staged) return null;
  const cell = (v: string | null | undefined) => (v === null || v === undefined ? <em>NULL</em> : v);
  return (
    <table className="conflict-table">
      <thead>
        <tr>
          <th>Column</th>
          <th>When you loaded it</th>
          <th>Now in the database</th>
          <th>Your edit</th>
        </tr>
      </thead>
      <tbody>
        {[...staged.edits.entries()]
          .sort(([a], [b]) => a - b)
          .map(([column, input]) => (
            <tr key={column}>
              <td>{relation.columns[column]!.name}</td>
              <td>{cell(staged.original[column])}</td>
              <td>{cell(current[column])}</td>
              <td>{input.type === 'text' ? input.value : input.type === 'null' ? <em>NULL</em> : <em>default</em>}</td>
            </tr>
          ))}
      </tbody>
    </table>
  );
}

function Problem() {
  const review = useApp((s) => s.review)!;
  const tab = useApp((s) => s.tabs.find((t) => t.id === review.tabId)) as Tab | undefined;
  const catalog = useApp((s) => s.active?.catalog);
  const rebase = useApp((s) => s.rebaseConflict);
  const outcome = review.outcome;
  if (!outcome || !tab) return null;
  const source = sourceTable(tab);
  const relation = source ? relationOf(catalog, source.schema, source.table) : undefined;

  if (outcome.status === 'conflict') {
    const isUpdate = outcome.changeId.startsWith('u:');
    return (
      <div className="review-section problem" role="alert">
        <div className="review-head">
          <strong>Nothing was saved.</strong>
          <span>{outcome.message}</span>
        </div>
        {isUpdate && outcome.current && relation && <ConflictTable tab={tab} relation={relation} changeId={outcome.changeId} current={outcome.current} />}
        <div className="review-head">
          <span className="muted">Every change is checked against the row as you loaded it, and the whole batch rolls back if one does not match.</span>
          <div className="spacer" />
          <button className="btn" onClick={() => void rebase()}>
            {isUpdate && outcome.current ? 'Use the current row as the starting point' : 'Drop this change'}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="review-section problem">
      <strong>Nothing was saved.</strong>
      <ErrorBanner error={outcome.error} />
    </div>
  );
}

export function ReviewDialog() {
  const review = useApp((s) => s.review);
  const tab = useApp((s) => s.tabs.find((t) => t.id === s.review?.tabId)) as Tab | undefined;
  const active = useApp((s) => s.active);
  const closeReview = useApp((s) => s.closeReview);
  const dropChange = useApp((s) => s.dropReviewChange);
  const save = useApp((s) => s.saveReviewed);
  const cancel = useApp((s) => s.cancelRun);
  if (!review || !tab || !active) return null;

  const source = sourceTable(tab);
  const relation = source ? relationOf(active.catalog, source.schema, source.table) : undefined;
  const subject = source?.table ?? tab.title;
  const { connection } = active;
  const production = connection.environment === 'production';
  const total = review.changes.length;
  const planned = new Map<string, PlannedChange>((review.plan?.changes ?? []).map((c) => [c.id, c]));
  const problemId = review.outcome?.status === 'conflict' ? review.outcome.changeId : review.outcome?.status === 'failed' ? review.outcome.changeId : null;

  const copySql = () => {
    const sql = (review.plan?.changes ?? []).map((c) => c.displaySql).join('\n\n');
    copyAndTell(sql, 'Copied the SQL');
  };

  const saveLabel = review.saving ? 'Saving…' : production ? `Save ${plural(total, 'change')} to production` : `Save ${plural(total, 'change')}`;

  return (
    <Modal label={`Review changes to ${subject}`} onClose={() => !review.saving && closeReview()}>
      <div className="modal-head">
        <h1>Review {plural(total, 'change')} to {subject}</h1>
        <EnvBadge environment={connection.environment} />
        <span className="muted">{connection.name}, {connection.config.host}</span>
      </div>

      <div className="modal-body">
        {review.planError && (
          <div className="review-section problem" role="alert">
            <strong>These changes cannot be saved as they are.</strong>
            <ErrorBanner error={review.planError} />
          </div>
        )}
        {!review.plan && !review.planError && <p className="review-note">Preparing the SQL…</p>}
        <Problem />

        {review.plan &&
          review.changes.map((change: Change) => {
            const p = planned.get(change.id);
            if (!p || !relation) return null;
            const { title, summary } = describeChange(change, tab.staging, relation);
            return (
              <section key={change.id} className={`review-section${problemId === change.id ? ' problem' : ''}`} aria-label={title}>
                <div className="review-head">
                  <span className={`change-icon ${change.kind}`} aria-hidden="true">{ICON[change.kind]}</span>
                  <h2>{title}</h2>
                  <span className="muted">{summary}</span>
                  <div className="spacer" />
                  <button className="btn small" disabled={review.saving} onClick={() => void dropChange(change.id)}>
                    Drop this change
                  </button>
                </div>
                <SqlCode sql={p.displaySql} />
              </section>
            );
          })}

        <p className="review-note">
          Everything runs in one transaction. Each edit or delete must match exactly one row. If someone else already changed a value you edited, nothing is saved and you see the conflict.
          Values are sent as bound parameters; each statement also returns the saved row so the grid shows what is really stored.
        </p>
      </div>

      <div className="modal-foot">
        <button className="btn" disabled={!review.plan} onClick={copySql}>
          Copy SQL
        </button>
        <div className="spacer" />
        {review.saving ? (
          <button className="btn" onClick={() => void cancel(tab.id)}>
            Cancel
          </button>
        ) : (
          <button className="btn" data-autofocus onClick={closeReview}>
            Keep editing
          </button>
        )}
        <button className={`btn ${production ? 'danger' : 'primary'}`} disabled={!review.plan || review.saving || review.outcome?.status === 'conflict'} onClick={() => void save()}>
          {saveLabel}
        </button>
      </div>
    </Modal>
  );
}
