-- =====================================================================
-- Lead pipeline PR-05: TPMO disclaimer + counts in lp.app_config
-- Depends on 20261221000000_lead_pipeline_v1.sql (PR-01).
-- Apply on a Supabase BRANCH first. Production apply = G6 (Erekle merges).
--
-- Direction of truth (CLAUDE.md wins over spec §8 wording):
--   Counts are entered ONLY in tpmoCountsByArea in lib/site.ts. Pages render
--   the disclaimer from it on the server, so a database outage can never
--   blank a disclaimer. lp.app_config.tpmo_counts / tpmo_disclaimer_text is a
--   MIRROR for database-side senders (auto-ack email, daily report, linter).
--   lib/lp/tpmo-config.ts builds the mirror; lp.sync_tpmo_config() writes it
--   (daily cron, /api/internal/sync-leads). Nobody edits it by hand.
--
-- What this does
--  1. lp.sync_tpmo_config(counts, text, source): service role only. Refuses
--     anything that is not a dated recount (no zero, no placeholder, no future
--     date, no area outside NJ/NY/PA, no SHIP wording, no missing CMS
--     sentence). Writes only when something changed, with one audit_log row.
--  2. lp.tpmo_disclaimer_en(area, name_scope): the plain-text disclaimer for
--     an area, with the same fallback rule as the site: an area without a
--     count states the Bergen figures "in Bergen County, NJ"; no count at all
--     gives the count-free wording.
--  3. Re-seeds both config rows from lib/site.ts as of this commit. This also
--     fixes the PR-01 seed, which had Hudson's count date as 2026-11-28
--     (lib/site.ts: 2026-11-17).
-- =====================================================================

create or replace function lp.tpmo_validate(p_counts jsonb, p_text jsonb)
returns void language plpgsql stable set search_path = lp, public as $$
declare
  k text; v jsonb; d date; cms constant text :=
    'Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.';
begin
  if p_counts is null or jsonb_typeof(p_counts) <> 'object' or p_counts = '{}'::jsonb then
    raise exception 'tpmo_counts must be a non-empty object keyed by area' using errcode = '22023';
  end if;
  for k, v in select * from jsonb_each(p_counts) loop
    if k !~ '^[a-z]+(-[a-z]+)*-(nj|ny|pa)$' then
      raise exception 'tpmo area % is not an NJ/NY/PA area key', k using errcode = '22023';
    end if;
    continue when jsonb_typeof(v) = 'null';   -- no recount: stays null, never a placeholder
    if jsonb_typeof(v) <> 'object'
       or (select array_agg(x order by x) from jsonb_object_keys(v) x)
          <> array['count_date','orgs','products','recheck','source'] then
      raise exception 'tpmo area %: needs exactly orgs, products, count_date, source, recheck', k using errcode = '22023';
    end if;
    if jsonb_typeof(v->'orgs') <> 'number' or jsonb_typeof(v->'products') <> 'number'
       or (v->>'orgs') !~ '^[1-9][0-9]*$' or (v->>'products') !~ '^[1-9][0-9]*$'
       or (v->>'products')::int < (v->>'orgs')::int then
      raise exception 'tpmo area %: orgs and products must be whole numbers above zero (products >= orgs)', k using errcode = '22023';
    end if;
    if (v->>'count_date') !~ '^\d{4}-\d{2}(-\d{2})?$' then
      raise exception 'tpmo area %: count_date must be YYYY-MM or YYYY-MM-DD', k using errcode = '22023';
    end if;
    d := (case when length(v->>'count_date') = 7 then (v->>'count_date') || '-01' else v->>'count_date' end)::date;
    if d > (now() at time zone 'America/New_York')::date then
      raise exception 'tpmo area %: count_date is in the future', k using errcode = '22023';
    end if;
    if (v->>'recheck') <> to_char(make_date(extract(year from d)::int + (extract(month from d) >= 10)::int, 10, 1), 'YYYY-MM-DD') then
      raise exception 'tpmo area %: recheck must be the October 1 after count_date', k using errcode = '22023';
    end if;
    if coalesce(btrim(v->>'source'), '') = ''
       or (v->>'source') ~* '\m(placeholder|estimate[sd]?|approx(imate|imately)?|tbd|todo|last year)\M' then
      raise exception 'tpmo area %: source must say where the dated recount came from', k using errcode = '22023';
    end if;
  end loop;

  if p_text is null or jsonb_typeof(p_text) <> 'object' then
    raise exception 'tpmo_disclaimer_text must be an object' using errcode = '22023';
  end if;
  if coalesce(p_text->>'version', '') = ''
     or position('{orgs}' in coalesce(p_text->>'en_counted', '')) = 0
     or position('{products}' in p_text->>'en_counted') = 0
     or position('{scope}' in p_text->>'en_counted') = 0
     or position(cms in p_text->>'en_counted') = 0
     or position(cms in coalesce(p_text->>'en_generic', '')) = 0
     or coalesce(p_text->>'en_prefix', '') !~ 'not connected with or endorsed by the United States government or the federal Medicare program\.$'
     or coalesce(p_text->>'en_suffix', '') = ''
     or coalesce(p_text->>'scope_default_en', '') <> 'your area'
     or coalesce(p_text->>'fallback_scope_en', '') = '' then
    raise exception 'tpmo_disclaimer_text is missing a required part of the CMS wording' using errcode = '22023';
  end if;
  if concat_ws(' ', p_text->>'en_prefix', p_text->>'en_counted', p_text->>'en_generic', p_text->>'en_suffix') ~ '\mSHIP\M'
     or concat_ws(' ', p_text->>'en_prefix', p_text->>'en_counted', p_text->>'en_generic', p_text->>'en_suffix') ~* 'state health insurance' then
    raise exception 'tpmo_disclaimer_text mentions SHIP; the CY2027 rule removed it' using errcode = '22023';
  end if;
  if not (p_counts ? (p_text->>'fallback_area')) then
    raise exception 'fallback_area % is not a key of tpmo_counts', p_text->>'fallback_area' using errcode = '22023';
  end if;
