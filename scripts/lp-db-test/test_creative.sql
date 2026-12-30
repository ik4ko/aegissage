-- Lead pipeline PR-11 assertions: creative registry + linter gate.
-- Runs after the earlier test files (fixtures: lp.admins row for the agent).
\set QUIET on
set client_min_messages = notice;

-- A passing payload (generic disclaimer on the end card), with overrides.
create function t.asset(k text, over jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object(
    'key', k, 'angle_id', 'A-LOCAL', 'hook_id', 'H1', 'format', 'vid', 'length', '45', 'language', 'en',
    'content', jsonb_build_object(
      'copy', 'Drowning in Medicare mail and calls? I am one local broker in Edgewater. You call, I answer. (551) 202-9079.',
      'captions', jsonb_build_array('One local broker', 'You call, I answer'),
      'end_card', 'We do not offer every plan available in your area. Any information we provide is limited to those plans we do offer in your area. Please contact Medicare.gov or 1-800-MEDICARE to get information on all of your options.'),
    'carrier_approval', 'NONE',
    'lint', jsonb_build_object('pass', true, 'version', 'creative-lint-test', 'asset_type', 'video', 'language', 'en',
                               'findings', '[]'::jsonb, 'needs_carrier_approval', false, 'ma_switch', false)) || over;
$$;
grant execute on function t.asset(text, jsonb) to authenticated;
create function t.lint(over jsonb) returns jsonb language sql as $$
  select jsonb_build_object('pass', true, 'version', 'creative-lint-test', 'asset_type', 'video', 'language', 'en',
                            'findings', '[]'::jsonb, 'needs_carrier_approval', false, 'ma_switch', false) || over;
$$;
grant execute on function t.lint(jsonb) to authenticated;

-- ── privileges ───────────────────────────────────────────────────────────
set role authenticated;
set request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","aal":"aal2"}';
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a0'))$$, '%not an admin%',
  'non-agent cannot save an asset');
select t.fails($$select lp.agent_assets()$$, '%not an admin%', 'non-agent cannot list assets');
select t.fails($$select lp.agent_approve_asset('x', 1, 'x')$$, '%not an admin%', 'non-agent cannot approve');
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal1"}';
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a0'))$$, '%not an admin%',
  'agent without the TOTP step: refused');
select t.fails($$select lp.agent_set_asset_status('x', 1, 'live')$$, '%not an admin%', 'no TOTP: cannot set live');
select t.fails($$update lp.creative_assets set status = 'live'$$, '%permission denied%',
  'agent session cannot update the table directly');
reset request.jwt.claims;
reset role;
set role service_role;
select t.fails($$select lp.agent_approve_asset('x', 1, 'x')$$, '%permission denied%', 'service role cannot fake an approval');
reset role;

-- From here on: the agent, TOTP-verified.
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';

create temp table s1 as select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a1')) as r;
create temp table s1b as select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a1')) as r;
create temp table s2 as select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a2',
  jsonb_build_object('lint', t.lint('{"pass":false,"findings":[{"rule":"L-02","severity":"fail","message":"x"}]}')))) as r;

-- refusals with plain codes
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3', '{"notes":"x"}'))$$,
  '%extra_field%', 'an extra field is refused');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3',
  jsonb_build_object('content', jsonb_build_object('copy', 'x', 'client_name', 'y'))))$$,
  '%extra_field%', 'an extra content field is refused');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3', '{"angle_id":"local; drop"}'))$$,
  '%bad_angle%', 'angle id pattern');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3', '{"format":"tv"}'))$$,
  '%bad_format%', 'format list');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3') - 'lint')$$,
  '%bad_lint%', 'no lint result = nothing saved');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3', '{"carrier_approval":"APPROVED"}'))$$,
  '%bad_carrier_approval%', 'APPROVED carrier review needs an ID');
