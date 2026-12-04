-- Admin web support for the AI photo check:
--  * HQ edits an item's AI settings at any time, also on a published checklist
--    (set_checklist_item_ai). The questions staff answer stay frozen; each AI
--    result keeps its own snapshot of the standard it was judged against.
--  * Example photos per photo area (media kind 'ai_reference'): uploaded by HQ,
--    readable by every active user so staff see them while filling.
--  * HQ (checklist_template.manage) can read AI results and their photos, for
--    the evaluation page.

-- ---------- Example photos ----------
create policy "upload AI example photos" on public.media_files for insert to authenticated
  with check (kind = 'ai_reference' and uploaded_by = (select auth.uid()) and outlet_id is null
              and app.has_permission('checklist_template.manage'));
create policy "read AI example photos" on public.media_files for select to authenticated
  using (kind = 'ai_reference' and app.is_active_user());

create policy "asah upload AI example photos" on storage.objects for insert to authenticated
  with check (
    bucket_id = 'asah-media'
    and (storage.foldername(name))[1] = 'ai-reference'
    and app.has_permission('checklist_template.manage'));

-- ---------- HQ reads AI results (evaluation page) ----------
create policy "HQ reads AI checks" on public.ai_photo_checks for select to authenticated
  using (app.has_permission('checklist_template.manage'));
create policy "HQ reads AI-checked photos" on public.media_files for select to authenticated
  using (kind = 'checklist_photo' and app.has_permission('checklist_template.manage')
         and exists (select 1 from public.ai_photo_checks c where id = any(c.media_file_ids)));

-- ---------- Edit an item's AI settings ----------
-- p_views: [{"key": "inside", "label": "Bilik toilet", "reference_media_ids": ["<uuid>"]}, ...]
create or replace function public.set_checklist_item_ai(
  p_item uuid, p_enabled boolean, p_criteria text, p_views jsonb, p_supplies text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  it    public.checklist_items;
  v     jsonb;
  refs  jsonb;
  ref   text;
  keys  text[] := '{}';
  views jsonb := '[]'::jsonb;
begin
  if not app.has_permission('checklist_template.manage') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into it from public.checklist_items where id = p_item for update;
  if it.id is null then raise exception 'Checklist item not found'; end if;

  p_views := coalesce(p_views, '[]'::jsonb);
  if jsonb_typeof(p_views) <> 'array' then raise exception 'Photo areas must be a list'; end if;
  if jsonb_array_length(p_views) > 6 then raise exception 'At most 6 photo areas'; end if;
  for v in select * from jsonb_array_elements(p_views) loop
    if coalesce(v ->> 'key', '') !~ '^[a-z0-9_]{1,30}$' then
      raise exception 'Each photo area needs a short key (lowercase letters, digits or _)';
    end if;
    if v ->> 'key' = any(keys) then raise exception 'Two photo areas have the same key: %', v ->> 'key'; end if;
    keys := keys || (v ->> 'key');
    if length(trim(coalesce(v ->> 'label', ''))) = 0 or length(v ->> 'label') > 160 then
      raise exception 'Each photo area needs a name of up to 160 characters';
    end if;
    refs := coalesce(v -> 'reference_media_ids', '[]'::jsonb);
    if jsonb_typeof(refs) <> 'array' or jsonb_array_length(refs) > 3 then
      raise exception 'Up to 3 example photos per photo area';
    end if;
    for ref in select jsonb_array_elements_text(refs) loop
      if not exists (select 1 from public.media_files m where m.id::text = ref and m.kind = 'ai_reference') then
        raise exception 'Example photo not found';
      end if;
    end loop;
    views := views || jsonb_build_array(jsonb_build_object(
      'key', v ->> 'key', 'label', trim(v ->> 'label'), 'reference_media_ids', refs));
  end loop;

  if p_enabled and not (it.photo_rule <> 'none' or it.answer_type = 'photo') then
    raise exception 'Turn on photos for this item before the AI check';
  end if;
  if p_enabled and coalesce(length(trim(p_criteria)), 0) = 0 then
    raise exception 'Write the standard the AI checks against';
  end if;

  update public.checklist_items
     set ai_check_enabled = coalesce(p_enabled, false),
         ai_criteria = nullif(trim(p_criteria), ''),
         ai_views = views,
         ai_supplies = nullif(trim(p_supplies), '')
   where id = p_item;

  insert into public.admin_audit_log (actor_id, action, table_name, record_id, before, after)
  values ((select auth.uid()), 'set_checklist_item_ai', 'checklist_items', p_item::text,
          jsonb_build_object('ai_check_enabled', it.ai_check_enabled, 'ai_criteria', it.ai_criteria,
                             'ai_views', it.ai_views, 'ai_supplies', it.ai_supplies),
          jsonb_build_object('ai_check_enabled', coalesce(p_enabled, false), 'ai_criteria', nullif(trim(p_criteria), ''),
                             'ai_views', views, 'ai_supplies', nullif(trim(p_supplies), '')));
end $$;

revoke execute on function public.set_checklist_item_ai(uuid, boolean, text, jsonb, text) from public, anon;
grant  execute on function public.set_checklist_item_ai(uuid, boolean, text, jsonb, text) to authenticated;
