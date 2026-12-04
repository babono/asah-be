-- Example ("reference") photos HQ uploads for each photo area of an AI-checked
-- checklist item. Its own migration: a new enum value cannot be used in the
-- transaction that adds it (policies in 20261204000100 use it).
alter type public.media_kind add value if not exists 'ai_reference';