end $$;

create or replace function lp.sync_tpmo_config(p_counts jsonb, p_text jsonb, p_source text)
returns jsonb language plpgsql security definer set search_path = lp, public, extensions as $$
declare
  old_counts jsonb; old_text jsonb;
begin
  perform lp.tpmo_validate(p_counts, p_text);
  if coalesce(btrim(p_source), '') = '' then
    raise exception 'source (commit or migration) is required' using errcode = '22023';
  end if;

  select value into old_counts from app_config where key = 'tpmo_counts' for update;
  select value into old_text from app_config where key = 'tpmo_disclaimer_text' for update;
  if old_counts is not distinct from p_counts and old_text is not distinct from p_text then
    return jsonb_build_object('changed', false, 'version', p_text->>'version');
  end if;

  insert into app_config(key, value, updated_at, updated_by) values
    ('tpmo_counts', p_counts, now(), 'sync:' || left(p_source, 60)),
    ('tpmo_disclaimer_text', p_text, now(), 'sync:' || left(p_source, 60))
  on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by;

  insert into audit_log(actor, action, entity, entity_id, detail)
  values ('job:tpmo_sync', 'tpmo_config_sync', 'app_config', 'tpmo_counts',
          jsonb_build_object('source', left(p_source, 60), 'version', p_text->>'version',
                             'text_changed', old_text is distinct from p_text,
                             'before', old_counts, 'after', p_counts));
  return jsonb_build_object('changed', true, 'version', p_text->>'version');
end $$;

create or replace function lp.tpmo_disclaimer_en(p_area text, p_name_scope boolean default false)
returns text language plpgsql stable security definer set search_path = lp, public as $$
declare
  c jsonb; t jsonb; a jsonb; fb text; scope text;
