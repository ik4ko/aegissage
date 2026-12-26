import { EVENT_LABEL, PRODUCT_TYPES, SCOPE_LABEL, SOA_SCOPES, STATUS_LABEL } from '@/lib/lp/agent-forms';
import { fmtEt } from '@/lib/lp/admin-labels';
import { logCall, logEnrollment, logSoa } from './actions';

export type LeadRecords = {
  calls: {
    id: string; line: string; direction: string; started_at: string; duration_seconds: number; connected_human: boolean;
    caller_confirmed_ab: boolean | null; zip_in_scope: boolean | null; call_class: string;
    disclaimer_stated_at_seconds: number | null; soa_id: string | null; corrects_id: string | null;
  }[];
  soas: { id: string; method: string; products_scope: string[]; captured_at: string; storage_location: string }[];
  enrollments: {
    id: string; carrier: string; product_type: string; status: string; application_submitted_at: string | null;
    effective_date: string | null; chargeback_flag: boolean; supersedes_id: string | null;
  }[];
  events: { name: string; at: string }[];
};

const input = 'min-h-12 w-full rounded-lg border border-ink/30 bg-white px-3 text-lg';
const label = 'block space-y-1 font-semibold';
const choice = 'flex min-h-12 items-center gap-3';
const box = 'size-6 shrink-0';
const button = 'min-h-14 w-full rounded-xl bg-ink px-6 text-xl font-semibold text-cream';
const fieldset = 'space-y-3 rounded-lg border border-ink/20 p-4';

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const yn = (v: boolean | null) => (v === true ? 'yes' : v === false ? 'no' : 'not asked');
const METHOD: Record<string, string> = { verbal_recorded: 'on the recorded line', electronic: 'electronic', paper: 'paper' };

