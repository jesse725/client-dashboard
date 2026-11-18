'use client';
// Admin-only: tell the tracker what each of a client's GoHighLevel stages means
// in the tracker's stage vocabulary. Suggestions are pre-filled but are only a
// starting point — nothing is applied until the admin saves.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle, GitCompare, Loader2, RefreshCw, X } from 'lucide-react';
import { STAGE_KEYS, StageKey, isStageKey } from '@/lib/leadTracker/stages';
import type { MappingResponse, ReconcileResponse } from '@/lib/leadTracker/types';
import { ErrorNote, Spinner, api, fmtDateTime, useStageLabels } from './ui';

export default function StageMappingPanel({
  clientId, clientName, onClose, onChanged,
}: {
  clientId: number;
  clientName: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const STAGE_LABELS = useStageLabels();
  const [data, setData] = useState<MappingResponse | null>(null);
  // What the dropdowns currently show: confirmed value, else the suggestion, else blank.
  const [draft, setDraft] = useState<Record<string, StageKey | ''>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'refresh' | 'copy' | 'compare' | null>(null);
  const [copyTargets, setCopyTargets] = useState<number[]>([]);
  const [compare, setCompare] = useState<ReconcileResponse | null>(null);

  const adopt = useCallback((m: MappingResponse) => {
    setData(m);
    setDraft(Object.fromEntries(m.stages.map((s) => [s.ghlStageId, s.canonicalStage ?? s.suggestedStage ?? ''])));
  }, []);

  useEffect(() => {
    api<MappingResponse>(`/api/tracker/clients/${clientId}/mapping`)
      .then(adopt)
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load the stages.'));
  }, [clientId, adopt]);

  const active = useMemo(() => data?.stages.filter((s) => s.active) ?? [], [data]);
  const inactive = useMemo(() => data?.stages.filter((s) => !s.active) ?? [], [data]);

  // Rows the admin has changed or is confirming for the first time.
  const pending = useMemo(
    () => active.filter((s) => {
      const d = draft[s.ghlStageId];
      return d && isStageKey(d) && (d !== s.canonicalStage || !s.confirmed);
    }),
    [active, draft],
  );

  async function run<T>(kind: NonNullable<typeof busy>, fn: () => Promise<T>) {
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      return await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    const m = await run('save', () => api<MappingResponse>(`/api/tracker/clients/${clientId}/mapping`, {
      method: 'PUT',
      body: JSON.stringify({ assignments: pending.map((s) => ({ ghlStageId: s.ghlStageId, canonicalStage: draft[s.ghlStageId] })) }),
    }));
    if (m) {
      adopt(m);
      setNotice(m.complete ? 'Saved — every stage is mapped.' : `Saved — ${m.unmapped} stage${m.unmapped === 1 ? '' : 's'} still to map.`);
      onChanged();
    }
  }

  async function refresh() {
    const m = await run('refresh', () => api<MappingResponse>(`/api/tracker/clients/${clientId}/mapping/refresh`, { method: 'POST', body: '{}' }));
    if (m) { adopt(m); setNotice('Stages re-fetched from GoHighLevel.'); onChanged(); }
  }

  async function copy() {
    const r = await run('copy', () => api<{ copiedTo: { clientId: number; stages: number }[] }>(
      `/api/tracker/clients/${clientId}/mapping/copy`,
      { method: 'POST', body: JSON.stringify({ targetClientIds: copyTargets }) },
    ));
    if (r) {
      const n = r.copiedTo.reduce((a, c) => a + c.stages, 0);
      setNotice(`Copied ${n} stage mapping${n === 1 ? '' : 's'} to ${r.copiedTo.length} client${r.copiedTo.length === 1 ? '' : 's'}.`);
      setCopyTargets([]);
      onChanged();
    }
  }

  async function runCompare() {
    const r = await run('compare', () => api<ReconcileResponse>(`/api/tracker/clients/${clientId}/reconcile`));
    if (r) setCompare(r);
  }

  const confirmedAll = data?.complete ?? false;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 overflow-y-auto" style={{ background: 'rgba(0,0,0,0.65)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="card w-full max-w-3xl p-6 my-8">
        <div className="flex items-center justify-between mb-1">
          <div>
            <h2 className="font-semibold text-lg">Stage mapping</h2>
            <p className="text-sm" style={{ color: 'var(--text-muted)' }}>{clientName}</p>
          </div>
          <button onClick={onClose} className="hover:opacity-70" style={{ color: 'var(--text-muted)' }} aria-label="Close"><X size={18} /></button>
        </div>
        <p className="text-xs mb-4" style={{ color: 'var(--text-muted)' }}>
          Choose what each GoHighLevel stage means. The tracker only reads from GoHighLevel — nothing here changes it.
          Greyed suggestions are guesses from the stage name: check them, then save.
        </p>

        {error && <div className="mb-4"><ErrorNote message={error} /></div>}
        {notice && !error && (
          <p className="text-sm mb-4 flex items-center gap-2" style={{ color: 'var(--green)' }}><CheckCircle size={14} /> {notice}</p>
        )}
        {!data && !error && <Spinner label="Loading this client's stages…" />}

        {data && (
          <div className="space-y-5">
            {data.stages.length === 0 && (
              <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                No stages have been fetched for this client yet. Use <strong>Re-fetch stages</strong> (uses the client&apos;s saved GoHighLevel connection).
              </p>
            )}

            {active.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm" style={{ minWidth: 520 }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--border)' }}>
                      <th className="text-left py-2 pr-3 text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>GoHighLevel stage</th>
                      <th className="text-center py-2 px-3 text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Leads</th>
                      <th className="text-left py-2 pl-3 text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Means</th>
                    </tr>
                  </thead>
                  <tbody>
                    {active.map((s, i) => {
                      const d = draft[s.ghlStageId] ?? '';
                      const suggestionOnly = !s.confirmed && d !== '' && d === s.suggestedStage;
                      return (
                        <tr key={s.ghlStageId} style={{ borderBottom: i < active.length - 1 ? '1px solid var(--border)' : 'none' }}>
                          <td className="py-2.5 pr-3">
                            <span className="font-medium">{s.name}</span>
                            {!s.confirmed && d === '' && <span className="ml-2 text-xs" style={{ color: 'var(--yellow)' }}>needs a choice</span>}
                          </td>
                          <td className="py-2.5 px-3 text-center" style={{ color: s.leadCount > 0 ? 'var(--text)' : 'var(--text-muted)' }}>{s.leadCount || '–'}</td>
                          <td className="py-2.5 pl-3">
                            <select
                              className="input"
                              value={d}
                              style={{ color: suggestionOnly ? 'var(--text-muted)' : undefined, fontStyle: suggestionOnly ? 'italic' : undefined }}
                              onChange={(e) => setDraft({ ...draft, [s.ghlStageId]: (isStageKey(e.target.value) ? e.target.value : '') as StageKey | '' })}
                            >
                              <option value="">— not mapped —</option>
                              {STAGE_KEYS.map((k) => (
                                <option key={k} value={k}>{STAGE_LABELS[k]}{k === s.suggestedStage && !s.confirmed ? ' (suggested)' : ''}</option>
                              ))}
                            </select>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {inactive.length > 0 && (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                No longer in the pipeline (kept so history still reads correctly): {inactive.map((s) => s.name).join(', ')}.
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              <button className="btn-primary flex items-center gap-2" onClick={save} disabled={busy !== null || pending.length === 0}>
                {busy === 'save' ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle size={14} />}
                Save {pending.length > 0 ? `${pending.length} mapping${pending.length === 1 ? '' : 's'}` : 'mapping'}
              </button>
              <button className="btn-ghost flex items-center gap-2" onClick={refresh} disabled={busy !== null}>
                <RefreshCw size={14} className={busy === 'refresh' ? 'animate-spin' : ''} /> Re-fetch stages
              </button>
              <button className="btn-ghost flex items-center gap-2" onClick={runCompare} disabled={busy !== null}>
                {busy === 'compare' ? <Loader2 size={14} className="animate-spin" /> : <GitCompare size={14} />} Compare with GoHighLevel
              </button>
            </div>

            {confirmedAll && data.identicalClients.length > 0 && (
              <div className="card-2 p-4 space-y-3">
                <p className="text-sm font-medium">Apply to other clients with the same stages</p>
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  These clients have exactly the same stage names. Only stages they haven&apos;t mapped yet are filled in — nothing already chosen is overwritten.
                </p>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {data.identicalClients.map((c) => (
                    <label key={c.id} className="text-sm flex items-center gap-1.5">
                      <input type="checkbox" checked={copyTargets.includes(c.id)}
                        onChange={(e) => setCopyTargets(e.target.checked ? [...copyTargets, c.id] : copyTargets.filter((x) => x !== c.id))} />
                      {c.name}
                    </label>
                  ))}
                </div>
                <button className="btn-ghost text-sm" disabled={busy !== null || copyTargets.length === 0} onClick={copy}>
                  {busy === 'copy' ? 'Copying…' : `Copy to ${copyTargets.length} client${copyTargets.length === 1 ? '' : 's'}`}
                </button>
              </div>
            )}

            {compare && (
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                  GoHighLevel vs the tracker
                </h3>
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  GoHighLevel was read live at {fmtDateTime(compare.fetchedAt)}; the tracker last synced {compare.lastSyncAt ? fmtDateTime(compare.lastSyncAt) : 'never'}.
                  The tracker only mirrors leads created since {fmtDateTime(compare.scopeSince)}, so compare against the middle column.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm" style={{ minWidth: 480 }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid var(--border)' }}>
                        {['Stage', 'GHL (all)', 'GHL (tracked period)', 'Tracker', 'Difference'].map((h, i) => (
                          <th key={h} className={`py-2 text-xs font-semibold uppercase tracking-wide ${i === 0 ? 'text-left' : 'text-center'}`} style={{ color: 'var(--text-muted)' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {compare.rows.map((r) => (
                        <tr key={r.stageId || 'none'} style={{ borderBottom: '1px solid var(--border)' }}>
                          <td className="py-2">{r.name}</td>
                          <td className="py-2 text-center">{r.ghlAll}</td>
                          <td className="py-2 text-center">{r.ghlInScope}</td>
                          <td className="py-2 text-center">{r.tracker}</td>
                          <td className="py-2 text-center font-semibold" style={{ color: r.difference === 0 ? 'var(--green)' : 'var(--red)' }}>
                            {r.difference > 0 ? `+${r.difference}` : r.difference}
                          </td>
                        </tr>
                      ))}
                      <tr>
                        <td className="py-2 font-semibold">Total</td>
                        <td className="py-2 text-center font-semibold">{compare.totals.ghlAll}</td>
                        <td className="py-2 text-center font-semibold">{compare.totals.ghlInScope}</td>
                        <td className="py-2 text-center font-semibold">{compare.totals.tracker}</td>
                        <td className="py-2 text-center font-semibold" style={{ color: compare.totals.difference === 0 ? 'var(--green)' : 'var(--red)' }}>
                          {compare.totals.difference > 0 ? `+${compare.totals.difference}` : compare.totals.difference}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
