-- One trainer publishes: no review step.
--
-- The company has one training manager, so sending a draft to someone else to
-- approve only slows things down. Anyone with module.author now creates,
-- edits, deletes and publishes drafts directly:
--   publish_module_version(version) : draft -> published (the previous
--       published version is retired, open assignments move over, finished
--       lessons carry over, retraining is assigned if asked; same as approving
--       used to do)
--   delete_module_draft(version)    : removes an unpublished version, and the
--       module too when that was its only version.
-- The Training manager role gets module.author and path.manage, so one role
-- does everything. submit_module_for_review / review_module_version stay for
-- older admin builds; approving now runs the same publish code.

-- The author is now also the publisher (reviewer_id records who published).
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.module_versions'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) like '%reviewer_id%author_id%'
  loop
    execute format('alter table public.module_versions drop constraint %I', c);
  end loop;
end $$;

create or replace function app.publish_version(p_version uuid, p_comment text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  mv public.module_versions%rowtype;
  me uuid := (select auth.uid());
  u  uuid;
  a_id  uuid;
  old_v uuid;
  moved_ids    uuid[];
  old_versions uuid[];
begin
  select * into mv from public.module_versions where id = p_version;

  update public.module_versions set status = 'retired'
   where module_id = mv.module_id and status = 'published';
  update public.module_versions
     set status = 'published', reviewer_id = me, reviewed_at = now(),
         review_comment = p_comment, published_at = now(),
         submitted_at = coalesce(submitted_at, now())
   where id = mv.id;

  -- Open assignments move to the new version. Lessons they already finished
  -- stay finished when the new version has the same block (same type, title,
  -- text and media), wherever it now sits; new or edited blocks must be done.
  -- A quiz or practical already passed keeps counting (try_complete_assignment
  -- looks at the assignment, not the version).
  with moved as (
    update public.module_assignments a
       set module_version_id = mv.id
      from public.module_assignments prev
     where prev.id = a.id and a.module_id = mv.module_id and a.completed_at is null
       and a.module_version_id <> mv.id
    returning a.id, prev.module_version_id as old_version
  )
  select coalesce(array_agg(id), '{}'), coalesce(array_agg(old_version), '{}') into moved_ids, old_versions from moved;

  for i in 1 .. coalesce(array_length(moved_ids, 1), 0)
  loop
    a_id := moved_ids[i];
    old_v := old_versions[i];
    insert into public.block_progress (assignment_id, block_id, completed_at)
    select a_id, nb.id, min(bp.completed_at)
      from public.block_progress bp
      join public.content_blocks ob on ob.id = bp.block_id and ob.module_version_id = old_v
      join public.content_blocks nb on nb.module_version_id = mv.id
                                   and nb.type = ob.type
                                   and nb.title is not distinct from ob.title
                                   and nb.body is not distinct from ob.body
                                   and nb.media_file_id is not distinct from ob.media_file_id
     where bp.assignment_id = a_id
     group by nb.id
    on conflict do nothing;
    -- Everything left may already be done (e.g. the only missing lesson was removed).
    perform app.try_complete_assignment(a_id);
  end loop;

  -- Retraining: reassign to people who finished an older version (not those
  -- who just completed this one above)
  if mv.requires_retraining then
    for u in
      select distinct a.user_id from public.module_assignments a
      join public.profiles p on p.id = a.user_id and p.status = 'active'
      where a.module_id = mv.module_id and a.completed_at is not null
        and not exists (select 1 from public.module_assignments o
                        where o.user_id = a.user_id and o.module_id = mv.module_id
                          and (o.completed_at is null or o.module_version_id = mv.id))
    loop
      insert into public.module_assignments (user_id, module_id, module_version_id, source, assigned_by, due_at)
      values (u, mv.module_id, mv.id, 'retraining', me, now() + interval '14 days');
      perform app.notify(u, 'module_assigned', 'Updated module: ' || mv.title);
    end loop;
  end if;
end $$;

create or replace function public.publish_module_version(p_version uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  st public.module_version_status;
begin
  if not app.has_permission('module.author') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select status into st from public.module_versions where id = p_version for update;
  if st is null then raise exception 'version not found'; end if;
  if st not in ('draft', 'changes_requested', 'in_review') then
    raise exception 'only a draft can be published';
  end if;
  perform app.publish_version(p_version);
end $$;

create or replace function public.delete_module_draft(p_version uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  mv public.module_versions%rowtype;
begin
  if not app.has_permission('module.author') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into mv from public.module_versions where id = p_version for update;
  if not found then raise exception 'version not found'; end if;
  if mv.status not in ('draft', 'changes_requested', 'in_review') then
    raise exception 'only a draft can be deleted';
  end if;

  -- Its only version: the whole module goes, unless something points at it.
  if not exists (select 1 from public.module_versions where module_id = mv.module_id and id <> mv.id) then
    if exists (select 1 from public.learning_path_items where module_id = mv.module_id) then
      raise exception 'remove this module from its learning paths first';
    end if;
    if exists (select 1 from public.module_versions where prerequisite_module_id = mv.module_id) then
      raise exception 'another module needs this one first; change that first';
    end if;
    delete from public.modules where id = mv.module_id;   -- versions, blocks, quiz, rubric, targets cascade
    return 'module';
  end if;

  delete from public.module_versions where id = mv.id;    -- blocks, quiz, rubric cascade
  return 'version';
end $$;

-- Approving (older admin builds) runs the same publish.
create or replace function public.review_module_version(p_version uuid, p_approve boolean, p_comment text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  mv public.module_versions%rowtype;
  me uuid := (select auth.uid());
begin
  if not app.has_permission('module.review') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into mv from public.module_versions where id = p_version for update;
  if mv.status <> 'in_review' then raise exception 'version is not in review'; end if;
  if mv.author_id = me then
    raise exception 'authors cannot approve their own module' using errcode = '42501';
  end if;

  if not p_approve then
    update public.module_versions
       set status = 'changes_requested', reviewer_id = me, reviewed_at = now(), review_comment = p_comment
     where id = mv.id;
    perform app.notify(mv.author_id, 'module_changes_requested', 'Changes requested: ' || mv.title, p_comment);
    return;
  end if;
  perform app.publish_version(p_version, p_comment);
end $$;

revoke all on function public.publish_module_version(uuid) from public, anon;
revoke all on function public.delete_module_draft(uuid) from public, anon;
grant execute on function public.publish_module_version(uuid) to authenticated;
grant execute on function public.delete_module_draft(uuid) to authenticated;
revoke all on function app.publish_version(uuid, text) from public, anon, authenticated;

-- One role does everything: the training manager also authors and builds paths.
insert into public.role_permissions (role_id, permission_code)
select r.id, p.code from public.roles r, (values ('module.author'), ('path.manage')) as p(code)
 where r.name = 'Training manager'
on conflict do nothing;
