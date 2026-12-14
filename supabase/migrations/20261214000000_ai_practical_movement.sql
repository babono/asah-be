-- Movement lines for the AI practical check.
--
-- A rubric line can now say what kind of thing the AI must see:
--   still    : visible in a single moment (posture, framing, hand position). As before.
--   movement : only visible as change over time (a nod, a bow, turning the head).
-- Movement lines get more frames per second (a nod is over in under a second),
-- their own prompt (follow the movement through the clip, never judge one
-- frame), and are judged in 3 s windows overlapping by 0.5 s: over a long run
-- of frames the model stopped looking and called a nod near the end missing.
-- A line passes if any window shows it done right.
-- Tested 2026-12-14 on real clips, 3 runs each: nod found 6/6 (1 fps today:
-- "unsure"), missing nod or bow flagged 9/9. Feet (shuffling, dragging) were
-- NOT reliable at any setting, so the prompt answers "unsure" for them and the
-- admin tells authors to keep walking lines for the mentor.

alter table public.rubric_criteria
  add column ai_check_kind text not null default 'still'
    constraint rubric_criteria_ai_check_kind_check check (ai_check_kind in ('still', 'movement'));

comment on column public.rubric_criteria.ai_check_kind is
  'What the AI must see: still (one moment) or movement (change over time: nod, bow, turning the head).';

update public.app_settings
   set value = value || '{"movement_prompt_version": "practical-motion-v1",
                          "movement_fps": 4, "movement_window_seconds": 3,
                          "movement_max_windows": 12}'::jsonb
 where key = 'ai_practical_check';

-- Same as before, plus "kind" in the criteria snapshot.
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
                                      'ai_criteria', c.ai_criteria, 'step', c.ai_step,
                                      'kind', c.ai_check_kind) order by c.sort)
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
