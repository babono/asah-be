-- Checks for 20261206100000_ai_practical_check.sql. Runs after the earlier test
-- files (same database): 1 Putu (trainee, Outlet A) mentored by 2 Made;
-- 11 Wayan (staff, Outlet A); 9 Ketut (Outlet B).
\set ON_ERROR_STOP 1

-- Earlier files ended Putu's mentorship; Made mentors Putu again here.
insert into mentorships (mentor_id, trainee_id, outlet_id) values
  ('aaaaaaaa-0000-0000-0000-000000000002', 'aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000f1');

-- Module "Table setting test": guide with 2 steps, 3 rubric lines (2 with AI).
insert into modules (id, category, created_by) values ('00000000-0000-0000-0000-0000000007e1', 'Service', 'aaaaaaaa-0000-0000-0000-000000000005');
insert into module_versions (id, module_id, version, status, title, author_id, published_at, practical_guide) values
  ('00000000-0000-0000-0000-0000000071e1', '00000000-0000-0000-0000-0000000007e1', 1, 'published', 'Table setting test',
   'aaaaaaaa-0000-0000-0000-000000000005', now(),
   '{"setup": "Phone on a stand, whole table in frame", "steps": [
      {"key": "cutlery", "title": "Set the cutlery"}, {"key": "glass", "title": "Place the glass"}],
     "min_seconds": 20, "max_seconds": 300}');
insert into rubric_criteria (id, module_version_id, title, sort, ai_check_enabled, ai_criteria, ai_step) values
  ('00000000-0000-0000-0000-0000000071c1', '00000000-0000-0000-0000-0000000071e1', 'Cutlery placed', 0, true, 'Fork left, knife right', 'cutlery'),
  ('00000000-0000-0000-0000-0000000071c2', '00000000-0000-0000-0000-0000000071e1', 'Glass placed', 1, true, 'Glass above the knife', 'glass'),
  ('00000000-0000-0000-0000-0000000071c3', '00000000-0000-0000-0000-0000000071e1', 'Friendly', 2, false, null, null);
select t.ok(t.fails($$insert into rubric_criteria (module_version_id, title, ai_check_enabled)
  values ('00000000-0000-0000-0000-0000000071e1', 'x', true)$$), 'an AI line needs a standard');
select t.ok(t.fails($$update module_versions set practical_guide = '[]' where id = '00000000-0000-0000-0000-0000000071e1'$$),
            'the guide must be an object');
-- "Place the glass" is a movement line; lines are still by default.
update rubric_criteria set ai_check_kind = 'movement' where id = '00000000-0000-0000-0000-0000000071c2';
select t.ok((select ai_check_kind = 'still' from rubric_criteria where id = '00000000-0000-0000-0000-0000000071c1'),
            'lines are still checks by default');
select t.ok(t.fails($$update rubric_criteria set ai_check_kind = 'sound' where id = '00000000-0000-0000-0000-0000000071c1'$$),
            'only still and movement checks exist');

insert into module_assignments (id, user_id, module_id, module_version_id, source, status) values
  ('00000000-0000-0000-0000-0000000071d1', 'aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000007e1',
   '00000000-0000-0000-0000-0000000071e1', 'manual', 'in_progress');
insert into media_files (id, bucket, object_key, kind, uploaded_by, outlet_id, status) values
  ('00000000-0000-0000-0000-0000000071f1', 'cloudflare-stream', 'cfuid1', 'practical_video',
   'aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000f1', 'processing');

-- ---------- Submitting with step marks ----------
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
select set_config('t.sub7', submit_practical('00000000-0000-0000-0000-0000000071d1', '00000000-0000-0000-0000-0000000071f1',
  '[{"key": "glass", "at": 31.26}, {"key": "cutlery", "at": 0}, {"key": "Bad Key", "at": 5}, {"key": "x", "at": "soon"}]')::text, false);
reset role;
select t.ok((select step_marks = '[{"at": 0, "key": "cutlery"}, {"at": 31.3, "key": "glass"}]'::jsonb
             from practical_submissions where id = current_setting('t.sub7')::uuid),
            'step marks are kept sorted, rounded, bad ones dropped');

select t.ok((select count(*) = 1 from ai_practical_checks where submission_id = current_setting('t.sub7')::uuid
             and status = 'queued' and mode = 'shadow' and prompt_version = 'practical-v1'),
            'submission queues one AI check');
select t.ok((select jsonb_array_length(criteria_snapshot) = 2
                    and criteria_snapshot -> 0 ->> 'step' = 'cutlery'
                    and criteria_snapshot -> 0 ->> 'kind' = 'still'
                    and criteria_snapshot -> 1 ->> 'kind' = 'movement'
                    and steps_snapshot -> 1 ->> 'key' = 'glass'
                    and (steps_snapshot -> 1 ->> 'start')::numeric = 31.3
             from ai_practical_checks where submission_id = current_setting('t.sub7')::uuid),
            'snapshot has only the AI lines, and the steps with their start times');

