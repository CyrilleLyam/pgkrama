import { useState } from 'react';
import { backend, toBackendError } from '../api/backend';
import type { Environment, SavedConnection, SslMode, TestResult } from '../api/types';
import { parseConnectionUrl } from '../lib/connectionUrl';
import { isLoopbackHost, majorVersion } from '../lib/format';
import { useApp } from '../state/store';
import { Modal } from './Modal';

interface Form {
  name: string;
  environment: Environment;
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  clearPassword: boolean;
  sslMode: SslMode;
  sslRootCert: string;
  readOnly: boolean;
}

const SSL_LABELS: [SslMode, string][] = [
  ['verify-full', 'Verify the certificate and host name (recommended)'],
  ['verify-ca', 'Verify the certificate only'],
  ['require', 'Encrypt, but do not verify (unsafe)'],
  ['disable', 'Off (only for databases on this machine)'],
];

function initial(editing: SavedConnection | null): Form {
  if (editing) {
    const c = editing.config;
    return {
      name: editing.name,
      environment: editing.environment,
      host: c.host,
      port: String(c.port),
      database: c.database,
      user: c.user,
      password: '',
      clearPassword: false,
      sslMode: c.sslMode,
      sslRootCert: c.sslRootCert ?? '',
      readOnly: c.readOnly,
    };
  }
  return {
    name: '',
    environment: 'local',
    host: 'localhost',
    port: '5432',
    database: '',
    user: '',
    password: '',
    clearPassword: false,
    sslMode: 'disable',
    sslRootCert: '',
    readOnly: false,
  };
}

export function ConnectionDialog() {
  const { open, editing } = useApp((s) => s.connectionDialog);
  if (!open) return null;
  return <Dialog key={editing?.id ?? 'new'} editing={editing} />;
}