-- forged passes: the database re-checks the hard rules
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3',
  jsonb_build_object('lint', t.lint('{"findings":[{"rule":"L-05","severity":"fail","message":"x"}]}'))))$$,
  '%lint_mismatch%', 'pass with a FAIL finding refused');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3',
  jsonb_build_object('content', jsonb_build_object('copy', 'One local broker. (551) 202-9079.'))))$$,
  '%lint_mismatch%TPMO%', 'L-09: pass without the CMS disclaimer refused');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3',
  jsonb_build_object('content', (t.asset('x')->'content') || '{"copy":"Call SHIP for help."}')))$$,
  '%lint_mismatch%SHIP%', 'L-13: SHIP mention refused');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3',
  jsonb_build_object('content', (t.asset('x')->'content') || '{"copy":"Humana plans explained."}')))$$,
  '%lint_mismatch%insurance company%', 'L-05: carrier name without approval refused');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3',
  jsonb_build_object('content', (t.asset('x')->'content') || '{"form_html":"<form><textarea name=q></textarea></form>"}', 'format', 'page',
                     'lint', t.lint('{"asset_type":"page"}'))))$$,
  '%lint_mismatch%free-text%', 'L-12: textarea refused');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3',
  jsonb_build_object('language', 'ka', 'lint', t.lint('{"language":"ka"}'))))$$,
  '%lint_mismatch%PR-19%', 'KA/RU cannot pass before PR-19');
select t.fails($$select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a3',
  jsonb_build_object('lint', t.lint('{"asset_type":"image"}'))))$$,
  '%lint_mismatch%', 'lint result for another asset type refused');
reset request.jwt.claims;
reset role;

select t.ok((select r->>'asset_id' = 'A-LOCAL-H1-vid-45' and (r->>'version')::int = 1 and r->>'status' = 'linted'
             and not (r->>'replayed')::boolean from s1), 'save: asset_id {angle}-{hook}-{format}-{length}, v1, linted');
select t.ok((select (r->>'replayed')::boolean and (r->>'version')::int = 1 from s1b), 'same form key → nothing new');
select t.ok((select (r->>'version')::int = 2 and r->>'status' = 'draft' from s2), 'lint fail → v2 saved as draft');
select t.ok((select content_sha256 = encode(extensions.digest(content::text, 'sha256'), 'hex')
                    and storage_uri = 'lp:creative_assets/A-LOCAL-H1-vid-45/v1' and created_by = 'Erekle Niniashvili'
                    and retention_until = (current_date + interval '6 years')::date
             from lp.creative_assets where asset_id = 'A-LOCAL-H1-vid-45' and version = 1),
  'sha256 of the stored text, immutable path, who saved it, 6-year retention');
select t.ok((select count(*) = 2 from lp.audit_log where action = 'asset_saved'), 'each save is in the audit log');

-- immutability + status machine (any writer, even the table owner)
select t.fails($$update lp.creative_assets set content = '{"copy":"x"}' where asset_id = 'A-LOCAL-H1-vid-45' and version = 1$$,
  '%asset_immutable%', 'text of a version never changes (even before approval)');
select t.fails($$update lp.creative_assets set compliance_lint_result = '{"pass":true}' where asset_id = 'A-LOCAL-H1-vid-45' and version = 2$$,
  '%asset_immutable%', 'lint result never changes');
select t.fails($$update lp.creative_assets set status = 'live' where asset_id = 'A-LOCAL-H1-vid-45' and version = 1$$,
  '%bad_transition%', 'linted → live without approval refused');
select t.fails($$update lp.creative_assets set approved_at = now(), approved_by = 'x', status = 'approved'
                 where asset_id = 'A-LOCAL-H1-vid-45' and version = 2$$,
  '%bad_transition%', 'draft (lint failed) cannot be approved');
