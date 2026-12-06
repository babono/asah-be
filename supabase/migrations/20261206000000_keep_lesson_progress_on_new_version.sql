-- Approving a new module version no longer resets lesson progress.
--
-- Admin's "new version" copies every block, so blocks get new ids. Before
-- this, people halfway through a module lost every finished lesson when the
-- new version was published, even if only a quiz question changed. Now
-- finished lessons carry over to identical blocks in the new version.

create or replace function public.review_module_version(p_version uuid, p_approve boolean, p_comment text default null)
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

  update public.module_versions set status = 'retired'
   where module_id = mv.module_id and status = 'published';
  update public.module_versions
     set status = 'published', reviewer_id = me, reviewed_at = now(),
         review_comment = p_comment, published_at = now()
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
