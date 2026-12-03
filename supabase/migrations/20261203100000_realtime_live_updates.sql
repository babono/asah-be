-- Live updates in the app: publish changes to the tables people act on, so
-- screens refresh by themselves (a manager sees a submitted checklist, a new
-- issue or an AI result without pulling to refresh).
-- Realtime applies RLS per subscriber: each person only receives changes to
-- rows they can already read. The app uses the events only as a "reload" signal.
do $$
declare t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    return; -- local test database without Realtime
  end if;
  foreach t in array array['checklist_runs', 'issues', 'issue_events', 'ai_photo_checks'] loop
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
