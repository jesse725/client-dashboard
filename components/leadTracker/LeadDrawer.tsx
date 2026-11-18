'use client';
// One lead: where it is, how long it's been there, what's due, and its full
// stage history. Same right-slide-over markup as the client drawer on the
// Client Success page. Read-only — stages are changed in GoHighLevel.

import { useEffect, useState } from 'react';
import { ArrowRight, Clock, ExternalLink, X } from 'lucide-react';
import type { LeadDetail } from '@/lib/leadTracker/types';
import { ErrorNote, Spinner, StageBadge, api, fmtDateTime, fmtDuration, useStageLabels } from './ui';

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2.5 border-b" style={{ borderColor: 'var(--border)' }}>
      <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span className="text-sm text-right">{children}</span>
    </div>
  );
}

const UNIT: Record<string, string> = { minutes: 'minutes', hours: 'hours', business_days: 'business days' };

// Mounted with key={leadId}, so opening another lead starts from a clean slate.
export default function LeadDrawer({ leadId, onClose }: { leadId: number; onClose: () => void }) {
  const STAGE_LABELS = useStageLabels();
  const [lead, setLead] = useState<LeadDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<LeadDetail>(`/api/tracker/leads/${leadId}`)
      .then((d) => { if (!cancelled) setLead(d); })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load this lead.'); });
    return () => { cancelled = true; };
  }, [leadId]);

  // Escape closes it (the rest of the dashboard's drawers don't, but it is the
  // expected behaviour for a slide-over).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const std = lead?.standard;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      style={{ background: 'rgba(0,0,0,0.5)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="w-full max-w-md h-full overflow-y-auto flex flex-col"
        style={{ background: 'var(--background)', borderLeft: '1px solid var(--border)' }}
        role="dialog" aria-label="Lead details">
        <div className="sticky top-0 z-10 flex items-center justify-between px-6 py-4 border-b"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}>
          <div className="min-w-0">
            <p className="font-semibold truncate">{lead?.contactName ?? 'Lead'}</p>
            {lead && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{lead.clientName}</p>}
          </div>
          <button onClick={onClose} className="hover:opacity-70" style={{ color: 'var(--text-muted)' }} aria-label="Close"><X size={18} /></button>
        </div>

        <div className="p-6 space-y-6">
          {error && <ErrorNote message={error} />}
          {!lead && !error && <Spinner />}

          {lead && (
            <>
              <div>
                <div className="flex items-center gap-2 flex-wrap mb-2">
                  <StageBadge stage={lead.stage} />
                  {lead.ghlStageName && (
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>GHL stage: {lead.ghlStageName}</span>
                  )}
                </div>
                {lead.overdue && (
                  <p className="text-sm flex items-center gap-1.5" style={{ color: 'var(--red)' }}>
                    <Clock size={14} /> Past its call-back standard by {fmtDuration(lead.overdueMinutes * 60_000)}
                  </p>
                )}
                {lead.stage === null && (
                  <p className="text-xs mt-1" style={{ color: 'var(--yellow)' }}>
                    This lead&apos;s GoHighLevel stage hasn&apos;t been mapped to a tracker stage yet.
                  </p>
                )}
              </div>

              <div>
                <Row label="In this stage since">{fmtDateTime(lead.stageChangedAt)}</Row>
                {lead.ghlStageName && lead.ghlStageChangedAt && lead.ghlStageChangedAt !== lead.stageChangedAt && (
                  <Row label={`In “${lead.ghlStageName}” since`}>{fmtDateTime(lead.ghlStageChangedAt)}</Row>
                )}
                <Row label="Call-back standard">{std?.text ?? '—'}{std && UNIT[std.unit] ? ` (${std.value} ${UNIT[std.unit]})` : ''}</Row>
                <Row label="Call due by">{lead.callbackDueAt ? fmtDateTime(lead.callbackDueAt) : '—'}</Row>
                <Row label="Source">{lead.source ?? '—'}</Row>
                <Row label="Created">{fmtDateTime(lead.createdAt)}</Row>
                <Row label="Appointment">{lead.appointmentAt ? fmtDateTime(lead.appointmentAt) : '—'}</Row>
                {lead.ghlStatus && lead.ghlStatus !== 'open' && (
                  <Row label="GHL status"><span style={{ textTransform: 'capitalize' }}>{lead.ghlStatus}</span></Row>
                )}
                <Row label="First seen here">{fmtDateTime(lead.firstSeenAt)}</Row>
              </div>

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide mb-3" style={{ color: 'var(--text-muted)' }}>Stage history</h3>
                {lead.history.length === 0 ? (
                  <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                    No stage changes recorded yet. History starts when a lead&apos;s stage is mapped and synced.
                  </p>
                ) : (
                  <ol className="space-y-3">
                    {[...lead.history].reverse().map((h, i) => (
                      <li key={`${h.occurredAt}-${i}`} className="flex items-start gap-3">
                        <span className="mt-1.5 w-2 h-2 rounded-full shrink-0" style={{ background: 'var(--accent)' }} />
                        <div>
                          <p className="text-sm flex items-center gap-1.5 flex-wrap">
                            {h.from ? <>{STAGE_LABELS[h.from]} <ArrowRight size={12} style={{ color: 'var(--text-muted)' }} /></> : <span style={{ color: 'var(--text-muted)' }}>First seen in</span>}
                            <strong>{STAGE_LABELS[h.to]}</strong>
                          </p>
                          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            {fmtDateTime(h.occurredAt)}
                            {Math.abs(Date.parse(h.detectedAt) - Date.parse(h.occurredAt)) > 10 * 60_000 &&
                              ` · noticed ${fmtDateTime(h.detectedAt)}`}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </div>

              {lead.ghlUrl ? (
                <a href={lead.ghlUrl} target="_blank" rel="noopener noreferrer" className="btn-primary w-full flex items-center justify-center gap-2">
                  <ExternalLink size={14} /> Open in GoHighLevel
                </a>
              ) : (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>No GoHighLevel location is saved for this client, so there is no link.</p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
