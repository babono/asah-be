-- Checks for 20261206000000_keep_lesson_progress_on_new_version.sql. Runs after
-- the earlier test files (same database): 1 Putu, 11 Wayan (servers, Outlet A),
-- 5 trainer (author), 6 training manager (module.review).
\set ON_ERROR_STOP 1

-- Module "Greeting": v1 published with three lessons and a quiz.
insert into modules (id, category, created_by) values ('00000000-0000-0000-0000-0000000006e1', 'Service', 'aaaaaaaa-0000-0000-0000-000000000005');
insert into module_versions (id, module_id, version, status, title, author_id, published_at) values
  ('00000000-0000-0000-0000-0000000061e1', '00000000-0000-0000-0000-0000000006e1', 1, 'published', 'Greeting', 'aaaaaaaa-0000-0000-0000-000000000005', now());
insert into content_blocks (id, module_version_id, sort, type, title, body) values
  ('00000000-0000-0000-0000-0000000061b1', '00000000-0000-0000-0000-0000000061e1', 1, 'sop_card', 'Smile', '1. Smile'),
  ('00000000-0000-0000-0000-0000000061b2', '00000000-0000-0000-0000-0000000061e1', 2, 'sop_card', 'Greet', '1. Say hello'),
  ('00000000-0000-0000-0000-0000000061b3', '00000000-0000-0000-0000-0000000061e1', 3, 'sop_card', 'Seat', '1. Walk them to the table');
insert into quizzes (id, module_version_id, pass_mark_pct) values ('00000000-0000-0000-0000-0000000061a1', '00000000-0000-0000-0000-0000000061e1', 100);
insert into quiz_questions (quiz_id, question_id) values ('00000000-0000-0000-0000-0000000061a1', '00000000-0000-0000-0000-0000000009b1');

-- Putu: lessons 1 and 2 done, quiz passed, lesson 3 not yet. Wayan: finished.
insert into module_assignments (id, user_id, module_id, module_version_id, source, status) values
  ('00000000-0000-0000-0000-0000000061d1', 'aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000006e1', '00000000-0000-0000-0000-0000000061e1', 'manual', 'in_progress');
insert into module_assignments (id, user_id, module_id, module_version_id, source, status, completed_at) values
  ('00000000-0000-0000-0000-0000000061d2', 'aaaaaaaa-0000-0000-0000-000000000011', '00000000-0000-0000-0000-0000000006e1', '00000000-0000-0000-0000-0000000061e1', 'manual', 'completed', now());
insert into block_progress (assignment_id, block_id) values
  ('00000000-0000-0000-0000-0000000061d1', '00000000-0000-0000-0000-0000000061b1'),
  ('00000000-0000-0000-0000-0000000061d1', '00000000-0000-0000-0000-0000000061b2');
insert into quiz_attempts (assignment_id, quiz_id, user_id, question_ids, submitted_at, score_pct, passed) values
  ('00000000-0000-0000-0000-0000000061d1', '00000000-0000-0000-0000-0000000061a1', 'aaaaaaaa-0000-0000-0000-000000000001',
   array['00000000-0000-0000-0000-0000000009b1'::uuid], now(), 100, true);

