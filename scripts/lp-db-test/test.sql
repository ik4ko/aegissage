-- Lead pipeline PR-03 assertions. Run by scripts/lp-db-test/run.sh after all
-- migrations. Any failed check raises and stops psql (ON_ERROR_STOP).
\set QUIET on
set client_min_messages = notice;

create schema t;
create function t.ok(cond boolean, label text) returns void language plpgsql as $$
begin
  if cond is not true then raise exception 'FAIL - %', label; end if;
  raise notice 'ok - %', label;
end $$;
-- Runs sql as the CURRENT role and passes only if it raises an error whose
-- message matches pattern (ILIKE).
create function t.fails(sql text, pattern text, label text) returns void language plpgsql as $$
begin
  begin
    execute sql;
  exception when others then
    if sqlerrm ilike pattern then raise notice 'ok - % (%)', label, sqlerrm; return; end if;
    raise exception 'FAIL - % : wrong error: %', label, sqlerrm;
  end;
  raise exception 'FAIL - % : no error raised', label;
end $$;
grant usage on schema t to authenticated, anon;
grant execute on all functions in schema t to authenticated, anon;

-- ── fixtures ─────────────────────────────────────────────────────────────
insert into lp.admins(user_id, label) values ('11111111-1111-1111-1111-111111111111', 'Erekle Niniashvili');

insert into public.contacts (id, created_at, name, email, phone, zip, topic, source, consent, consent_text_version,
                             context, user_agent, ip_address, lead_score, handled_at)
values
 ('aaaaaaaa-0000-0000-0000-000000000001', '2026-11-20 15:00Z', 'Test One', 'one@example.com', '(201) 555-0101', '07020',
  'I am turning 65 soon', 'contact', true, 'contact-form-2026-11', '{"partsAB":"yes"}', 'UA', '203.0.113.5', 'A', null),
 ('aaaaaaaa-0000-0000-0000-000000000002', '2026-08-02 15:00Z', 'Test Two', 'two@example.com', null, '11201',
  null, 'homepage-deadline-capture', true, 'homepage-capture-2026-08', null, 'UA', 'not-an-ip', null, '2026-08-03Z'),
 ('aaaaaaaa-0000-0000-0000-000000000003', '2026-09-01 15:00Z', 'Test Three', null, '2015550103', null,
  null, 'contact', true, 'contact-form-2026-07', null, null, null, null, null),
 ('aaaaaaaa-0000-0000-0000-000000000004', '2026-11-27 15:00Z', 'Test Four', null, '+1 215 555 0104', '19103',
  'I want to review my current coverage', 'article-review-form', true, 'article-review-form-2026-11',
  '{"partsAB":"not-sure"}', 'UA', '2001:db8::1', 'B', null),
 ('aaaaaaaa-0000-0000-0000-000000000005', '2026-11-28 15:00Z', 'Test Five', 'five@example.com', null, '90210',
  'Something else', 'contact', true, 'contact-form-2026-11', null, 'UA', '203.0.113.9', 'C', null);
insert into public.sms_opt_outs(phone, reason, opted_out_at) values
 ('+12015550101', 'stop_keyword', '2026-11-21Z'),
 ('garbage', 'stop_keyword', '2026-11-22Z');

-- ── 1. v1 draft ──────────────────────────────────────────────────────────
select t.ok((select approved_at is null and not legacy and channels = array['call','text','email']
             from lp.consent_text_versions where id = 'lp-consent-en-2026-12-v1'),
            'consent text v1 inserted as an unapproved draft with all three channels');
select t.ok((select sha256 = :'v1_sha' from lp.consent_text_versions where id = 'lp-consent-en-2026-12-v1'),
            'v1 hash in DB equals hash of lib/lp/consent-text.ts rendering');

-- backfill was skipped at migration time (no pepper yet)
select t.ok((select count(*) = 0 from lp.leads), 'migration skipped backfill while phone_pepper is unset');
select t.fails($$select lp.backfill_legacy()$$, '%phone_pepper is missing%', 'backfill refuses to run without pepper');

-- ── 2. grants against a draft are refused ────────────────────────────────
insert into lp.leads(id, zip, state, part_ab, turning_65, need_category, source_channel, geo_in_scope, phone_e164, is_test)
values ('bbbbbbbb-0000-0000-0000-000000000001', '07020', 'NJ', 'yes', false, 'other', 'test', true, '+12015550199', true);
select t.fails(format($$insert into lp.consent_records(lead_id, kind, channels, consent_text_version_id, rendered_text_sha256,
   source, ip_address, user_agent, page_url, idempotency_key)
   values ('bbbbbbbb-0000-0000-0000-000000000001','grant',array['call'],'lp-consent-en-2026-12-v1',%L,
   'web_form','198.51.100.1','UA','https://www.aegissage.com/t','t-draft')$$, :'v1_sha'),
  '%not approved (G2)%', 'grant against the unapproved draft is rejected');

