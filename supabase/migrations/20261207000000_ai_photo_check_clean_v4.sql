-- AI photo check prompt clean-v4 (supabase/functions/ai-photo-check/prompts/clean-v4.ts):
-- stains, rust, water marks and grime on floors and walls are problems
-- (management decision 2026-12-07; clean-v3 treated them as maintenance), and
-- each photo is judged in its own model call and the answers merged, because
-- with several photos in one call the model missed all but the most obvious
-- problem. Checks already queued keep the version they were created with.
update public.app_settings
   set value = jsonb_set(value, '{prompt_version}', '"clean-v4"')
 where key = 'ai_photo_check';