function YesNoNotAsked({ name, legend, defaultValue }: { name: string; legend: string; defaultValue: string }) {
  return (
    <fieldset className="space-y-1">
      <legend className="font-semibold">{legend}</legend>
      <div className="flex flex-wrap gap-x-6">
        {(['yes', 'no', 'not_asked'] as const).map((v) => (
          <label key={v} className={choice}>
            <input type="radio" name={name} value={v} defaultChecked={v === defaultValue} className={box} />
            <span>{v === 'yes' ? 'Yes' : v === 'no' ? 'No' : 'Not asked'}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * After the call (spec §1 "agent logs via /admin quick form", PR-07):
 * log the call, record the Scope of Appointment, record the application.
 * No notes box on purpose (C-06). Each form carries its own fresh key.
 */
export function Records({
  leadId, records, keys, nowEt, defaultAb, defaultZip,
}: {
  leadId: string; records: LeadRecords; keys: { call: string; soa: string; enrollment: string };
  nowEt: string; defaultAb: string; defaultZip: string;
}) {
  const { calls, soas, enrollments, events } = records;
  return (
    <section id="records" className="space-y-6">
      <h2 className="font-display text-2xl">After the call</h2>

      <div className="space-y-2">
        <h3 className="text-xl font-semibold">On record</h3>
        {calls.length + soas.length + enrollments.length === 0 ? <p>Nothing logged yet.</p> : (
          <ul className="space-y-2">
            {calls.map((c) => (
              <li key={c.id}>
                {fmtEt(c.started_at)} · {c.line === 'sales' ? 'Recorded line' : 'Public line'} · {c.direction} ·{' '}
                {c.connected_human ? `talked ${mmss(c.duration_seconds)}` : 'no conversation'} · A and B: {yn(c.caller_confirmed_ab)} ·
                ZIP in area: {yn(c.zip_in_scope)}
                {c.line === 'sales' && c.disclaimer_stated_at_seconds !== null ? ` · disclaimer at ${c.disclaimer_stated_at_seconds}s` : ''}
                {c.corrects_id ? ' · (corrected)' : ''}
              </li>
            ))}
            {soas.map((s) => (
              <li key={s.id}>
                {fmtEt(s.captured_at)} · Scope of Appointment {METHOD[s.method] ?? s.method} ·{' '}
                {s.products_scope.join(', ')}
              </li>
            ))}
            {enrollments.map((e) => (
              <li key={e.id}>
                Application · {e.carrier} · {e.product_type} · {STATUS_LABEL[e.status] ?? e.status}
                {e.effective_date ? ` · effective ${e.effective_date}` : ''}
                {e.chargeback_flag ? ' · chargeback' : ''}
              </li>
            ))}
          </ul>
        )}
        {events.length > 0 ? (
          <p className="text-base text-ink-soft">
            Counted: {events.map((e) => EVENT_LABEL[e.name] ?? e.name).join(' → ')}
          </p>
        ) : null}
      </div>

      <details className="rounded-xl border border-ink/20 bg-white p-5" open={calls.length === 0}>
        <summary className="min-h-12 cursor-pointer text-xl font-semibold">Log a call</summary>
        <form action={logCall} className="mt-4 space-y-4">
          <input type="hidden" name="key" value={keys.call} />
          <input type="hidden" name="lead" value={leadId} />
          <fieldset className="space-y-1">
            <legend className="font-semibold">Line</legend>
            <label className={choice}><input type="radio" name="line" value="public" defaultChecked className={box} /><span>Public line (triage only, no plan talk)</span></label>
            <label className={choice}><input type="radio" name="line" value="sales" className={box} /><span>Recorded sales line (Sunfire)</span></label>
          </fieldset>
          <fieldset className="space-y-1">
            <legend className="font-semibold">Who called</legend>
            <div className="flex flex-wrap gap-x-6">
              <label className={choice}><input type="radio" name="direction" value="outbound" defaultChecked className={box} /><span>I called them</span></label>
              <label className={choice}><input type="radio" name="direction" value="inbound" className={box} /><span>They called me</span></label>
            </div>
          </fieldset>
          <label className={label}><span>Started (Eastern time)</span>
            <input type="datetime-local" name="started" required defaultValue={nowEt} className={input} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className={label}><span>Minutes</span><input type="number" name="minutes" min={0} max={360} inputMode="numeric" className={input} /></label>
            <label className={label}><span>Seconds</span><input type="number" name="seconds" min={0} max={59} inputMode="numeric" className={input} /></label>
          </div>
          <fieldset className="space-y-1">
            <legend className="font-semibold">Did you talk with the person?</legend>
            <div className="flex flex-wrap gap-x-6">
              <label className={choice}><input type="radio" name="talked" value="yes" required className={box} /><span>Yes</span></label>
              <label className={choice}><input type="radio" name="talked" value="no" className={box} /><span>No (no answer, busy, voicemail)</span></label>
            </div>
          </fieldset>
          <YesNoNotAsked name="ab" legend="They confirmed they have Parts A and B" defaultValue={defaultAb} />
          <YesNoNotAsked name="zip" legend="ZIP is in New Jersey, New York or Pennsylvania" defaultValue={defaultZip} />

          <fieldset className={fieldset}>
            <legend className="px-1 font-semibold">Recorded sales line only</legend>
            <label className={label}><span>Kind of call</span>
              <select name="call_class" defaultValue="" className={input}>
                <option value="">—</option>
                <option value="marketing_sales">Plan conversation</option>
                <option value="enrollment">Enrollment</option>
              </select>
            </label>
            <label className={label}><span>Scope of Appointment</span>
              <select name="soa" defaultValue="" className={input}>
                <option value="">— record the SOA first —</option>
                {soas.map((s) => (
                  <option key={s.id} value={s.id}>{fmtEt(s.captured_at)} · {s.products_scope.join(', ')}</option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className={label}><span>Disclaimer read at (seconds in)</span><input type="number" name="disclaimer_at" min={0} max={60} inputMode="numeric" className={input} /></label>
              <label className={label}><span>Plan benefits first discussed at (seconds in)</span><input type="number" name="benefits_at" min={0} inputMode="numeric" className={input} /></label>
            </div>
            <label className={label}><span>Sunfire recording reference (optional)</span>
              <input type="text" name="recording_ref" maxLength={64} pattern="[A-Za-z0-9._:/\-]{1,64}" autoComplete="off" className={input} />
            </label>
          </fieldset>

          {calls.length > 0 ? (
            <label className={label}><span>This corrects an earlier call (optional)</span>
              <select name="corrects" defaultValue="" className={input}>
                <option value="">— new call —</option>
                {calls.map((c) => (
                  <option key={c.id} value={c.id}>{fmtEt(c.started_at)} · {c.line === 'sales' ? 'recorded' : 'public'} · {mmss(c.duration_seconds)}</option>
                ))}
              </select>
            </label>
          ) : null}
          <button className={button}>Save call</button>
        </form>
      </details>

      <details className="rounded-xl border border-ink/20 bg-white p-5">
        <summary className="min-h-12 cursor-pointer text-xl font-semibold">Record the Scope of Appointment</summary>
        <form action={logSoa} className="mt-4 space-y-4">
          <input type="hidden" name="key" value={keys.soa} />
          <input type="hidden" name="lead" value={leadId} />
          <p className="text-base">Same day is fine (no 48-hour wait). It must be agreed before any plan is discussed.</p>
          <label className={label}><span>How they agreed</span>
            <select name="method" required defaultValue="verbal_recorded" className={input}>
              <option value="verbal_recorded">On the recorded line</option>
              <option value="electronic">Electronic</option>
              <option value="paper">Paper (in person)</option>
            </select>
          </label>
          <fieldset className="space-y-1">
            <legend className="font-semibold">Types of plan they agreed to discuss</legend>
            {SOA_SCOPES.map((s) => (
              <label key={s} className={choice}><input type="checkbox" name="scope" value={s} className={box} /><span>{SCOPE_LABEL[s]}</span></label>
            ))}
          </fieldset>
          <label className={label}><span>Agreed at (Eastern time)</span>
            <input type="datetime-local" name="captured" required defaultValue={nowEt} className={input} />
          </label>
          <label className={label}><span>Where it is kept</span>
            <select name="storage" required defaultValue="sunfire" className={input}>
              <option value="sunfire">Sunfire</option>
              <option value="fmo_portal">FMO portal</option>
              <option value="paper_file">Paper file</option>
            </select>
          </label>
          <label className={label}><span>Reference (optional)</span>
            <input type="text" name="ref" maxLength={64} pattern="[A-Za-z0-9._:/\-]{1,64}" autoComplete="off" className={input} />
          </label>
          <button className={button}>Save Scope of Appointment</button>
        </form>
      </details>

      <details className="rounded-xl border border-ink/20 bg-white p-5">
        <summary className="min-h-12 cursor-pointer text-xl font-semibold">Record an application</summary>
        <form action={logEnrollment} className="mt-4 space-y-4">
          <input type="hidden" name="key" value={keys.enrollment} />
          <input type="hidden" name="lead" value={leadId} />
          <label className={label}><span>Insurance company</span>
            <input type="text" name="carrier" required maxLength={60} autoComplete="off" className={input} />
          </label>
          <label className={label}><span>Type of plan</span>
            <select name="product_type" required defaultValue="" className={input}>
              <option value="" disabled>—</option>
              {PRODUCT_TYPES.map((p) => (<option key={p} value={p}>{SCOPE_LABEL[p]}</option>))}
            </select>
          </label>
          <label className={label}><span>Status</span>
            <select name="status" required defaultValue="submitted" className={input}>
              {Object.entries(STATUS_LABEL).map(([v, t]) => (<option key={v} value={v}>{t}</option>))}
            </select>
          </label>
          <label className={label}><span>Submitted at (Eastern time)</span>
            <input type="datetime-local" name="submitted" defaultValue={nowEt} className={input} />
          </label>
          <label className={label}><span>Effective date (when the carrier confirms)</span>
            <input type="date" name="effective_date" className={input} />
          </label>
          <label className={label}><span>Sunfire application reference (optional)</span>
            <input type="text" name="app_ref" maxLength={64} pattern="[A-Za-z0-9._:/\-]{1,64}" autoComplete="off" className={input} />
          </label>
          <label className={choice}><input type="checkbox" name="chargeback" className={box} /><span>Chargeback</span></label>
          {enrollments.length > 0 ? (
            <label className={label}><span>This updates an earlier application (optional)</span>
              <select name="supersedes" defaultValue="" className={input}>
                <option value="">— new application —</option>
                {enrollments.map((e) => (
                  <option key={e.id} value={e.id}>{e.carrier} · {e.product_type} · {STATUS_LABEL[e.status] ?? e.status}</option>
                ))}
              </select>
            </label>
          ) : null}
          <button className={button}>Save application</button>
        </form>
      </details>
    </section>
  );
}