-- ── 3. no approval outside the RPC, not even for the owner/service role ─
select t.fails($$update lp.consent_text_versions set approved_by='x', approved_at=now() where id='lp-consent-en-2026-12-v1'$$,
  '%only be approved through lp.approve_consent_text%', 'direct UPDATE to approve is refused (superuser)');
select t.fails($$insert into lp.consent_text_versions(id, language, rendered_text, sha256, channels, recipient, approved_by, approved_at)
   values ('sneaky','en','x',encode(extensions.digest('x','sha256'),'hex'),array['call'],'Erekle Niniashvili / Aegis Sage','x',now())$$,
  '%only be approved through%', 'inserting a pre-approved text is refused');

-- drafts stay editable before approval (sha must still match)
select t.fails($$update lp.consent_text_versions set rendered_text = rendered_text || ' ' where id='lp-consent-en-2026-12-v1'$$,
  '%sha_matches%', 'editing a draft without updating its sha256 is refused');

-- ── 4. the RPC: who may approve ──────────────────────────────────────────
set role anon;
select t.fails($$select lp.approve_consent_text('lp-consent-en-2026-12-v1','x')$$, '%permission denied%', 'anon cannot call approve');
select t.fails($$select * from lp.consent_text_versions$$, '%permission denied%', 'anon has no access to lp');
reset role;

set role authenticated;
set request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","aal":"aal2"}';
select t.fails(format($$select lp.approve_consent_text('lp-consent-en-2026-12-v1',%L)$$, :'v1_sha'),
  '%not an admin%', 'signed-in non-admin cannot approve');
select t.ok((select count(*) = 0 from lp.consent_text_versions), 'non-admin reads no consent texts (RLS)');

set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal1"}';
select t.fails(format($$select lp.approve_consent_text('lp-consent-en-2026-12-v1',%L)$$, :'v1_sha'),
  '%TOTP%', 'admin without TOTP (aal1) cannot approve');
select t.ok((select count(*) = 0 from lp.consent_text_versions), 'admin at aal1 reads nothing (RLS needs aal2)');

set request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}';
select t.ok((select count(*) >= 1 from lp.consent_text_versions), 'admin at aal2 reads consent texts');
select t.fails($$update lp.consent_text_versions set language='ka' where id='lp-consent-en-2026-12-v1'$$,
  '%permission denied%', 'admin cannot UPDATE texts directly over the API');
select t.fails($$select lp.approve_consent_text('lp-consent-en-2026-12-v1', repeat('0',64))$$,
  '%changed since it was shown%', 'approve with a stale hash is refused');
select t.ok((select (lp.approve_consent_text('lp-consent-en-2026-12-v1', :'v1_sha') ->> 'approved_by') = 'Erekle Niniashvili'),
  'admin at aal2 approves v1 with the hash that was shown');
select t.fails(format($$select lp.approve_consent_text('lp-consent-en-2026-12-v1',%L)$$, :'v1_sha'),
  '%already approved%', 'approving twice is refused');
reset role;
reset request.jwt.claims;

-- ── 5. frozen after approval ─────────────────────────────────────────────
select t.ok((select approved_at is not null and approved_by = 'Erekle Niniashvili' and sha256 = :'v1_sha'
             from lp.consent_text_versions where id='lp-consent-en-2026-12-v1'), 'approved row keeps approver, time and hash');
select t.ok((select count(*) = 1 from lp.audit_log where action='consent_text_approved' and entity_id='lp-consent-en-2026-12-v1'
             and detail->>'sha256' = :'v1_sha'), 'approval wrote one audit_log row with the hash');
select t.fails(format($$update lp.consent_text_versions set rendered_text='changed', sha256=%L where id='lp-consent-en-2026-12-v1'$$,
  encode(extensions.digest('changed','sha256'),'hex')), '%append-only%', 'edit after approve fails');
select t.fails($$delete from lp.consent_text_versions where id='lp-consent-en-2026-12-v1'$$, '%append-only%', 'delete after approve fails');

-- ── 6. grants against the approved text ──────────────────────────────────
insert into lp.consent_records(lead_id, kind, channels, consent_text_version_id, rendered_text_sha256,
   source, ip_address, user_agent, page_url, checkbox_default_unchecked, idempotency_key)
values ('bbbbbbbb-0000-0000-0000-000000000001','grant',array['call','email'],'lp-consent-en-2026-12-v1', :'v1_sha',
   'web_form','198.51.100.1','UA','https://www.aegissage.com/t', true, 't-ok');
select t.ok(true, 'grant with the approved hash is accepted');
select t.fails($$insert into lp.consent_records(lead_id, kind, channels, consent_text_version_id, rendered_text_sha256,
   source, ip_address, user_agent, page_url, idempotency_key)
   values ('bbbbbbbb-0000-0000-0000-000000000001','grant',array['call'],'lp-consent-en-2026-12-v1',repeat('0',64),
   'web_form','198.51.100.1','UA','https://www.aegissage.com/t','t-bad')$$,
  '%hash mismatch%', 'grant whose rendered hash differs is rejected');
