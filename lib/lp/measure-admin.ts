import type { OfflineRow } from './offline-csv';

/** What lp.agent_measurement() returns (counts and click ids only, no PII). */
export type AgentMeasurement = {
  outbox: { destination: string; status: string; n: number }[];
  offline_pending: OfflineRow[];
  dead: { destination: string; n: number; last_error: string | null }[];
  last_report: { key: string; outcome: string | null; at: string } | null;
  rules_last_run: string | null;
  experiment: { id: string; status: string; acceptance_test_passed: boolean } | null;
};

export const DESTINATION_LABEL: Record<string, string> = {
  ga4: 'Google Analytics',
  google_offline: 'Google Ads (CSV upload)',
  meta_capi: 'Meta',
  report: 'Report',
};

export const STATUS_LABEL: Record<string, string> = {
  pending: 'waiting',
  in_flight: 'sending',
  delivered: 'sent',
  failed: 'will retry',
  dead: 'failed, not retried',
  skipped_policy: 'not sent on purpose (test or switched off)',
};