-- v2 (as admin's "new version" makes it): lesson 1 unchanged but moved to the
-- end, lesson 2 edited, lesson 3 unchanged, one new lesson, quiz copied.
insert into module_versions (id, module_id, version, status, title, author_id) values
  ('00000000-0000-0000-0000-0000000062e1', '00000000-0000-0000-0000-0000000006e1', 2, 'in_review', 'Greeting', 'aaaaaaaa-0000-0000-0000-000000000005');
insert into content_blocks (id, module_version_id, sort, type, title, body) values
  ('00000000-0000-0000-0000-0000000062b0', '00000000-0000-0000-0000-0000000062e1', 1, 'sop_card', 'Look up', '1. Look up when guests walk in'),
  ('00000000-0000-0000-0000-0000000062b2', '00000000-0000-0000-0000-0000000062e1', 2, 'sop_card', 'Greet', '1. Say hello within 30 seconds'),
  ('00000000-0000-0000-0000-0000000062b3', '00000000-0000-0000-0000-0000000062e1', 3, 'sop_card', 'Seat', '1. Walk them to the table'),
  ('00000000-0000-0000-0000-0000000062b1', '00000000-0000-0000-0000-0000000062e1', 4, 'sop_card', 'Smile', '1. Smile');
insert into quizzes (id, module_version_id, pass_mark_pct) values ('00000000-0000-0000-0000-0000000062a1', '00000000-0000-0000-0000-0000000062e1', 100);
insert into quiz_questions (quiz_id, question_id) values ('00000000-0000-0000-0000-0000000062a1', '00000000-0000-0000-0000-0000000009b1');

set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000006', false);
select review_module_version('00000000-0000-0000-0000-0000000062e1', true);
reset role;

select t.ok((select module_version_id = '00000000-0000-0000-0000-0000000062e1' from module_assignments
             where id = '00000000-0000-0000-0000-0000000061d1'), 'open assignment moves to v2');
select t.ok((select array_agg(block_id order by block_id) = array['00000000-0000-0000-0000-0000000062b1'::uuid]
             from block_progress bp join content_blocks b on b.id = bp.block_id
             where bp.assignment_id = '00000000-0000-0000-0000-0000000061d1'
               and b.module_version_id = '00000000-0000-0000-0000-0000000062e1'),
            'unchanged lesson stays done even when moved; edited and new lessons do not');
select t.ok((select status = 'in_progress' from module_assignments where id = '00000000-0000-0000-0000-0000000061d1'),
            'still in progress: the edited and new lessons are left');
select t.ok((select module_version_id = '00000000-0000-0000-0000-0000000061e1' and status = 'completed'
             from module_assignments where id = '00000000-0000-0000-0000-0000000061d2'),
            'finished assignment keeps its version');

-- Finishing the new and edited lessons completes it: the old quiz pass counts.
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
select complete_block('00000000-0000-0000-0000-0000000061d1', '00000000-0000-0000-0000-0000000062b0');
select complete_block('00000000-0000-0000-0000-0000000061d1', '00000000-0000-0000-0000-0000000062b2');
select complete_block('00000000-0000-0000-0000-0000000061d1', '00000000-0000-0000-0000-0000000062b3');
reset role;
select t.ok((select status = 'completed' from module_assignments where id = '00000000-0000-0000-0000-0000000061d1'),
            'quiz passed on v1 still counts after moving to v2');

-- v3 removes the only lesson Wayan has left: the assignment completes on approval.
insert into module_assignments (id, user_id, module_id, module_version_id, source, status) values
  ('00000000-0000-0000-0000-0000000063d1', 'aaaaaaaa-0000-0000-0000-000000000011', '00000000-0000-0000-0000-0000000006e1',
   '00000000-0000-0000-0000-0000000062e1', 'manual', 'in_progress');
insert into block_progress (assignment_id, block_id)
select '00000000-0000-0000-0000-0000000063d1', id from content_blocks
 where module_version_id = '00000000-0000-0000-0000-0000000062e1' and id <> '00000000-0000-0000-0000-0000000062b0';
insert into quiz_attempts (assignment_id, quiz_id, user_id, question_ids, submitted_at, score_pct, passed) values
  ('00000000-0000-0000-0000-0000000063d1', '00000000-0000-0000-0000-0000000062a1', 'aaaaaaaa-0000-0000-0000-000000000011',
   array['00000000-0000-0000-0000-0000000009b1'::uuid], now(), 100, true);
insert into module_versions (id, module_id, version, status, title, author_id, requires_retraining) values
  ('00000000-0000-0000-0000-0000000063e1', '00000000-0000-0000-0000-0000000006e1', 3, 'in_review', 'Greeting', 'aaaaaaaa-0000-0000-0000-000000000005', true);
insert into content_blocks (module_version_id, sort, type, title, body)
select '00000000-0000-0000-0000-0000000063e1', sort, type, title, body from content_blocks
 where module_version_id = '00000000-0000-0000-0000-0000000062e1' and id <> '00000000-0000-0000-0000-0000000062b0';

set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000006', false);
select review_module_version('00000000-0000-0000-0000-0000000063e1', true);
reset role;
select t.ok((select status = 'completed' and module_version_id = '00000000-0000-0000-0000-0000000063e1'
             from module_assignments where id = '00000000-0000-0000-0000-0000000063d1'),
            'nothing left to do after the new version: completed on approval');
select t.ok((select count(*) = 0 from module_assignments
             where user_id = 'aaaaaaaa-0000-0000-0000-000000000011' and module_id = '00000000-0000-0000-0000-0000000006e1'
               and completed_at is null),
            'retraining does not reassign someone who just completed the new version');
select t.ok((select count(*) = 1 from module_assignments
             where user_id = 'aaaaaaaa-0000-0000-0000-000000000001' and module_id = '00000000-0000-0000-0000-0000000006e1'
               and source = 'retraining' and completed_at is null),
            'retraining still reassigns people who finished an older version');