select t.fails($$update lp.consent_records set channels = array['call'] where idempotency_key='t-ok'$$,
  '%append-only%', 'consent_records stays append-only');

-- ── 7. legacy backfill ───────────────────────────────────────────────────
insert into vault.decrypted_secrets values ('phone_pepper', 'test-pepper');
select t.ok((select lp.backfill_legacy() @> '{"leads_added":4,"contacts_skipped_no_valid_zip":1,"consent_grants_added":4,"suppressions_added":1,"opt_outs_skipped_bad_phone":1}'),
  'backfill: 4 leads, 1 skipped for missing ZIP, 4 grants, 1 suppression, 1 bad phone skipped');
select t.ok((select lp.backfill_legacy() @> '{"leads_added":0,"consent_grants_added":0,"suppressions_added":0,"legacy_versions_added":0}'),
  'backfill rerun adds nothing (idempotent)');
select t.ok((select count(*) = 4 from lp.consent_text_versions where legacy and approved_at is not null), 'one approved legacy version per tag in use');
select t.ok((select count(*) = 0 from lp.consent_records where 'text' = any(channels) and source='agent_entry'),
  'no legacy grant includes text');
select t.ok((select channels = array['email'] from lp.consent_records where idempotency_key='legacy-contact:aaaaaaaa-0000-0000-0000-000000000002'),
  'homepage capture (email-only box) → email grant only');
select t.ok((select channels = array['call','email'] from lp.consent_records where idempotency_key='legacy-contact:aaaaaaaa-0000-0000-0000-000000000001'),
  'contact form with phone + email → call + email');
select t.ok((select channels = array['call'] from lp.consent_records where idempotency_key='legacy-contact:aaaaaaaa-0000-0000-0000-000000000004'),
  'article review form → call only');
select t.ok((select phone_e164 = '+12015550101' and state = 'NJ' and part_ab = 'yes' and turning_65 and need_category = 'new_to_medicare'
             and lead_grade = 'A' and geo_in_scope and status = 'new' and retention_until = '2032-11-20'
             from lp.leads where legacy_contact_id = 'aaaaaaaa-0000-0000-0000-000000000001'), 'lead fields mapped from contacts');
select t.ok((select state = 'OTHER' and not geo_in_scope from lp.leads where legacy_contact_id = 'aaaaaaaa-0000-0000-0000-000000000005'),
  'out-of-area ZIP → OTHER, not in scope');
select t.ok((select status = 'contacted' and state = 'NY' from lp.leads where legacy_contact_id = 'aaaaaaaa-0000-0000-0000-000000000002'),
  'handled contact → contacted; Brooklyn ZIP → NY');
select t.ok((select ip_address is null from lp.consent_records where idempotency_key='legacy-contact:aaaaaaaa-0000-0000-0000-000000000002'),
  'unparseable legacy IP stored as null, not an error');
select t.ok((select count(*) = 1 from lp.audit_log where action = 'legacy_backfill' and (detail->>'leads_added')::int = 4),
  'backfill counts written to audit_log');

-- can_contact on a legacy lead (Monday 2026-12-21 14:00 ET)
select t.ok((select lp.can_contact(l.id, 'text', 'first_attempt', '2026-12-21 19:00Z') ->> 'reason' = 'no_consent'
             from lp.leads l where legacy_contact_id = 'aaaaaaaa-0000-0000-0000-000000000001'), 'legacy lead: text not allowed');
select t.ok((select (lp.can_contact(l.id, 'call', 'first_attempt', '2026-12-21 19:00Z') ->> 'allowed')::boolean
             from lp.leads l where legacy_contact_id = 'aaaaaaaa-0000-0000-0000-000000000001'), 'legacy lead: call allowed in daytime');

-- ── 8. STOP mirror ───────────────────────────────────────────────────────
select t.ok((select count(*) = 1 from lp.suppression_list where source_ref = 'legacy:sms_opt_outs'
             and phone_hash = lp.hash_phone('+12015550101')), 'legacy STOP is suppressed (hashed)');
insert into public.sms_opt_outs(phone, reason) values ('+12155550104', 'stop_keyword');
select t.ok((select count(*) = 1 from lp.suppression_list where source_ref = 'mirror:sms_opt_outs'
             and phone_hash = lp.hash_phone('+12155550104')), 'new STOP is mirrored into lp.suppression_list');
update public.sms_opt_outs set opted_in_again_at = now() where phone = '+12155550104';
select t.ok((select count(*) = 1 from lp.suppression_list where source_ref = 'mirror:sms_opt_outs'), 'START does not add a suppression row');
delete from vault.decrypted_secrets;
insert into public.sms_opt_outs(phone, reason) values ('+12015550177', 'stop_keyword');
select t.ok((select count(*) = 1 from public.sms_opt_outs where phone = '+12015550177'),
  'STOP still saved in public.sms_opt_outs when the mirror cannot hash');

select t.ok(true, 'ALL LP DB TESTS PASSED');
