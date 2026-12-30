import type { LintResult } from '@/lib/lint';

/** One row of lp.agent_assets(). */
export type AssetRow = {
  asset_id: string;
  version: number;
  angle_id: string;
  hook_id: string | null;
  format: string | null;
  length_code: string | null;
  concept_id: string | null;
  language: string;
  asset_type: string;
  content: { copy: string; captions?: string[]; end_card?: string; form_html?: string } | null;
  content_sha256: string;
  lint: LintResult & { image_tags?: string[] };
  carrier_approval: string;
  carrier_approval_id: string | null;
  approved_by: string | null;
  approved_at: string | null;
  status: string;
  platforms: string[];
  live_from: string | null;
  live_until: string | null;
  spend: number;
  impressions: number;
  lead_submitted: number;
  lead_qualified: number;
  qualified_call: number;
  enrollment: number;
  created_at: string;
  created_by: string | null;
  newest: boolean;
};
