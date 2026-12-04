-- Tests for 20261204000100_ai_admin.sql. Uses fixtures from 10_ and 40_ (toilet item 3c1 on a published version).
\set ON_ERROR_STOP 1
\set QUIET 1

-- HQ admin uploads an example photo and edits the AI settings of a published item
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000007', false);
insert into media_files (id, bucket, object_key, kind, uploaded_by, status)
values ('00000000-0000-0000-0000-0000000005e1', 'asah-media', 'ai-reference/inside.jpg', 'ai_reference', auth.uid(), 'ready');
select t.ok(t.fails($$update checklist_items set ai_supplies = 'x' where id = '00000000-0000-0000-0000-0000000003c1'$$)
            or (select ai_supplies is distinct from 'x' from checklist_items where id = '00000000-0000-0000-0000-0000000003c1'),
            'published items stay frozen for direct edits');
select set_checklist_item_ai('00000000-0000-0000-0000-0000000003c1', true, ' Lantai kering ',
  '[{"key":"outside","label":"Area luar"},{"key":"inside","label":" Bilik toilet ","reference_media_ids":["00000000-0000-0000-0000-0000000005e1"]}]',
  'Sabun');
select t.ok((select ai_criteria = 'Lantai kering' and ai_supplies = 'Sabun'
                    and ai_views -> 1 ->> 'label' = 'Bilik toilet'
                    and ai_views -> 0 -> 'reference_media_ids' = '[]'::jsonb
             from checklist_items where id = '00000000-0000-0000-0000-0000000003c1'),
            'HQ edits AI settings of a published item (trimmed, defaults filled)');
select t.ok(t.fails($$select set_checklist_item_ai('00000000-0000-0000-0000-0000000003c1', true, 'x',
  '[{"key":"a","label":"A"},{"key":"a","label":"B"}]', null)$$), 'duplicate area keys are refused');
select t.ok(t.fails($$select set_checklist_item_ai('00000000-0000-0000-0000-0000000003c1', true, 'x',
  '[{"key":"Bad Key","label":"A"}]', null)$$), 'area keys must be simple');
select t.ok(t.fails($$select set_checklist_item_ai('00000000-0000-0000-0000-0000000003c1', true, '  ', '[]', null)$$),
            'turning AI on needs a standard');
select t.ok(t.fails($$select set_checklist_item_ai('00000000-0000-0000-0000-0000000003c1', true, 'x',
  '[{"key":"a","label":"A","reference_media_ids":["00000000-0000-0000-0000-0000000003e1"]}]', null)$$),
            'only example photos can be used as references');
select t.ok((select count(*) = 1 from admin_audit_log where action = 'set_checklist_item_ai'), 'the change is in the audit log');
select t.ok((select count(*) > 0 from ai_photo_checks), 'HQ can read AI results');
select t.ok((select count(*) = 1 from media_files where id = '00000000-0000-0000-0000-0000000003e1'),
            'HQ can see the photo an AI check judged');

-- Staff: can see the example photo, cannot edit settings or upload examples
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
select t.ok((select count(*) = 1 from media_files where id = '00000000-0000-0000-0000-0000000005e1'),
            'staff see example photos');
select t.ok(t.fails($$select set_checklist_item_ai('00000000-0000-0000-0000-0000000003c1', false, null, '[]', null)$$),
            'staff cannot change AI settings');
select t.ok(t.fails($$insert into media_files (bucket, object_key, kind, uploaded_by, status)
                     values ('asah-media', 'ai-reference/x.jpg', 'ai_reference', auth.uid(), 'ready')$$),
            'staff cannot upload example photos');
reset role;
