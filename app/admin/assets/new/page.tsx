import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { acceptedDisclaimers } from '@/lib/lint';
import { FORMATS, type Format } from '@/lib/lp/creative-forms';
import { TPMO_AREAS, type TpmoAreaKey } from '@/lib/site';
import type { AssetRow } from '../types';
import { AssetEditor, type EditorDefaults } from './editor';

const BLANK: EditorDefaults = {
  angle_id: '', hook_id: 'H1', format: 'vid', length: '45', concept_id: '', language: 'en',
  copy: '', captions: '', end_card: '', form_html: '', carrier_approval: 'NONE', carrier_approval_id: '',
};

function disclaimerLabel(key: string): string {
  if (key === 'generic') return 'Without counts (only if no count applies)';
  const [area, fallback] = key.split(':');
  const name = TPMO_AREAS[area as TpmoAreaKey] ?? area;
  return fallback ? `${name} figures, for a page or ad about a place with no count of its own` : `${name} (counted, the default)`;
}

/** New asset, or a new version of an existing one (?from=ASSET_ID&v=N). */
export default async function NewAsset({ searchParams }: { searchParams: Promise<{ from?: string; v?: string }> }) {
  const { supabase } = await requireAdmin();
  const { from, v } = await searchParams;
  let defaults = BLANK;
  if (from && /^[A-Za-z0-9-]{1,80}$/.test(from)) {
    const { data } = await supabase.schema('lp').rpc('agent_assets');
    const rows = ((data ?? []) as AssetRow[]).filter((r) => r.asset_id === from);
    const row = rows.find((r) => String(r.version) === v) ?? rows.find((r) => r.newest);
    if (row) {
      defaults = {
        angle_id: row.angle_id, hook_id: row.hook_id ?? 'H1',
        format: (FORMATS as readonly string[]).includes(row.format ?? '') ? (row.format as Format) : 'vid',
        length: row.length_code ?? '', concept_id: row.concept_id ?? '',
        language: (row.language as EditorDefaults['language']) ?? 'en',
        copy: row.content?.copy ?? '', captions: (row.content?.captions ?? []).join('\n'),
        end_card: row.content?.end_card ?? '', form_html: row.content?.form_html ?? '',
        carrier_approval: row.carrier_approval as EditorDefaults['carrier_approval'],
        carrier_approval_id: row.carrier_approval_id ?? '',
      };
    }
  }
  const disclaimers = acceptedDisclaimers().map((d) => ({ label: disclaimerLabel(d.key), text: d.text }));

  return (
    <div className="space-y-8">
      <p><Link href="/admin/assets" className="text-ember-deep underline underline-offset-4">← Ads and creatives</Link></p>
      <h1 className="font-display text-3xl">{from ? `New version of ${from}` : 'New creative'}</h1>
      <p>
        Every save is a new version; nothing is ever edited in place. A version that fails a check is kept as a draft.
        The same angle, hook, format and length make the same creative.
      </p>
      <AssetEditor formKey={randomUUID()} defaults={defaults} disclaimers={disclaimers} />
    </div>
  );
}
