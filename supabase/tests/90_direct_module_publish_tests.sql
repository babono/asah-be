-- Checks for 20261215000000_direct_module_publish.sql. Users: 5 trainer
-- (HQ trainer, module.author), 1 Putu (server), 11 Wayan (server, Outlet A).
\set ON_ERROR_STOP 1

select t.ok((select count(*) = 2 from role_permissions rp join roles r on r.id = rp.role_id
             where r.name = 'Training manager' and rp.permission_code in ('module.author', 'path.manage')),
            'the training manager role can author modules and paths');

-- The trainer makes a module and publishes it straight away.
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000005', false);
create temp table m9 as select public.create_module('Farewell', 'Service') as id;
select set_config('t.v1', (select v.id::text from module_versions v join m9 on m9.id = v.module_id), false);
select publish_module_version(current_setting('t.v1')::uuid);
reset role;
select t.ok((select status = 'published' and published_at is not null and reviewer_id = 'aaaaaaaa-0000-0000-0000-000000000005'
             from module_versions where id = current_setting('t.v1')::uuid),
            'the author publishes a draft without a review');

-- Wayan is assigned v1; v2 is published and his assignment moves to it.
insert into module_assignments (id, user_id, module_id, module_version_id, source, status)
select '00000000-0000-0000-0000-0000000091d1', 'aaaaaaaa-0000-0000-0000-000000000011', m9.id, current_setting('t.v1')::uuid, 'manual', 'in_progress' from m9;
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000005', false);
insert into module_versions (id, module_id, version, status, title, author_id)
select '00000000-0000-0000-0000-0000000091e2', m9.id, 2, 'draft', 'Farewell', 'aaaaaaaa-0000-0000-0000-000000000005' from m9;
select t.ok(t.fails($$select publish_module_version(current_setting('t.v1')::uuid)$$), 'a published version cannot be published again');
select t.ok(t.fails($$select delete_module_draft(current_setting('t.v1')::uuid)$$), 'a published version cannot be deleted');
select publish_module_version('00000000-0000-0000-0000-0000000091e2');
reset role;
select t.ok((select status = 'retired' from module_versions where id = current_setting('t.v1')::uuid)
            and (select status = 'published' from module_versions where id = '00000000-0000-0000-0000-0000000091e2'),
            'publishing v2 retires v1');
select t.ok((select module_version_id = '00000000-0000-0000-0000-0000000091e2' from module_assignments
             where id = '00000000-0000-0000-0000-0000000091d1'), 'open assignments move to the new version');

-- Deleting a draft v3 keeps the module; deleting a module's only draft removes it.
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000005', false);
insert into module_versions (id, module_id, version, status, title, author_id)
select '00000000-0000-0000-0000-0000000091e3', m9.id, 3, 'draft', 'Farewell', 'aaaaaaaa-0000-0000-0000-000000000005' from m9;
select t.ok((select delete_module_draft('00000000-0000-0000-0000-0000000091e3') = 'version'), 'deleting a later draft returns version');
create temp table m10 as select public.create_module('Scratch', 'Service') as id;
select set_config('t.only', (select v.id::text from module_versions v join m10 on m10.id = v.module_id), false);
select t.ok((select delete_module_draft(current_setting('t.only')::uuid) = 'module'), 'deleting the only draft returns module');
reset role;
select t.ok((select count(*) = 1 from module_versions v join m9 on m9.id = v.module_id where v.status = 'published')
            and not exists (select 1 from module_versions where id = '00000000-0000-0000-0000-0000000091e3'),
            'the draft is gone, the published version stays');
select t.ok((select count(*) = 0 from modules m join m10 on m10.id = m.id), 'a module with only a draft is removed with it');

-- A draft-only module in a learning path cannot be deleted.
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000005', false);
create temp table m11 as select public.create_module('In a path', 'Service') as id;
reset role;
insert into learning_path_items (path_id, module_id, sort)
select (select id from learning_paths order by created_at limit 1), id, 99 from m11;
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000005', false);
select t.ok(t.fails($$select delete_module_draft((select v.id from module_versions v join m11 on m11.id = v.module_id))$$),
            'a module in a learning path cannot be deleted');

-- Staff can do neither.
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
select t.ok(t.fails($$select publish_module_version((select v.id from module_versions v join m11 on m11.id = v.module_id))$$),
            'staff cannot publish');
select t.ok(t.fails($$select delete_module_draft((select v.id from module_versions v join m11 on m11.id = v.module_id))$$),
            'staff cannot delete drafts');
reset role;
