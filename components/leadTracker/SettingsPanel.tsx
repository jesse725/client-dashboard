'use client';
// Admin-only: the thresholds, target rates and call-back standards the flags and
// the "Needs a call" list are judged against.

import { useEffect, useState } from 'react';
import { CheckCircle, X } from 'lucide-react';
import type { Standard, StandardUnit, TrackerSettings } from '@/lib/leadTracker/settings';
import { STAGE_KEYS, StageKey } from '@/lib/leadTracker/stages';
import { ErrorNote, Spinner, api, useStageLabels } from './ui';

const UNIT_LABEL: Record<StandardUnit, string> = {
  minutes: 'minutes',
  hours: 'hours',
  business_days: 'business days',
  same_day: 'same day',
  none: 'no clock',
};

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-sm font-medium mb-1">{label}</span>
      {children}
      {hint && <span className="block text-xs mt-1" style={{ color: 'var(--text-muted)' }}>{hint}</span>}
    </label>
  );
}

export default function SettingsPanel({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const STAGE_LABELS = useStageLabels();
  const [s, setS] = useState<TrackerSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api<TrackerSettings>('/api/tracker/settings')
      .then(setS)
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load settings.'));
  }, []);

  const num = (v: string) => (v.trim() === '' ? NaN : Number(v));

  async function save() {
    if (!s) return;
    setSaving(true);
    setError(null);
    try {
      const next = await api<TrackerSettings>('/api/tracker/settings', { method: 'PUT', body: JSON.stringify(s) });
      setS(next);
      setSaved(true);
      onSaved();
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  }

  const setStd = (k: StageKey, patch: Partial<Standard>) =>
    setS((cur) => (cur ? { ...cur, standards: { ...cur.standards, [k]: { ...cur.standards[k], ...patch } } } : cur));

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 overflow-y-auto" style={{ background: 'rgba(0,0,0,0.65)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="card w-full max-w-2xl p-6 my-8">
        <div className="flex items-center justify-between mb-2">
          <h2 className="font-semibold text-lg">Lead Tracker settings</h2>
          <button onClick={onClose} className="hover:opacity-70" style={{ color: 'var(--text-muted)' }} aria-label="Close"><X size={18} /></button>
        </div>
        <p className="text-xs mb-5 px-3 py-2 rounded-lg" style={{ background: 'var(--surface-2)', color: 'var(--yellow)' }}>
          These numbers are starting placeholders, not measured figures — replace them with the agency&apos;s real standards.
        </p>

        {!s && !error && <Spinner />}
        {error && <div className="mb-4"><ErrorNote message={error} /></div>}

        {s && (
          <div className="space-y-6">
            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Flags</h3>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="No recent leads (days)" hint="Flag a client with no new lead in this many days.">
                  <input className="input" type="number" min={1} value={s.noRecentLeadsDays}
                    onChange={(e) => setS({ ...s, noRecentLeadsDays: num(e.target.value) })} />
                </Field>
                <Field label="Leads waiting (minutes)" hint="A new lead not called within this long.">
                  <input className="input" type="number" min={1} value={s.leadsWaitingMinutes}
                    onChange={(e) => setS({ ...s, leadsWaitingMinutes: num(e.target.value) })} />
                </Field>
                <Field label="Results missing (days)" hint="A lead showed up this long ago with no result reported.">
                  <input className="input" type="number" min={1} value={s.resultsMissingDays}
                    onChange={(e) => setS({ ...s, resultsMissingDays: num(e.target.value) })} />
                </Field>
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Target rates (%)</h3>
              <div className="grid gap-3 sm:grid-cols-4">
                <Field label="Contact">
                  <input className="input" type="number" min={0} max={100} value={s.targetContactPct}
                    onChange={(e) => setS({ ...s, targetContactPct: num(e.target.value) })} />
                </Field>
                <Field label="Booking">
                  <input className="input" type="number" min={0} max={100} value={s.targetBookingPct}
                    onChange={(e) => setS({ ...s, targetBookingPct: num(e.target.value) })} />
                </Field>
                <Field label="Show">
                  <input className="input" type="number" min={0} max={100} value={s.targetShowPct}
                    onChange={(e) => setS({ ...s, targetShowPct: num(e.target.value) })} />
                </Field>
                <Field label="Min. sample" hint="Smallest count a rate flag will fire on.">
                  <input className="input" type="number" min={1} value={s.minSample}
                    onChange={(e) => setS({ ...s, minSample: num(e.target.value) })} />
                </Field>
              </div>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                A rate is only flagged when the client has at least 10 leads in the window and the rate is strictly below its target.
              </p>
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Call-back standards</h3>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                The text is what people read. A clock (minutes, hours, business days or same day) is what makes a lead
                show up under &quot;Needs a call&quot; once it is overdue; &quot;no clock&quot; keeps it informational.
              </p>
              <div className="space-y-2">
                {STAGE_KEYS.map((k) => {
                  const st = s.standards[k];
                  const clocked = st.unit === 'minutes' || st.unit === 'hours' || st.unit === 'business_days';
                  return (
                    <div key={k} className="grid gap-2 items-center" style={{ gridTemplateColumns: '110px 1fr 130px 70px' }}>
                      <span className="text-sm font-medium">{STAGE_LABELS[k]}</span>
                      <input className="input" value={st.text} maxLength={200} onChange={(e) => setStd(k, { text: e.target.value })} />
                      <select className="input" value={st.unit} onChange={(e) => setStd(k, { unit: e.target.value as StandardUnit, value: e.target.value === 'none' || e.target.value === 'same_day' ? 0 : st.value || 1 })}>
                        {(Object.keys(UNIT_LABEL) as StandardUnit[]).map((u) => <option key={u} value={u}>{UNIT_LABEL[u]}</option>)}
                      </select>
                      <input className="input" type="number" min={1} disabled={!clocked} value={clocked ? st.value : ''}
                        onChange={(e) => setStd(k, { value: num(e.target.value) })} aria-label={`${STAGE_LABELS[k]} amount`} />
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>General</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Timezone" hint="Used for “same day” and business-day call-back deadlines.">
                  <input className="input" value={s.timezone} onChange={(e) => setS({ ...s, timezone: e.target.value })} />
                </Field>
                <Field label="GoHighLevel app address" hint="The domain “Open in GoHighLevel” links to (change for a white-label domain).">
                  <input className="input" value={s.ghlAppBaseUrl} onChange={(e) => setS({ ...s, ghlAppBaseUrl: e.target.value })} />
                </Field>
              </div>
            </section>

            <button onClick={save} disabled={saving} className="btn-primary w-full flex items-center justify-center gap-2">
              {saved ? <><CheckCircle size={14} /> Saved</> : saving ? 'Saving…' : 'Save settings'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
