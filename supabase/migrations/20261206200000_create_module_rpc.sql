-- Creating a module used to be two requests from the admin (the module, then
-- its first draft version). If the second one failed, e.g. a dropped
-- connection, an empty module with no version was left in the list and its
-- page crashed. This does both in one transaction.
--
-- Security invoker: the existing RLS rules ("author modules", "author creates
-- drafts") still decide who may create one.

create or replace function public.create_module(p_title text, p_category text)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  m  uuid;
begin
  if coalesce(trim(p_title), '') = '' or coalesce(trim(p_category), '') = '' then
    raise exception 'title and category are required' using errcode = '22023';
  end if;
  insert into public.modules (category, created_by) values (trim(p_category), me) returning id into m;
  insert into public.module_versions (module_id, version, status, title, author_id)
  values (m, 1, 'draft', trim(p_title), me);
  return m;
end $$;

revoke execute on function public.create_module(text, text) from public, anon;
grant execute on function public.create_module(text, text) to authenticated;

-- Clean up modules left without any version by the old two-step create.
delete from public.modules m
 where not exists (select 1 from public.module_versions v where v.module_id = m.id);
