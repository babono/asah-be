-- AI photo check prompt clean-v3 (supabase/functions/ai-photo-check/prompts/clean-v3.ts):
-- loose rubbish such as used tissue on the counter next to a sink is always a
-- problem, reported on the closest point of the standard. clean-v2 passed it
-- ("when in doubt, ok" and "wastafel" read as the basin only).
-- Checks already queued keep the version they were created with.
update public.app_settings
   set value = jsonb_set(value, '{prompt_version}', '"clean-v3"')
 where key = 'ai_photo_check';
