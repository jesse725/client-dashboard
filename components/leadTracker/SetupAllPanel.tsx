'use client';
// Admin-only: map every client's still-unmapped stages from the suggestions in
// one go, then sync everyone. It shows exactly what it will do first — grouped,
// because the clients share a pipeline template and most are identical — and
// does nothing until the admin confirms.

import { useEffect, useState } from 'react';
import { ArrowRight, CheckCircle, Loader2, X } from 'lucide-react';
import type { SetupPreview, SetupResult } from '@/lib/leadTracker/types';
import type { Side } from '@/lib/side';
import { ErrorNote, Spinner, api } from './ui';

// side: only that side's clients (AV or ALF); omitted = everyone.
export default function SetupAllPanel({ onClose, onDone, side }: { onClose: () => void; onDone: () => void; side?: Side }) {
  const [preview, setPreview] = useState<SetupPreview | null>(null);
  const [result, setResult] = useState<SetupResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<SetupPreview>(`/api/tracker/setup${side ? `?side=${side}` : ''}`)
      .then(setPreview)
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load the plan.'));
  }, [side]);

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      setResult(await api<SetupResult>('/api/tracker/setup', { method: 'POST', body: JSON.stringify({ confirm: true, side }) }));
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  const nothingToDo = preview && preview.clientsToSetUp === 0 && preview.noStagesYet.length === 0;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 overflow-y-auto" style={{ background: 'rgba(0,0,0,0.65)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="card w-full max-w-2xl p-6 my-8">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-lg">Set up all clients</h2>
          <button onClick={onClose} className="hover:opacity-70" style={{ color: 'var(--text-muted)' }} aria-label="Close"><X size={18} /></button>
        </div>
        <p className="text-xs mb-5" style={{ color: 'var(--text-muted)' }}>
          Maps every stage that isn&apos;t mapped yet using the suggestions (the stages each client already confirmed when it was
          onboarded, then the stage names), then pulls everyone&apos;s leads. Stages that are already mapped are never changed, and
          nothing in GoHighLevel is touched.
        </p>

        {error && <div className="mb-4"><ErrorNote message={error} /></div>}
        {!preview && !error && <Spinner label="Working out what needs doing…" />}

        {nothingToDo && !result && (
          <p className="text-sm flex items-center gap-2" style={{ color: 'var(--green)' }}>
            <CheckCircle size={14} /> Every client already has all of its stages mapped.
          </p>
        )}

        {preview && !nothingToDo && !result && (
          <div className="space-y-5">
            <p className="text-sm">
              <strong>{preview.stagesToMap}</strong> stage{preview.stagesToMap === 1 ? '' : 's'} across{' '}
              <strong>{preview.clientsToSetUp}</strong> client{preview.clientsToSetUp === 1 ? '' : 's'} will be mapped
              {preview.stagesNeedingChoice > 0 && <>; <strong style={{ color: 'var(--yellow)' }}>{preview.stagesNeedingChoice}</strong> will still need a person to choose</>}.
            </p>

            <div className="space-y-3">
              {preview.groups.map((g, i) => (
                <div key={i} className="card-2 p-4 space-y-2">
                  <p className="text-sm font-medium">
                    {g.clients.length} client{g.clients.length === 1 ? '' : 's'}
                    <span className="font-normal" style={{ color: 'var(--text-muted)' }}>
                      {' '}— {g.clients.slice(0, 6).map((c) => c.name).join(', ')}{g.clients.length > 6 ? ` and ${g.clients.length - 6} more` : ''}
                    </span>
                  </p>
                  {g.willMap.length > 0 && (
                    <ul className="text-sm space-y-1">
                      {g.willMap.map((m) => (
                        <li key={m.stage} className="flex items-center gap-2">
                          <span>{m.stage}</span> <ArrowRight size={12} style={{ color: 'var(--text-muted)' }} /> <strong>{m.as}</strong>
                        </li>
                      ))}
                    </ul>
                  )}
                  {g.needsChoice.length > 0 && (
                    <p className="text-xs" style={{ color: 'var(--yellow)' }}>
                      Needs your choice (no suggestion): {g.needsChoice.join(', ')}
                    </p>
                  )}
                </div>
              ))}
            </div>

            {preview.noStagesYet.length > 0 && (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                {preview.noStagesYet.length} client{preview.noStagesYet.length === 1 ? ' has' : 's have'} no stage list yet
                ({preview.noStagesYet.slice(0, 5).map((c) => c.name).join(', ')}{preview.noStagesYet.length > 5 ? '…' : ''}); their stages will be
                fetched from GoHighLevel first, and any that can&apos;t be (no pipeline connected, key rejected) will be listed afterwards.
              </p>
            )}

            <button onClick={apply} disabled={busy} className="btn-primary w-full flex items-center justify-center gap-2">
              {busy ? <><Loader2 size={14} className="animate-spin" /> Mapping and starting the sync…</> : 'Map them and sync every client'}
            </button>
          </div>
        )}

        {result && (
          <div className="space-y-4">
            <p className="text-sm flex items-center gap-2" style={{ color: 'var(--green)' }}>
              <CheckCircle size={14} /> Mapped {result.mapped.reduce((n, m) => n + m.stages, 0)} stage
              {result.mapped.reduce((n, m) => n + m.stages, 0) === 1 ? '' : 's'} across {result.mapped.length} client
              {result.mapped.length === 1 ? '' : 's'}.{' '}
              {result.syncStarted ? 'A sync of every client has started — leads fill in over the next minute or two.' : 'A sync is already running.'}
            </p>
            {result.needsChoice.length > 0 && (
              <div className="text-xs space-y-1" style={{ color: 'var(--yellow)' }}>
                <p className="font-semibold">Still need a person to choose a meaning:</p>
                <ul className="space-y-0.5">
                  {result.needsChoice.map((n) => <li key={n.clientId}>{n.clientName}: {n.stages.join(', ')}</li>)}
                </ul>
              </div>
            )}
            {result.errors.length > 0 && (
              <div className="text-xs space-y-1" style={{ color: 'var(--red)' }}>
                <p className="font-semibold">Couldn&apos;t be set up:</p>
                <ul className="space-y-0.5">
                  {result.errors.map((n) => <li key={n.clientId}>{n.clientName}: {n.error}</li>)}
                </ul>
              </div>
            )}
            <button onClick={onClose} className="btn-ghost w-full">Close</button>
          </div>
        )}
      </div>
    </div>
  );
}
