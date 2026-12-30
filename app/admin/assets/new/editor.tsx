'use client';

import { useActionState, useState } from 'react';
import { CHECKLIST_LABEL, checklistFor } from '@/lib/lint';
import {
  assetErrorText,
  FORMAT_LABEL,
  FORMAT_TYPE,
  FORMATS,
  IMAGE_TAG_LABEL,
  KNOWN_ANGLES,
  LANGUAGE_LABEL,
  type Format,
} from '@/lib/lp/creative-forms';
import { checkAsset, saveAsset, type CheckState } from '../actions';
import { Findings } from '../findings';

export type EditorDefaults = {
  angle_id: string; hook_id: string; format: Format; length: string; concept_id: string; language: 'en' | 'ka' | 'ru';
  copy: string; captions: string; end_card: string; form_html: string;
  carrier_approval: 'NONE' | 'PENDING' | 'APPROVED'; carrier_approval_id: string;
};

const input = 'min-h-12 w-full rounded-lg border border-ink/30 bg-white px-3 text-lg';
const area = 'w-full rounded-lg border border-ink/30 bg-white p-3 text-lg leading-relaxed';
const label = 'block space-y-1 font-semibold';
const choice = 'flex min-h-12 items-start gap-3';
const box = 'mt-1 size-6 shrink-0';

/**
 * One asset version: identity, the text, the checklist. "Check" runs the
 * linter on the server and saves nothing; "Save version" stores a new
 * version with its result (a failed one is kept as a draft).
 */