begin
  select value into c from app_config where key = 'tpmo_counts';
  select value into t from app_config where key = 'tpmo_disclaimer_text';
  if c is null or t is null then
    raise exception 'tpmo config missing; run lp.sync_tpmo_config' using errcode = 'P0002';
  end if;
  fb := t->>'fallback_area';
  if p_area is not null and not (c ? p_area) then
    raise exception 'unknown tpmo area %', p_area using errcode = '22023';
  end if;

  a := c->coalesce(p_area, fb);
  scope := t->>'scope_default_en';
  if jsonb_typeof(a) is distinct from 'object' then
    -- No count for this area: state the fallback figures, naming their area.
    a := c->fb;
    scope := t->>'fallback_scope_en';
  elsif p_name_scope and coalesce(p_area, fb) = fb then
    -- Answer pages and other read-anywhere text name Bergen County (CLAUDE.md).
    scope := t->>'fallback_scope_en';
  end if;

  if jsonb_typeof(a) is distinct from 'object' then
    return concat_ws(' ', t->>'en_prefix', t->>'en_generic', t->>'en_suffix');
  end if;
  return concat_ws(' ', t->>'en_prefix',
    replace(replace(replace(t->>'en_counted', '{orgs}', a->>'orgs'), '{products}', a->>'products'), '{scope}', scope),
    t->>'en_suffix');
end $$;

revoke all on function lp.tpmo_validate(jsonb, jsonb) from public, anon, authenticated;
revoke all on function lp.sync_tpmo_config(jsonb, jsonb, text) from public, anon, authenticated;
revoke all on function lp.tpmo_disclaimer_en(text, boolean) from public, anon, authenticated;
grant usage on schema lp to service_role;
grant execute on function lp.sync_tpmo_config(jsonb, jsonb, text) to service_role;
grant execute on function lp.tpmo_disclaimer_en(text, boolean) to service_role;

comment on function lp.sync_tpmo_config(jsonb, jsonb, text) is
  'Mirror of lib/site.ts tpmoCountsByArea. Called by the daily cron with lib/lp/tpmo-config.ts output. Never edit tpmo_counts by hand.';

-- ── Seed from lib/site.ts as of this commit (scripts/test-lp-tpmo.mjs checks the text) ──
select lp.sync_tpmo_config(
$tpmo_counts${
  "bergen-nj": {
    "orgs": 5,
    "products": 37,
    "count_date": "2026-11-26",
    "source": "Connect4Insurance, plan year 2027, ZIP 07020 (Bergen County NJ): 25 MA-PD + 6 MA-only + 5 SNP + 1 PDP; 34 Medicare Supplements excluded",
    "recheck": "2027-10-01"
  },
  "hudson-nj": {
    "orgs": 6,
    "products": 39,
    "count_date": "2026-11-17",
    "source": "Sunfire, Appointed Only, plan year 2027, ZIP 07302 (Hudson County NJ): 24 MAPD + 6 MA-only + 8 SNP + 1 PDP",
    "recheck": "2027-10-01"
  },
  "kings-ny": null,
  "queens-ny": null,
  "new-york-ny": null,
  "bronx-ny": null,
  "richmond-ny": null,
  "philadelphia-pa": null
}$tpmo_counts$::jsonb,
$tpmo_text${
  "version": "cy2027-v1",
  "verified_source": "https://www.ecfr.gov/current/title-42/chapter-IV/subchapter-B/part-422/subpart-V/section-422.2267 (e)(41), amended 91 FR 17583 Apr 6 2026, checked 2026-12-20",
  "source_of_truth": "lib/site.ts tpmoCountsByArea (synced by lp.sync_tpmo_config; never edit app_config by hand)",
  "en_prefix": "Aegis Sage is not connected with or endorsed by the United States government or the federal Medicare program.",
  "en_counted": "We do not offer every plan available in your area. Currently we represent {orgs} organizations which offer {products} products in {scope}. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.",
  "en_generic": "We do not offer every plan available in your area. Any information we provide is limited to those plans we do offer in your area. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.",
  "en_suffix": "TTY users can call 1-877-486-2048.",
  "scope_default_en": "your area",
  "fallback_area": "bergen-nj",
  "fallback_scope_en": "Bergen County, NJ",
  "ka": null,
  "ru": null,
  "note": "ka/ru must be human-translated and approved (G1) before use; English always shown alongside."
}$tpmo_text$::jsonb,
'migration 20261224000000');
