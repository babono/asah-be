-- Fix 20261204000100: inside the subquery an unqualified "id" resolved to
-- ai_photo_checks.id, so HQ could not read any AI-checked photo.
drop policy if exists "HQ reads AI-checked photos" on public.media_files;
create policy "HQ reads AI-checked photos" on public.media_files for select to authenticated
  using (kind = 'checklist_photo' and app.has_permission('checklist_template.manage')
         and exists (select 1 from public.ai_photo_checks c where media_files.id = any(c.media_file_ids)));