select t.fails($$delete from lp.creative_assets$$, '%', 'assets are never deleted');
select t.fails($$insert into lp.creative_assets(asset_id, version, angle_id, language, asset_type, storage_uri, content_sha256,
                 compliance_lint_result, status, approved_at, approved_by)
                 values ('X-H1-vid-1', 1, 'X', 'en', 'video', 'x', 'x', '{"pass":true}', 'approved', now(), 'x')$$,
  '%asset_not_approved_on_insert%', 'a row cannot be inserted already approved');

set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_approve_asset('A-LOCAL-H1-vid-45', 1, 'deadbeef')$$, '%changed%', 'hash must match what was shown');
reset request.jwt.claims;
reset role;
create temp table h1 as select content_sha256 as h from lp.creative_assets where asset_id = 'A-LOCAL-H1-vid-45' and version = 1;
grant select on h1 to authenticated;
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.fails($$select lp.agent_approve_asset('A-LOCAL-H1-vid-45', 1, (select h from h1))$$, '%not_newest%',
  'an older version cannot be approved while a newer one exists');
-- v3 passes again → approve v3
create temp table s3 as select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a4')) as r;
reset request.jwt.claims;
reset role;
create temp table h3 as select content_sha256 as h from lp.creative_assets where asset_id = 'A-LOCAL-H1-vid-45' and version = 3;
grant select on h3 to authenticated;
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
create temp table ap as select lp.agent_approve_asset('A-LOCAL-H1-vid-45', 3, (select h from h3)) as r;
select t.fails($$select lp.agent_approve_asset('A-LOCAL-H1-vid-45', 3, (select h from h3))$$, '%already_approved%',
  'approve twice refused');
select t.fails($$select lp.agent_set_asset_status('A-LOCAL-H1-vid-45', 3, 'live', array['myspace'])$$, '%bad_platform%',
  'platform list');
create temp table lv as select lp.agent_set_asset_status('A-LOCAL-H1-vid-45', 3, 'live', array['meta']) as r;
create temp table ps as select lp.agent_set_asset_status('A-LOCAL-H1-vid-45', 3, 'paused') as r;
create temp table lv2 as select lp.agent_set_asset_status('A-LOCAL-H1-vid-45', 3, 'live') as r;
create temp table kd as select lp.agent_set_asset_status('A-LOCAL-H1-vid-45', 3, 'killed') as r;
select t.fails($$select lp.agent_set_asset_status('A-LOCAL-H1-vid-45', 3, 'live')$$, '%bad_transition%',
  'killed cannot go live again (new version instead)');
create temp table rt as select lp.agent_set_asset_status('A-LOCAL-H1-vid-45', 2, 'retired') as r;

-- G4: a carrier name needs carrier approval before G1
create temp table c1 as select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a5',
  jsonb_build_object('hook_id', 'H2', 'carrier_approval', 'PENDING',
    'content', (t.asset('x')->'content') || '{"copy":"Humana plan-ending letter explained. (551) 202-9079."}',
    'lint', t.lint('{"pass":false,"needs_carrier_approval":true,"findings":[{"rule":"L-05","severity":"fail","message":"x"}]}')))) as r;
create temp table c2 as select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a6',
  jsonb_build_object('hook_id', 'H2', 'carrier_approval', 'APPROVED', 'carrier_approval_id', 'HUM-2027-0042',
    'content', (t.asset('x')->'content') || '{"copy":"Humana plan-ending letter explained. (551) 202-9079."}',
    'lint', t.lint('{"needs_carrier_approval":true}')))) as r;

-- MA switch window
create temp table m1 as select lp.agent_save_asset(t.asset('00000000-0000-4000-8000-0000000000a7',
  jsonb_build_object('hook_id', 'H3', 'lint', t.lint('{"ma_switch":true}')))) as r;
reset request.jwt.claims;
reset role;

select t.ok((select r->>'status' = 'approved' from ap), 'G1: linted newest version approved');
select t.ok((select approved_by = 'Erekle Niniashvili' and approved_at is not null from lp.creative_assets
             where asset_id = 'A-LOCAL-H1-vid-45' and version = 3), 'approval stores who and when');
