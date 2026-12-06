-- The mentor's practical scoring screen shows the AI hints. They arrive a
-- minute or so after the submission; publish the changes so the screen
-- updates by itself (as ai_photo_checks does, 20261203100000). Realtime
-- applies RLS: only people who can read the check hear about it.
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    return; -- local test database without Realtime
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'ai_practical_checks') then
    alter publication supabase_realtime add table public.ai_practical_checks;
  end if;
end $$;