-- ---------- Worker ----------
set role service_role;
select t.ok((select count(*) = 0 from ai_claim_practical_checks(5)), 'nothing is claimed while the video is processing');
reset role;
update media_files set status = 'ready', duration_seconds = 62 where id = '00000000-0000-0000-0000-0000000071f1';
set role service_role;
select t.ok((select count(*) = 1 and min(object_key) = 'cfuid1' and min(duration_seconds) = 62
                    and min(settings ->> 'fps') = '1'
                    and min(settings ->> 'movement_fps') = '4'
                    and min(settings ->> 'movement_prompt_version') = 'practical-motion-v1'
             from ai_claim_practical_checks(5)), 'claimed once the video is ready, with the frame settings');
select t.ok((select count(*) = 0 from ai_claim_practical_checks(5)), 'a running check is not claimed twice');
select set_config('t.chk7', (select id::text from ai_practical_checks where submission_id = current_setting('t.sub7')::uuid), false);
select ai_complete_practical_check(current_setting('t.chk7')::uuid, '{
  "video_usable": true,
  "results": [
    {"criterion_id": "00000000-0000-0000-0000-0000000071c1", "verdict": "pass", "at_seconds": 12, "note": ""},
    {"criterion_id": "00000000-0000-0000-0000-0000000071c2", "verdict": "redo", "at_seconds": 40, "note": "Gelas di kiri"}],
  "reasons": ["Gelas di kiri"], "frames": 62, "provider": "qwen", "model": "qwen3-vl-plus",
  "input_tokens": 1000000, "output_tokens": 0, "latency_ms": 9000}');
reset role;
select t.ok((select status = 'done' and cost_usd = 0.2 and frames = 62 and results -> 1 ->> 'verdict' = 'redo'
             from ai_practical_checks where id = current_setting('t.chk7')::uuid), 'result and cost are stored');

-- ---------- Who can see it ----------
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000002', false);
select t.ok((select count(*) = 1 from ai_practical_checks where id = current_setting('t.chk7')::uuid), 'the mentor sees the AI check');
select t.ok(t.fails($$update ai_practical_checks set status = 'queued'$$) or
            (select count(*) = 0 from ai_practical_checks where status = 'queued' and id = current_setting('t.chk7')::uuid),
            'the mentor cannot change it');
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000009', false);
select t.ok((select count(*) = 0 from ai_practical_checks), 'staff at another outlet see nothing');
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
select t.ok(t.fails($$select ai_claim_practical_checks(1)$$), 'users cannot run the worker functions');

-- ---------- Mentor scores; agreement view ----------
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000002', false);
select score_practical(current_setting('t.sub7')::uuid, '[
  {"criterion_id": "00000000-0000-0000-0000-0000000071c1", "result": "pass"},
  {"criterion_id": "00000000-0000-0000-0000-0000000071c2", "result": "pass"},
  {"criterion_id": "00000000-0000-0000-0000-0000000071c3", "result": "pass"}]');
select t.ok((select checked = 1 and scored = 1 and agreed = 1 from v_ai_practical_agreement
             where criterion_id = '00000000-0000-0000-0000-0000000071c1'), 'agreement: AI and mentor both pass');
select t.ok((select false_redo = 1 and agreed = 0 from v_ai_practical_agreement
             where criterion_id = '00000000-0000-0000-0000-0000000071c2'), 'agreement: AI said redo, mentor passed');
reset role;

-- ---------- Failed video, old app, no AI lines ----------
insert into media_files (id, bucket, object_key, kind, uploaded_by, outlet_id, status) values
  ('00000000-0000-0000-0000-0000000071f2', 'cloudflare-stream', 'cfuid2', 'practical_video',
   'aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000f1', 'failed');
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
select set_config('t.sub8', submit_practical('00000000-0000-0000-0000-0000000071d1', '00000000-0000-0000-0000-0000000071f2')::text, false);
reset role;
select t.ok((select step_marks is null from practical_submissions where id = current_setting('t.sub8')::uuid),
            'the old two-argument call still works (no step marks)');
set role service_role;
select ai_claim_practical_checks(5);
reset role;
select t.ok((select status = 'skipped' from ai_practical_checks where submission_id = current_setting('t.sub8')::uuid),
            'a check whose video failed is skipped');

update rubric_criteria set ai_check_enabled = false where module_version_id = '00000000-0000-0000-0000-0000000071e1';
insert into media_files (id, bucket, object_key, kind, uploaded_by, outlet_id) values
  ('00000000-0000-0000-0000-0000000071f3', 'cloudflare-stream', 'cfuid3', 'practical_video',
   'aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000f1');
set role authenticated;
select set_config('t.sub9', submit_practical('00000000-0000-0000-0000-0000000071d1', '00000000-0000-0000-0000-0000000071f3')::text, false);
reset role;
select t.ok((select count(*) = 0 from ai_practical_checks where submission_id = current_setting('t.sub9')::uuid),
            'no AI lines: nothing is queued');
