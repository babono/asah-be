-- Checks for 20261206200000_create_module_rpc.sql. Users: 5 trainer (author),
-- 1 Putu (server, no module.author).
\set ON_ERROR_STOP 1

set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000005', false);
create temp table made as select public.create_module('  Posture  ', 'Service') as id;
reset role;

select t.ok((select count(*) = 1 from modules m join made on made.id = m.id
             where m.category = 'Service' and m.created_by = 'aaaaaaaa-0000-0000-0000-000000000005'),
            'create_module makes the module');
select t.ok((select count(*) = 1 from module_versions v join made on made.id = v.module_id
             where v.version = 1 and v.status = 'draft' and v.title = 'Posture'
               and v.author_id = 'aaaaaaaa-0000-0000-0000-000000000005'),
            'create_module makes its first draft version');

set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
select t.ok(t.fails($$select public.create_module('Nope', 'Service')$$), 'someone without module.author cannot create one');
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000005', false);
select t.ok(t.fails($$select public.create_module('  ', 'Service')$$), 'a title is required');
reset role;

select t.ok((select count(*) = 0 from modules m where not exists (select 1 from module_versions v where v.module_id = m.id)),
            'no module is left without a version');