export function AssetEditor({
  formKey, defaults, disclaimers,
}: {
  formKey: string; defaults: EditorDefaults; disclaimers: { label: string; text: string }[];
}) {
  const [format, setFormat] = useState<Format>(defaults.format);
  const [language, setLanguage] = useState(defaults.language);
  const [carrier, setCarrier] = useState(defaults.carrier_approval);
  const [checked, checkAction, checking] = useActionState<CheckState, FormData>(checkAsset, null);
  const [saved, saveAction, saving] = useActionState<CheckState, FormData>(saveAsset, null);
  const items = checklistFor(FORMAT_TYPE[format], language);
  const visual = format === 'vid' || format === 'img' || format === 'post' || format === 'script';
  const result = saved ?? checked;

  return (
    <form className="space-y-6">
      <input type="hidden" name="key" value={formKey} />

      <fieldset className="space-y-4 rounded-xl border border-ink/20 bg-white p-5">
        <legend className="px-1 text-xl font-semibold">Which creative</legend>
        <label className={label}><span>Angle ID (from the angle registry)</span>
          <input name="angle_id" required defaultValue={defaults.angle_id} list="angles" autoCapitalize="characters" className={input} />
          <datalist id="angles">{KNOWN_ANGLES.map((a) => <option key={a} value={a} />)}</datalist>
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className={label}><span>Hook</span>
            <input name="hook_id" required defaultValue={defaults.hook_id} placeholder="H1" className={input} />
          </label>
          <label className={label}><span>Length</span>
            <input name="length" required defaultValue={defaults.length} placeholder="45" className={input} />
          </label>
        </div>
        <label className={label}><span>Format</span>
          <select name="format" value={format} onChange={(e) => setFormat(e.target.value as Format)} className={input}>
            {FORMATS.map((f) => <option key={f} value={f}>{FORMAT_LABEL[f]}</option>)}
          </select>
        </label>
        <label className={label}><span>Language</span>
          <select name="language" value={language} onChange={(e) => setLanguage(e.target.value as 'en' | 'ka' | 'ru')} className={input}>
            {(['en', 'ka', 'ru'] as const).map((l) => <option key={l} value={l}>{LANGUAGE_LABEL[l]}</option>)}
          </select>
        </label>
        <label className={label}><span>Concept ID (optional)</span>
          <input name="concept_id" defaultValue={defaults.concept_id} className={input} />
        </label>
      </fieldset>

      <fieldset className="space-y-4 rounded-xl border border-ink/20 bg-white p-5">
        <legend className="px-1 text-xl font-semibold">The words</legend>
        <p className="text-base">
          Your own marketing text only. Never a client&apos;s name, story details that identify someone, or health details.
        </p>
        <label className={label}><span>{format === 'vid' || format === 'script' ? 'Script (what you say)' : 'Ad text, page or message'}</span>
          <textarea name="copy" required rows={8} defaultValue={defaults.copy} className={area} />
        </label>
        {visual ? (
          <label className={label}><span>On-screen captions, one per line (7 words or fewer each)</span>
            <textarea name="captions" rows={4} defaultValue={defaults.captions} className={area} />
          </label>
        ) : null}
        <label className={label}><span>{visual ? 'End card' : 'Footer'} (the disclaimer goes here)</span>
          <textarea name="end_card" rows={5} defaultValue={defaults.end_card} className={area} />
        </label>
        <details className="text-base">
          <summary className="min-h-12 cursor-pointer font-semibold">Disclaimer to copy (word for word)</summary>
          <div className="mt-2 space-y-3">
            {disclaimers.map((d) => (
              <div key={d.label}>
                <p className="font-semibold">{d.label}</p>
                <p className="select-all rounded-lg bg-cream p-3">{d.text}</p>
              </div>
            ))}
          </div>
        </details>
        {format === 'page' || format === 'email' ? (
          <label className={label}><span>Form markup on the page, if any (HTML)</span>
            <textarea name="form_html" rows={4} defaultValue={defaults.form_html} className={`${area} font-mono text-base`} />
          </label>
        ) : null}
      </fieldset>

      <fieldset className="space-y-3 rounded-xl border border-ink/20 bg-white p-5">
        <legend className="px-1 text-xl font-semibold">Insurance company approval</legend>
        <p className="text-base">Only if the text names an insurance company. Otherwise leave &quot;Not needed&quot;.</p>
        {(['NONE', 'PENDING', 'APPROVED'] as const).map((v) => (
          <label key={v} className={choice}>
            <input type="radio" name="carrier_approval" value={v} checked={carrier === v} onChange={() => setCarrier(v)} className={box} />
            <span>{v === 'NONE' ? 'Not needed' : v === 'PENDING' ? 'Sent to the carrier, waiting' : 'Approved in writing by the carrier'}</span>
          </label>
        ))}
        {carrier === 'APPROVED' ? (
          <label className={label}><span>Carrier approval ID</span>
            <input name="carrier_approval_id" required defaultValue={defaults.carrier_approval_id} className={input} />
          </label>
        ) : null}
      </fieldset>

      <fieldset className="space-y-2 rounded-xl border border-ink/20 bg-white p-5">
        <legend className="px-1 text-xl font-semibold">Checklist</legend>
        {items.map((k) => (
          <label key={k} className={choice}>
            <input type="checkbox" name={`check_${k}`} className={box} />
            <span>{CHECKLIST_LABEL[k]}</span>
          </label>
        ))}
        {visual && format !== 'script' ? (
          <div className="pt-2">
            <p className="font-semibold">Does the image or video show any of these? (Tick only if yes.)</p>
            {Object.entries(IMAGE_TAG_LABEL).map(([k, v]) => (
              <label key={k} className={choice}>
                <input type="checkbox" name="image_tag" value={k} className={box} />
                <span>{v}</span>
              </label>
            ))}
          </div>
        ) : null}
      </fieldset>

      {result ? (
        <section aria-live="polite" className="rounded-xl border border-ink/20 bg-white p-5">
          {result.ok ? <Findings lint={result.lint} /> : (
            <p role="alert" className="font-semibold text-ember-deep">{assetErrorText(result.code)}</p>
          )}
        </section>
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row">
        <button type="submit" formAction={checkAction} disabled={checking || saving}
          className="min-h-14 flex-1 rounded-xl border border-ink/40 px-6 text-xl font-semibold">
          {checking ? 'Checking…' : 'Check (saves nothing)'}
        </button>
        <button type="submit" formAction={saveAction} disabled={checking || saving}
          className="min-h-14 flex-1 rounded-xl bg-ink px-6 text-xl font-semibold text-cream">
          {saving ? 'Saving…' : 'Save as a new version'}
        </button>
      </div>
    </form>
  );
}
