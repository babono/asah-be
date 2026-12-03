-- =============================================================================
-- ASAH: AI photo check v2. Depends on 20261128000000_ai_photo_check.sql
--
-- - One AI check per checklist answer: all photos of the item are judged
--   together (e.g. a toilet's outside area and the cubicle).
-- - Per item, HQ defines the photo areas staff must cover (ai_views, with
--   optional reference photos), the cleanliness standard (ai_criteria) and the
--   supplies to check (ai_supplies).
-- - Missing supplies are reported separately from cleanliness: in flag mode
--   they raise a low-severity "Restock" issue, never a "not clean" one.
-- - Prompt clean-v2: the model reports each point of the standard; the
--   worker derives the verdict, missing areas and missing supplies.
-- =============================================================================

-- ---------- Item configuration ----------
-- ai_views: [{"key": "outside", "label": "Area luar (wastafel & urinoir)",
--             "reference_media_ids": ["<media_files.id>", ...]}, ...]
-- ai_supplies: one supply per line, e.g. "Sabun di wastafel"
alter table public.checklist_items
  add column ai_views    jsonb not null default '[]'::jsonb,
  add column ai_supplies text,
  add constraint checklist_items_ai_views_is_array check (jsonb_typeof(ai_views) = 'array');

-- ---------- One check per answer instead of per photo ----------
alter table public.ai_photo_checks
  drop constraint ai_photo_checks_media_file_id_prompt_version_key,
  alter column media_file_id drop not null,          -- first photo, kept for older readers
  add column media_file_ids    uuid[] not null default '{}',
  add column views_snapshot    jsonb  not null default '[]'::jsonb,
  add column supplies_snapshot text,
  add column findings          jsonb,   -- [{criterion, status: ok|problem|not_visible, note}]
  add column views_missing     text[],  -- keys of ai_views not covered by any photo
  add column supplies_missing  text[],
  add column restock_issue_id  uuid references public.issues(id),
  add constraint ai_photo_checks_response_prompt_key unique (response_id, prompt_version);

update public.ai_photo_checks set media_file_ids = array[media_file_id] where media_file_id is not null;

update public.app_settings
   set value = jsonb_set(value, '{prompt_version}', '"clean-v2"')
 where key = 'ai_photo_check';

-- ---------- Enqueue: one row per answer with at least one photo ----------
create or replace function app.enqueue_ai_photo_checks()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  cfg jsonb := coalesce(app.setting('ai_photo_check'), '{}'::jsonb);
begin
  if coalesce(cfg ->> 'mode', 'off') = 'off' then return new; end if;

  insert into public.ai_photo_checks
    (run_id, response_id, media_file_id, media_file_ids, item_id, outlet_id, mode, prompt_version,
     criteria_snapshot, views_snapshot, supplies_snapshot)
  select new.id, x.id,
         (array_agg(ph.media_file_id order by m.created_at, ph.media_file_id))[1],
         array_agg(ph.media_file_id order by m.created_at, ph.media_file_id),
         i.id, new.outlet_id, cfg ->> 'mode', coalesce(cfg ->> 'prompt_version', 'clean-v2'),
         i.ai_criteria, i.ai_views, i.ai_supplies
  from public.checklist_responses x
  join public.checklist_items i on i.id = x.item_id and i.ai_check_enabled
  join public.checklist_response_photos ph on ph.response_id = x.id
  join public.media_files m on m.id = ph.media_file_id
  where x.run_id = new.id
  group by x.id, i.id
  on conflict (response_id, prompt_version) do nothing;
  return new;
end $$;

-- ---------- Worker claim: returns every photo of the answer ----------
drop function public.ai_claim_photo_checks(integer);
create function public.ai_claim_photo_checks(p_limit integer default 10)
returns table (check_id uuid, photos jsonb, criteria text, supplies text, views jsonb,
               item_label text, prompt_version text, locale text)
language plpgsql security definer set search_path = '' as $$
declare
  cfg   jsonb   := coalesce(app.setting('ai_photo_check'), '{}'::jsonb);
  quota integer := coalesce((cfg ->> 'max_checks_per_day')::int, 2000);
  used  integer;
begin
  select count(*) into used from public.ai_photo_checks
   where started_at >= date_trunc('day', now());
  if used >= quota then return; end if;

  return query
  with picked as (
    select c.id from public.ai_photo_checks c
    where c.status = 'queued'
    order by c.created_at
    limit least(p_limit, quota - used)
    for update skip locked
  )
  update public.ai_photo_checks c
     set status = 'running', attempts = c.attempts + 1, started_at = now()
    from picked
   where c.id = picked.id
  returning c.id,
            (select coalesce(jsonb_agg(jsonb_build_object('bucket', m.bucket, 'object_key', m.object_key)
                                       order by u.ord), '[]'::jsonb)
               from unnest(c.media_file_ids) with ordinality u(id, ord)
               join public.media_files m on m.id = u.id),
            c.criteria_snapshot,
            c.supplies_snapshot,
            c.views_snapshot,
            (select i.label from public.checklist_items i where i.id = c.item_id),
            c.prompt_version,
            'id'::text;
end $$;

-- ---------- Raising an AI issue (shared by the cleanliness and restock flags) ----------
create or replace function app.raise_ai_issue(p_check public.ai_photo_checks, p_title text, p_description text,
                                              p_severity public.issue_severity default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  t   public.checklist_templates%rowtype;
  iss uuid;
begin
  select t2.* into t from public.checklist_templates t2
    join public.checklist_template_versions v on v.template_id = t2.id
    join public.checklist_runs r on r.template_version_id = v.id
   where r.id = p_check.run_id;

  insert into public.issues (outlet_id, source, run_id, response_id, title, description, severity, due_at)
  values (p_check.outlet_id, 'ai_check', p_check.run_id, p_check.response_id, p_title, p_description,
          coalesce(p_severity, t.fail_issue_severity), now() + make_interval(hours => t.fail_issue_sla_hours))
  returning id into iss;
  insert into public.issue_events (issue_id, type, note) values (iss, 'created', 'Raised by AI photo check');
  perform app.notify(u, 'issue_created', p_title, null, jsonb_build_object('issue_id', iss))
    from app.users_with_permission('issue.assign', p_check.outlet_id) u;
  return iss;
end $$;
revoke execute on function app.raise_ai_issue(public.ai_photo_checks, text, text, public.issue_severity)
  from public, anon, authenticated;

-- ---------- Worker complete: stores findings, missing areas and supplies ----------
-- p_result keys: verdict, confidence, right_area, photo_usable, reasons, findings,
-- views_missing, supplies_missing, raw, provider, model, input_tokens, output_tokens, latency_ms
create or replace function public.ai_complete_photo_check(p_check uuid, p_result jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  c        public.ai_photo_checks%rowtype;
  cfg      jsonb := coalesce(app.setting('ai_photo_check'), '{}'::jsonb);
  passed   boolean;
  label    text;
  in_tok   integer := (p_result ->> 'input_tokens')::int;
  out_tok  integer := (p_result ->> 'output_tokens')::int;
  sure     boolean;
begin
  select * into c from public.ai_photo_checks where id = p_check for update;
  if c.status <> 'running' then raise exception 'check % is not running', p_check; end if;

  update public.ai_photo_checks set
    status           = 'done',
    completed_at     = now(),
    verdict          = (p_result ->> 'verdict')::public.ai_verdict,
    confidence       = (p_result ->> 'confidence')::numeric,
    right_area       = (p_result ->> 'right_area')::boolean,
    photo_usable     = (p_result ->> 'photo_usable')::boolean,
    reasons          = p_result -> 'reasons',
    findings         = p_result -> 'findings',
    views_missing    = array(select jsonb_array_elements_text(coalesce(p_result -> 'views_missing', '[]'::jsonb))),
    supplies_missing = array(select jsonb_array_elements_text(coalesce(p_result -> 'supplies_missing', '[]'::jsonb))),
    raw_response     = p_result -> 'raw',
    provider         = p_result ->> 'provider',
    model            = p_result ->> 'model',
    input_tokens     = in_tok,
    output_tokens    = out_tok,
    latency_ms       = (p_result ->> 'latency_ms')::int,
    cost_usd         = round(coalesce(in_tok, 0) * coalesce((cfg ->> 'price_per_1m_input_usd')::numeric, 0) / 1e6
                         + coalesce(out_tok, 0) * coalesce((cfg ->> 'price_per_1m_output_usd')::numeric, 0) / 1e6, 6),
    last_error       = null
  where id = c.id
  returning * into c;

  if c.mode <> 'flag' then return; end if;

  -- Only a confident result on usable photos of the right area raises anything.
  sure := c.confidence >= coalesce((cfg ->> 'flag_min_confidence')::numeric, 0.8)
          and c.right_area is true and c.photo_usable is true;
  if not sure then return; end if;
  select i.label into label from public.checklist_items i where i.id = c.item_id;

  -- Not clean, and the staff answer itself passed (a failed answer already raised an issue)
  select x.passed into passed from public.checklist_responses x where x.id = c.response_id;
  if c.verdict = 'not_clean' and passed then
    c.issue_id := app.raise_ai_issue(c, 'AI flagged: ' || label,
      (select string_agg(value, '; ') from jsonb_array_elements_text(coalesce(c.reasons, '[]'::jsonb))));
    update public.ai_photo_checks set issue_id = c.issue_id where id = c.id;
  end if;

  -- Missing supplies: a separate, low-severity restock issue
  if coalesce(cardinality(c.supplies_missing), 0) > 0 then
    c.restock_issue_id := app.raise_ai_issue(c, 'Restock: ' || label,
      'Perlengkapan habis: ' || array_to_string(c.supplies_missing, ', '), 'low');
    update public.ai_photo_checks set restock_issue_id = c.restock_issue_id where id = c.id;
  end if;
end $$;

-- ---------- Grants ----------
revoke execute on function public.ai_claim_photo_checks(integer) from public, anon, authenticated;
grant  execute on function public.ai_claim_photo_checks(integer) to service_role;