select t.fails($$update lp.creative_assets set approved_at = now() where asset_id = 'A-LOCAL-H1-vid-45' and version = 3$$,
  '%asset_immutable%', 'approval is set once');
select t.ok((select status = 'killed' and platforms = array['meta'] and lower(live_dates) = current_date
                    and upper(live_dates) = current_date + 1
             from lp.creative_assets where asset_id = 'A-LOCAL-H1-vid-45' and version = 3),
  'live → paused → live → killed: platforms kept, live dates opened then closed');
select t.ok((select status = 'retired' from lp.creative_assets where asset_id = 'A-LOCAL-H1-vid-45' and version = 2),
  'a failed draft can be retired');
select t.ok((select count(*) = 6 from lp.audit_log where action in ('asset_approved', 'asset_status')),
  'approval and every status change are in the audit log');
select t.ok((select status = 'draft' and carrier_approval = 'PENDING' from lp.creative_assets
             where asset_id = 'A-LOCAL-H2-vid-45' and version = 1), 'carrier named, approval pending → draft');
select t.ok((select status = 'linted' and carrier_approval_id = 'HUM-2027-0042' from lp.creative_assets
             where asset_id = 'A-LOCAL-H2-vid-45' and version = 2), 'carrier approved with ID → can pass the linter');
-- Approving a carrier asset whose row lost its carrier approval is impossible
-- by construction (immutable); the trigger still checks G4 on approval:
select t.fails($$insert into lp.creative_assets(asset_id, version, angle_id, language, asset_type, storage_uri, content_sha256,
                 compliance_lint_result, status, content)
                 values ('X-H1-vid-2', 1, 'X', 'en', 'video', 'x', 'x', t.lint('{"needs_carrier_approval":true}'), 'linted',
                         (t.asset('x')->'content') || '{"copy":"Aetna."}')$$,
  '%lint_mismatch%insurance company%', 'carrier named + no carrier approval: refused even with needs_carrier_approval');

select t.ok(lp.in_ma_oep('2027-02-01 12:00-05') and lp.in_ma_oep('2027-01-01 00:30-05') and not lp.in_ma_oep('2026-12-31 23:30-05')
            and not lp.in_ma_oep('2027-04-01 00:30-04'), 'Jan 1 – Mar 31 Eastern = MA Open Enrollment window');
create temp table h5 as select content_sha256 as h from lp.creative_assets where asset_id = 'A-LOCAL-H3-vid-45';
grant select on h5 to authenticated;
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select lp.agent_approve_asset('A-LOCAL-H3-vid-45', 1, (select h from h5));
reset request.jwt.claims;
reset role;
create temp table oep as select lp.in_ma_oep(now()) as v;
grant select on oep to authenticated;
set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
do $$ begin
  if (select v from oep) then
    perform t.fails($q$select lp.agent_set_asset_status('A-LOCAL-H3-vid-45', 1, 'live')$q$, '%ma_oep_no_switch%',
      'switch-plans asset cannot go live Jan 1 – Mar 31');
  else
    perform lp.agent_set_asset_status('A-LOCAL-H3-vid-45', 1, 'live');
    perform t.ok(true, 'switch-plans asset may go live outside Jan 1 – Mar 31 (today)');
  end if;
end $$;
reset request.jwt.claims;
reset role;

set role authenticated;
set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
create temp table al as select lp.agent_assets() as r;
reset request.jwt.claims;
reset role;
select t.ok((select jsonb_array_length(r) = 6
                    and (select count(*) = 2 from jsonb_array_elements(r) e where (e->>'newest')::boolean and e->>'asset_id' like 'A-LOCAL-H_-vid-45'
                           and e->>'asset_id' in ('A-LOCAL-H1-vid-45','A-LOCAL-H2-vid-45'))
             from al), 'agent_assets lists every version and marks the newest');

select t.ok(true, 'ALL LP CREATIVE TESTS PASSED');
