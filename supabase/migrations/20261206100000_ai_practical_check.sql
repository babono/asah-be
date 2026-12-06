-- =============================================================================
-- ASAH: AI check of practical test videos (shadow mode first)
--
-- Each practical test can have a recording guide (camera setup + steps the
-- trainee goes through). While recording, the app marks when each step starts.
-- Rubric lines can turn on an AI check with their own standard and the step
-- they belong to. On submission one ai_practical_checks row is queued; once
-- Cloudflare has the video ready, the ai-practical-check worker takes still
-- frames of each step, asks the vision model about that step's lines and
-- stores pass / redo / unsure per line, with the moment it saw it.
--
-- The AI never scores: the mentor still scores every line. Agreement between
-- the AI and the mentor's score is in v_ai_practical_agreement.
-- =============================================================================

-- ---------- Recording guide on the module version ----------
-- {"setup": "Phone on a stand at table height, 2 m away, landscape...",
--  "example_media_id": "<training_image showing the right framing>" | null,
--  "steps": [{"key": "greet", "title": "Greet the guest", "hint": "..."}],
--  "min_seconds": 20, "max_seconds": 300}
alter table public.module_versions
  add column practical_guide jsonb,
  add constraint module_versions_practical_guide_shape check (
    practical_guide is null
    or jsonb_typeof(practical_guide) = 'object'
       and jsonb_typeof(coalesce(practical_guide -> 'steps', '[]'::jsonb)) = 'array');

-- ---------- AI settings on rubric lines ----------
alter table public.rubric_criteria
  add column ai_check_enabled boolean not null default false,
  add column ai_criteria      text,   -- what the AI should see for a pass
  add column ai_step          text,   -- key of the guide step it belongs to; null = whole video
  add constraint rubric_criteria_ai_needs_criteria check (
    not ai_check_enabled or coalesce(length(trim(ai_criteria)), 0) > 0);

-- ---------- Step marks on the submission ----------
-- [{"key": "greet", "at": 0.0}, {"key": "order", "at": 24.6}] (seconds into the video)
alter table public.practical_submissions
  add column step_marks jsonb,
  add constraint practical_submissions_step_marks_shape check (
    step_marks is null or jsonb_typeof(step_marks) = 'array');

drop function if exists public.submit_practical(uuid, uuid);
create or replace function public.submit_practical(p_assignment uuid, p_media uuid, p_steps jsonb default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  a      public.module_assignments%rowtype;
  sub_id uuid;
  mentor uuid;
  marks  jsonb;
begin
  select * into a from public.module_assignments where id = p_assignment;
  if a.user_id is distinct from (select auth.uid()) or not app.has_permission_any('learning.take') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from public.media_files
                 where id = p_media and uploaded_by = a.user_id and kind = 'practical_video') then
    raise exception 'video not found';
  end if;
  -- Keep only well-formed marks, in time order.
  if jsonb_typeof(p_steps) = 'array' then
    select jsonb_agg(jsonb_build_object('key', e ->> 'key', 'at', round((e ->> 'at')::numeric, 1))
                     order by (e ->> 'at')::numeric)
      into marks
      from jsonb_array_elements(p_steps) e
     where e ->> 'key' ~ '^[a-z0-9_]{1,30}$'
       and jsonb_typeof(e -> 'at') = 'number' and (e ->> 'at')::numeric >= 0;
  end if;

  insert into public.practical_submissions (assignment_id, user_id, media_file_id, step_marks)
  values (a.id, a.user_id, p_media, marks) returning id into sub_id;

  select mentor_id into mentor from public.mentorships
   where trainee_id = a.user_id and ended_at is null;
  if mentor is not null then
    perform app.notify(mentor, 'practical_to_score', 'A practical test is waiting for you',
                       null, jsonb_build_object('submission_id', sub_id));
  end if;
  return sub_id;
