# Lead machine (Dec 2026)

- `systems-spec.md` — Prompt 2 build spec (architecture, data model, event contract, speed-to-lead, build order PR-01..PR-20, runbooks).
- Growth spec (Prompt 1) lives in the Claude doc "Aegis Sage Medicare lead machine spec".
- Migration: `supabase/migrations/20261221000000_lead_pipeline_v1.sql` creates the new `lp` schema. Additive only; does not touch `public.*`.

Decisions recorded Dec 20 2026:
- Geography: NJ, NY, PA only. NJ + NY ≥ 80% of effort. $100 test = NJ + NY, Meta only (Google Search waits on health-insurance certification).
- Retention: enrollment, SOA, sales/enrollment recordings 10 yrs; leads, consent (non-enrolled), contact logs, marketing assets 6 yrs.
- Agent Factory CRM sync = Erekle's own system; keep running (K-08 resolved).
- No OEP-switch targeting of MA members Jan 1–Mar 31 (42 CFR 422.2263). Test angles: plan ending (through Feb 28), turning 65, Medicare + Medicaid / Extra Help.
