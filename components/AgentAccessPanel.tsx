'use client';
// Admin Settings > Agent access (owner only): keys that let an AI agent such as Viktor read and edit
// client data through /api/agent, what each key has changed, and how to connect it.

import { useCallback, useEffect, useState } from 'react';
import { Bot, Check, Copy, KeyRound, Loader2 } from 'lucide-react';

interface KeyInfo {
  id: number; name: string; prefix: string; billing: boolean;
  createdAt: string; lastUsedAt: string | null; revokedAt: string | null;
}
interface Change {
  id: number; at: string; keyName: string; clientName: string | null; resource: string;
  changes: Record<string, [unknown, unknown]>;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Never');
const shown = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v));

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn-ghost text-xs flex items-center gap-1.5 shrink-0"
      onClick={() => { navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}>
      {done ? <><Check size={12} style={{ color: 'var(--green)' }} /> Copied</> : <><Copy size={12} /> Copy</>}
    </button>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span style={{ color: 'var(--text-muted)' }}>{label}:</span>
      <code className="text-xs px-2 py-1 rounded font-mono break-all" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>{value}</code>
      <CopyButton text={value} />
    </div>
  );
}

export default function AgentAccessPanel() {
  const [keys, setKeys] = useState<KeyInfo[] | null>(null);
  const [changes, setChanges] = useState<Change[]>([]);
  const [name, setName] = useState('Viktor');
  const [billing, setBilling] = useState(false);
  const [created, setCreated] = useState<{ key: string; info: KeyInfo } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch('/api/agent-keys');
    const data = await res.json().catch(() => null);
    if (!res.ok) { setError(data?.error ?? `The server returned ${res.status}.`); return; }
    setKeys(data.keys);
    setChanges(data.changes);
  }, []);

  useEffect(() => { load().catch(() => setError('Could not reach the server.')); }, [load]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch('/api/agent-keys', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, billing_access: billing }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok) { setCreated(data); await load(); } else setError(data?.error ?? `The server returned ${res.status}.`);
    setBusy(false);
  }

  async function revoke(k: KeyInfo) {
    if (!confirm(`Revoke the key "${k.name}"? Whatever uses it stops working at once. This can't be undone.`)) return;
    const res = await fetch(`/api/agent-keys/${k.id}`, { method: 'DELETE' });
    if (!res.ok) setError((await res.json().catch(() => null))?.error ?? `The server returned ${res.status}.`);
    if (created?.info.id === k.id) setCreated(null);
    await load();
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <div className="space-y-6">
      <div className="card p-6">
        <h2 className="font-semibold mb-1 flex items-center gap-2"><Bot size={16} style={{ color: 'var(--accent)' }} /> Agent access</h2>
        <p className="text-sm mb-4" style={{ color: 'var(--text-muted)' }}>
          A key lets an AI agent such as Viktor read and edit client data the way an admin does. It can replace API keys but never read them,
          can&apos;t change a client&apos;s sign-in email, create or delete anything, manage logins, or open the Income Statement, Sales Tracker or Payroll.
          Every change it makes is listed below.
        </p>
        <form onSubmit={create} className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--text-muted)' }}>Key name</label>
            <input className="input w-48" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />
          </div>
          <label className="flex items-center gap-2 text-sm pb-2 cursor-pointer">
            <input type="checkbox" checked={billing} onChange={(e) => setBilling(e.target.checked)} />
            Let it see and change retainers
          </label>
          <button type="submit" className="btn-primary text-sm flex items-center gap-2" disabled={busy}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : <KeyRound size={14} />} Create key
          </button>
        </form>
        {error && <p className="text-sm mt-3" style={{ color: 'var(--red)' }}>{error}</p>}
      </div>

      {created && (
        <div className="card p-6 space-y-4 text-sm" style={{ borderColor: 'var(--accent)' }}>
          <p className="font-semibold">Copy the key for &quot;{created.info.name}&quot; now — it won&apos;t be shown again.</p>
          <Line label="Key" value={created.key} />
          <p className="font-medium pt-1">To connect Viktor</p>
          <ol className="list-decimal pl-5 space-y-2" style={{ color: 'var(--text-muted)' }}>
            <li>In Viktor, open Integrations, click <strong style={{ color: 'var(--text)' }}>Add Custom</strong>, choose <strong style={{ color: 'var(--text)' }}>API</strong>, then <strong style={{ color: 'var(--text)' }}>Next</strong>.</li>
            <li><Line label="Base URL" value={`${origin}/api/agent`} /></li>
            <li>Authentication: <strong style={{ color: 'var(--text)' }}>Bearer token</strong> — paste the key into that form (not into a chat).</li>
            <li>Allowed methods: <strong style={{ color: 'var(--text)' }}>GET</strong> and <strong style={{ color: 'var(--text)' }}>PATCH</strong> only.</li>
            <li><Line label="Documentation URL" value={`${origin}/api/agent/docs`} /></li>
            <li>After adding it, set the editing (PATCH) tool to <strong style={{ color: 'var(--text)' }}>Ask for confirmation</strong>.</li>
          </ol>
        </div>
      )}

      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b font-semibold text-sm" style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}>Keys</div>
        {keys === null ? (
          <p className="text-sm p-4" style={{ color: 'var(--text-muted)' }}>Loading…</p>
        ) : keys.length === 0 ? (
          <p className="text-sm p-4" style={{ color: 'var(--text-muted)' }}>No keys yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border)' }}>
                  {['Name', 'Key', 'Retainers', 'Created', 'Last used', ''].map((h) => (
                    <th key={h} className="text-left px-4 py-2.5 font-medium text-xs" style={{ color: 'var(--text-muted)' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.id} style={{ borderTop: '1px solid var(--border)', opacity: k.revokedAt ? 0.55 : 1 }}>
                    <td className="px-4 py-2.5 font-medium">{k.name}</td>
                    <td className="px-4 py-2.5 font-mono text-xs" style={{ color: 'var(--text-muted)' }}>{k.prefix}…</td>
                    <td className="px-4 py-2.5" style={{ color: 'var(--text-muted)' }}>{k.billing ? 'Yes' : 'No'}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{when(k.createdAt)}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{when(k.lastUsedAt)}</td>
                    <td className="px-4 py-2.5 text-right">
                      {k.revokedAt ? (
                        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Revoked {when(k.revokedAt)}</span>
                      ) : (
                        <button className="btn-ghost text-xs" style={{ color: 'var(--red)', borderColor: 'var(--red)' }} onClick={() => revoke(k)}>Revoke</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b font-semibold text-sm" style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}>Recent changes made with these keys</div>
        {changes.length === 0 ? (
          <p className="text-sm p-4" style={{ color: 'var(--text-muted)' }}>Nothing has been changed yet.</p>
        ) : (
          <ul>
            {changes.map((c) => (
              <li key={c.id} className="px-4 py-3 text-sm" style={{ borderTop: '1px solid var(--border)' }}>
                <p>
                  <strong>{c.clientName ?? 'Client'}</strong> <span style={{ color: 'var(--text-muted)' }}>· {c.resource} · {c.keyName} · {when(c.at)}</span>
                </p>
                <ul className="text-xs mt-1 space-y-0.5" style={{ color: 'var(--text-muted)' }}>
                  {Object.entries(c.changes).map(([field, [from, to]]) => (
                    <li key={field} className="break-words"><span className="font-medium">{field}</span>: {shown(from)} → <span style={{ color: 'var(--text)' }}>{shown(to)}</span></li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