end $$;
revoke execute on function public.submit_practical(uuid, uuid, jsonb) from public, anon;
grant  execute on function public.submit_practical(uuid, uuid, jsonb) to authenticated;

-- ---------- Results ----------
create table public.ai_practical_checks (
  id                uuid primary key default gen_random_uuid(),
  submission_id     uuid not null references public.practical_submissions(id) on delete cascade,
  outlet_id         uuid references public.outlets(id),
  status            public.ai_check_status not null default 'queued',
  mode              text not null check (mode in ('shadow')),
  prompt_version    text not null,
  -- [{"criterion_id", "title", "ai_criteria", "step"}] at enqueue time
  criteria_snapshot jsonb not null,
  -- [{"key", "title", "hint", "start", "end"}]: the guide steps with their times (end filled by the worker)
  steps_snapshot    jsonb not null default '[]'::jsonb,
  provider          text,
  model             text,
  video_usable      boolean,
  -- [{"criterion_id", "verdict": "pass"|"redo"|"unsure", "at_seconds", "note"}]
  results           jsonb,
  reasons           jsonb,
  frames            integer,
  raw_response      jsonb,
  input_tokens      integer,
  output_tokens     integer,
  cost_usd          numeric(10, 6),
  latency_ms        integer,
  attempts          integer not null default 0,
  last_error        text,
  created_at        timestamptz not null default now(),
  started_at        timestamptz,
  completed_at      timestamptz,
  unique (submission_id, prompt_version)
);
create index on public.ai_practical_checks (status, created_at);

-- ---------- Settings ----------
-- Frames: fps per step, capped per model call; height in pixels of each still.
insert into public.app_settings (key, value) values
  ('ai_practical_check', '{
     "mode": "shadow",
     "prompt_version": "practical-v1",
     "fps": 1,
     "max_frames_per_call": 90,
     "frame_height": 480,
     "max_attempts": 3,
     "max_checks_per_day": 300,
     "price_per_1m_input_usd": 0.2,
     "price_per_1m_output_usd": 1.6
   }')
on conflict (key) do nothing;

-- ---------- Enqueue on submission ----------
create or replace function app.enqueue_ai_practical_check()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  cfg   jsonb := coalesce(app.setting('ai_practical_check'), '{}'::jsonb);
  mv_id uuid;
  crit  jsonb;
  steps jsonb;
begin
  if coalesce(cfg ->> 'mode', 'off') = 'off' then return new; end if;
  select module_version_id into mv_id from public.module_assignments where id = new.assignment_id;

  select jsonb_agg(jsonb_build_object('criterion_id', c.id, 'title', c.title,
                                      'ai_criteria', c.ai_criteria, 'step', c.ai_step) order by c.sort)
    into crit
    from public.rubric_criteria c
   where c.module_version_id = mv_id and c.ai_check_enabled;
  if crit is null then return new; end if;

  -- Guide steps with the time the trainee started each one (null when not marked).
  select coalesce(jsonb_agg(jsonb_build_object(
           'key', s ->> 'key', 'title', s ->> 'title', 'hint', s ->> 'hint',
           'start', (select (m ->> 'at')::numeric from jsonb_array_elements(coalesce(new.step_marks, '[]'::jsonb)) m
                      where m ->> 'key' = s ->> 'key' limit 1))
           order by ord), '[]'::jsonb)
    into steps
    from public.module_versions v,
         jsonb_array_elements(coalesce(v.practical_guide -> 'steps', '[]'::jsonb)) with ordinality as g(s, ord)
   where v.id = mv_id;

  insert into public.ai_practical_checks
    (submission_id, outlet_id, mode, prompt_version, criteria_snapshot, steps_snapshot)
  values (new.id, app.user_outlet(new.user_id), 'shadow',
          coalesce(cfg ->> 'prompt_version', 'practical-v1'), crit, steps)
  on conflict (submission_id, prompt_version) do nothing;
  return new;
end $$;