function Dialog({ editing }: { editing: SavedConnection | null }) {
  const close = useApp((s) => s.closeConnectionDialog);
  const save = useApp((s) => s.saveConnection);
  const openConnection = useApp((s) => s.openConnection);
  const deleteConnection = useApp((s) => s.deleteConnection);
  const askConfirm = useApp((s) => s.askConfirm);

  const [form, setForm] = useState<Form>(() => initial(editing));
  const [touched, setTouched] = useState({ environment: !!editing, ssl: !!editing });
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const set = (patch: Partial<Form>) => {
    setResult(null);
    setForm((f) => {
      const next = { ...f, ...patch };
      if (patch.host !== undefined) {
        const local = isLoopbackHost(next.host);
        if (!touched.ssl) next.sslMode = local ? 'disable' : 'verify-full';
        if (!touched.environment) next.environment = local ? 'local' : 'production';
      }
      return next;
    });
  };

  const applyUrl = (text: string) => {
    setUrl(text);
    const parsed = parseConnectionUrl(text);
    if (!parsed) return;
    const local = isLoopbackHost(parsed.host);
    setTouched((t) => ({ ...t, ssl: parsed.sslMode !== null || t.ssl }));
    setForm((f) => ({
      ...f,
      host: parsed.host || f.host,
      port: parsed.port ? String(parsed.port) : f.port,
      database: parsed.database || f.database,
      user: parsed.user || f.user,
      password: parsed.password ?? f.password,
      sslMode: parsed.sslMode ?? (local ? 'disable' : 'verify-full'),
      environment: touched.environment ? f.environment : local ? 'local' : 'production',
      name: f.name || (parsed.database ? `${parsed.database}@${parsed.host}` : f.name),
    }));
    setResult(null);
  };

  const input = () => ({
    id: editing?.id ?? null,
    name: form.name.trim() || `${form.database || 'postgres'}@${form.host}`,
    environment: form.environment,
    config: {
      host: form.host,
      port: Number(form.port) || 0,
      database: form.database,
      user: form.user,
      sslMode: form.sslMode,
      sslRootCert: form.sslRootCert.trim() === '' ? null : form.sslRootCert.trim(),
      readOnly: form.readOnly,
    },
    password: form.password === '' ? null : form.password,
    clearPassword: form.clearPassword,
  });

  const test = async () => {
    setBusy('test');
    setResult(null);
    try {
      const r: TestResult = await backend().connectionTest(input());
      setResult({
        ok: true,
        text: `Connected: PostgreSQL ${majorVersion(r.serverVersion)} (${r.serverVersion}) in ${r.latencyMs} ms, ${r.encrypted ? 'encrypted' : 'not encrypted'}${r.readOnly ? ', read-only' : ''}.`,
      });
    } catch (e) {
      setResult({ ok: false, text: toBackendError(e).message });
    } finally {
      setBusy(null);
    }
  };

  const submit = async (connect: boolean) => {
    setBusy('save');
    setResult(null);
    try {
      const saved = await save(input());
      close();
      if (connect) await openConnection(saved.id);
    } catch (e) {
      setResult({ ok: false, text: toBackendError(e).message });
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!editing) return;
    const ok = await askConfirm({
      title: `Delete ${editing.name}?`,
      message: 'The saved connection, its history and its saved password are removed from this Mac. The database itself is not touched.',
      confirmLabel: 'Delete connection',
      danger: true,
    });
    if (ok) {
      await deleteConnection(editing.id);
      close();
    }
  };

  const chooseCa = async () => {
    const path = await backend().pickFile('Choose the CA certificate (PEM)');
    if (path) set({ sslRootCert: path });
  };

  const local = isLoopbackHost(form.host);
  const sslWarning =
    form.sslMode === 'require'
      ? 'The connection is encrypted, but anyone in the middle could pretend to be the server.'
      : form.sslMode === 'disable' && !local
        ? 'This server is not on your machine, so passwords and data would cross the network in plain text.'
        : null;
  const field = (label: string, value: string, onChange: (v: string) => void, extra: { type?: string; placeholder?: string; mono?: boolean; autoFocus?: boolean } = {}) => (
    <label>
      {label}
      <input
        className={`input${extra.mono ? ' mono' : ''}`}
        type={extra.type ?? 'text'}
        value={value}
        placeholder={extra.placeholder}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-autofocus={extra.autoFocus ? '' : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );

  return (
    <Modal label={editing ? `Edit ${editing.name}` : 'New connection'} onClose={close} className="medium">
      <div className="modal-head">
        <h1>{editing ? `Edit ${editing.name}` : 'New connection'}</h1>
      </div>
      <div className="modal-body">
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(true);
          }}
        >
          <label className="wide">
            Paste a connection URL (optional)
            <input className="input mono" value={url} placeholder="postgres://user:password@host:5432/database" autoComplete="off" spellCheck={false} onChange={(e) => applyUrl(e.target.value)} />
          </label>
          {field('Name', form.name, (name) => set({ name }), { placeholder: 'Shop (production)' })}
          <label>
            Kind of database
            <select
              className="select"
              value={form.environment}
              onChange={(e) => {
                setTouched((t) => ({ ...t, environment: true }));
                set({ environment: e.target.value as Environment });
              }}
            >
              <option value="local">Local or development</option>
              <option value="staging">Staging</option>
              <option value="production">Production (always labelled)</option>
            </select>
          </label>
          {field('Host', form.host, (host) => set({ host }), { placeholder: 'db.example.com', mono: true, autoFocus: !editing })}
          {field('Port', form.port, (port) => set({ port }), { mono: true })}
          {field('Database', form.database, (database) => set({ database }), { placeholder: 'postgres', mono: true })}
          {field('User', form.user, (user) => set({ user }), { placeholder: 'postgres', mono: true })}
          <label className="wide">
            Password
            <input
              className="input mono"
              type="password"
              value={form.password}
              placeholder={editing?.hasPassword && !form.clearPassword ? 'Saved in your Keychain. Type to replace it' : 'Stored in your Keychain, never in a file'}
              autoComplete="new-password"
              onChange={(e) => set({ password: e.target.value, clearPassword: false })}
            />
            {editing?.hasPassword && (
              <span className="hint">
                <button type="button" className="link" onClick={() => set({ password: '', clearPassword: !form.clearPassword })}>
                  {form.clearPassword ? 'Keep the saved password' : 'Forget the saved password'}
                </button>
              </span>
            )}
          </label>
          <label className="wide">
            Encryption (TLS)
            <select
              className="select"
              value={form.sslMode}
              onChange={(e) => {
                setTouched((t) => ({ ...t, ssl: true }));
                set({ sslMode: e.target.value as SslMode });
              }}
            >
              {SSL_LABELS.map(([mode, label]) => (
                <option key={mode} value={mode}>{label}</option>
              ))}
            </select>
            {sslWarning && <span className="hint warn" role="alert">{sslWarning}</span>}
          </label>
          {(form.sslMode === 'verify-full' || form.sslMode === 'verify-ca') && (
            <label className="wide">
              CA certificate (optional: the system's trusted roots are used when empty)
              <span className="row">
                <input className="input mono" value={form.sslRootCert} placeholder="/path/to/ca.pem" spellCheck={false} onChange={(e) => set({ sslRootCert: e.target.value })} />
                <button type="button" className="btn" onClick={() => void chooseCa()}>
                  Choose…
                </button>
              </span>
            </label>
          )}
          <label className="wide" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={form.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />
            <span>
              Read-only: start every session with <code>default_transaction_read_only</code>.{' '}
              <span className="muted">A guard against accidents. SQL can switch it off, so real protection needs a read-only database role.</span>
            </span>
          </label>
          {result && (
            <div className={`test-result wide ${result.ok ? 'ok' : 'bad'}`} role={result.ok ? 'status' : 'alert'}>
              {result.text}
            </div>
          )}
          <button type="submit" hidden />
        </form>
      </div>
      <div className="modal-foot">
        {editing && (
          <button className="btn" onClick={() => void remove()} disabled={busy !== null}>
            Delete
          </button>
        )}
        <button className="btn" onClick={() => void test()} disabled={busy !== null}>
          {busy === 'test' ? 'Testing…' : 'Test connection'}
        </button>
        <div className="spacer" />
        <button className="btn" onClick={close}>
          Cancel
        </button>
        <button className="btn" onClick={() => void submit(false)} disabled={busy !== null}>
          Save
        </button>
        <button className="btn primary" onClick={() => void submit(true)} disabled={busy !== null}>
          Save and connect
        </button>
      </div>
    </Modal>
  );
}