create trigger practical_submissions_enqueue_ai
  after insert on public.practical_submissions
  for each row execute function app.enqueue_ai_practical_check();

-- ---------- Worker RPCs (service_role only) ----------
-- Claims queued checks whose video is ready at Cloudflare. Checks whose video
-- failed to process are skipped.
create or replace function public.ai_claim_practical_checks(p_limit integer default 2)
returns table (check_id uuid, bucket text, object_key text, duration_seconds integer,
               module_title text, setup text, criteria jsonb, steps jsonb, prompt_version text, settings jsonb)
language plpgsql security definer set search_path = '' as $$
declare
  cfg   jsonb   := coalesce(app.setting('ai_practical_check'), '{}'::jsonb);
  quota integer := coalesce((cfg ->> 'max_checks_per_day')::int, 300);
  used  integer;
begin
  update public.ai_practical_checks c
     set status = 'skipped', last_error = 'video failed to process', completed_at = now()
    from public.practical_submissions s
    join public.media_files m on m.id = s.media_file_id
   where c.status = 'queued' and s.id = c.submission_id and m.status = 'failed';

  select count(*) into used from public.ai_practical_checks
   where started_at >= date_trunc('day', now());
  if used >= quota then return; end if;

  return query
  with picked as (
    select c.id from public.ai_practical_checks c
      join public.practical_submissions s on s.id = c.submission_id
      join public.media_files m on m.id = s.media_file_id
     where c.status = 'queued' and m.status = 'ready'
     order by c.created_at
     limit least(p_limit, quota - used)
     for update of c skip locked
  )
  update public.ai_practical_checks c
     set status = 'running', attempts = c.attempts + 1, started_at = now()
    from picked, public.practical_submissions s, public.media_files m,
         public.module_assignments a, public.module_versions v
   where c.id = picked.id and s.id = c.submission_id and m.id = s.media_file_id
     and a.id = s.assignment_id and v.id = a.module_version_id
  returning c.id, m.bucket, m.object_key, m.duration_seconds,
            v.title, v.practical_guide ->> 'setup', c.criteria_snapshot, c.steps_snapshot, c.prompt_version, cfg;
end $$;

-- p_result keys: video_usable, results, reasons, frames, steps, raw, provider,
-- model, input_tokens, output_tokens, latency_ms
create or replace function public.ai_complete_practical_check(p_check uuid, p_result jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  cfg     jsonb := coalesce(app.setting('ai_practical_check'), '{}'::jsonb);
  in_tok  integer := (p_result ->> 'input_tokens')::int;
  out_tok integer := (p_result ->> 'output_tokens')::int;
begin
  update public.ai_practical_checks set
    status        = 'done',
    completed_at  = now(),
    video_usable  = (p_result ->> 'video_usable')::boolean,
    results       = p_result -> 'results',
    reasons       = p_result -> 'reasons',
    frames        = (p_result ->> 'frames')::int,
    steps_snapshot = coalesce(p_result -> 'steps', steps_snapshot),
    raw_response  = p_result -> 'raw',
    provider      = p_result ->> 'provider',
    model         = p_result ->> 'model',
    input_tokens  = in_tok,
    output_tokens = out_tok,
    latency_ms    = (p_result ->> 'latency_ms')::int,
    cost_usd      = round(coalesce(in_tok, 0) * coalesce((cfg ->> 'price_per_1m_input_usd')::numeric, 0) / 1e6
                        + coalesce(out_tok, 0) * coalesce((cfg ->> 'price_per_1m_output_usd')::numeric, 0) / 1e6, 6),
    last_error    = null
  where id = p_check and status = 'running';
  if not found then raise exception 'check % is not running', p_check; end if;
end $$;

create or replace function public.ai_fail_practical_check(p_check uuid, p_error text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  max_att integer := coalesce((app.setting('ai_practical_check') ->> 'max_attempts')::int, 3);
begin
  update public.ai_practical_checks
     set status = case when attempts >= max_att then 'failed'::public.ai_check_status
                       else 'queued'::public.ai_check_status end,
         last_error = left(p_error, 2000)
   where id = p_check and status = 'running';
end $$;

-- Checks stuck in 'running' (worker crashed or timed out) go back to the queue.
create or replace function app.requeue_stale_ai_practical_checks(p_after interval default interval '15 minutes')
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update public.ai_practical_checks set status = 'queued'
   where status = 'running' and started_at < now() - p_after;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------- RLS: whoever may see the submission sees its AI check ----------
alter table public.ai_practical_checks enable row level security;
create policy "active users only" on public.ai_practical_checks as restrictive for all to authenticated
  using (app.is_active_user()) with check (app.is_active_user());
create policy "read ai practical checks" on public.ai_practical_checks for select to authenticated
  using (exists (select 1 from public.practical_submissions s
                 where s.id = submission_id and app.can_view_training_of(s.user_id)));
-- No insert/update/delete policies: writes only through the functions above.

revoke all on public.ai_practical_checks from anon;
revoke execute on function public.ai_claim_practical_checks(integer)        from public, anon, authenticated;
revoke execute on function public.ai_complete_practical_check(uuid, jsonb)  from public, anon, authenticated;
revoke execute on function public.ai_fail_practical_check(uuid, text)       from public, anon, authenticated;
grant  execute on function public.ai_claim_practical_checks(integer)        to service_role;
grant  execute on function public.ai_complete_practical_check(uuid, jsonb)  to service_role;
grant  execute on function public.ai_fail_practical_check(uuid, text)       to service_role;
revoke execute on function app.enqueue_ai_practical_check()                 from public, anon, authenticated;
revoke execute on function app.requeue_stale_ai_practical_checks(interval)  from public, anon, authenticated;

-- ---------- Agreement with the mentor (shadow mode) ----------
-- Per rubric line: the AI's verdict against the mentor's score of the same submission.
create view public.v_ai_practical_agreement with (security_invoker = true) as
with lines as (
  select c.id, c.prompt_version, c.model, (r ->> 'criterion_id')::uuid as criterion_id,
         r ->> 'verdict' as ai, ps.result::text as mentor, c.cost_usd
    from public.ai_practical_checks c
    cross join lateral jsonb_array_elements(coalesce(c.results, '[]'::jsonb)) r
    left join public.practical_scores ps
           on ps.submission_id = c.submission_id and ps.criterion_id = (r ->> 'criterion_id')::uuid
   where c.status = 'done'
)
select l.criterion_id, rc.title, rc.module_version_id, l.prompt_version, l.model,
       count(*)                                                    as checked,
       count(*) filter (where l.mentor is not null)                as scored,
       count(*) filter (where l.mentor is not null and l.ai = l.mentor) as agreed,
       count(*) filter (where l.ai = 'redo' and l.mentor = 'pass') as false_redo,
       count(*) filter (where l.ai = 'pass' and l.mentor = 'redo') as missed_redo,
       count(*) filter (where l.ai = 'unsure')                     as unsure
  from lines l
  join public.rubric_criteria rc on rc.id = l.criterion_id
 group by l.criterion_id, rc.title, rc.module_version_id, l.prompt_version, l.model;
grant select on public.v_ai_practical_agreement to authenticated;

-- ---------- Scheduling (pg_cron + pg_net, same Vault secret as the photo worker) ----------
-- select cron.schedule('asah-ai-practical-check', '* * * * *', $$
--   select net.http_post(
--     url     := 'https://<project-ref>.supabase.co/functions/v1/ai-practical-check',
--     headers := jsonb_build_object('Content-Type', 'application/json',
--                  'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'ai_worker_secret')),
--     body    := '{}'::jsonb,
--     timeout_milliseconds := 5000)
-- $$);
-- select cron.schedule('asah-ai-practical-requeue', '*/10 * * * *', $$select app.requeue_stale_ai_practical_checks()$$);
