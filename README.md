# asah-be · ASAH backend

Supabase backend for ASAH (Juta Berlian Culinary), used by both clients:

- [asah-app](https://github.com/babono/asah-app): Flutter phone app (staff, mentors, outlet and area managers)
- [asah-admin](https://github.com/babono/asah-admin): web admin (HQ admin, trainers, training manager, HR)

Postgres with row-level security on every table and permission-checked RPCs, Auth with phone OTP,
Storage for photos and PDFs, Edge Functions, Realtime. Videos are on Cloudflare Stream; push goes
through OneSignal.

```
supabase/
  migrations/
    20261118000000_asah_mvp_schema.sql   the MVP schema: 48 tables, RLS, RPCs, default roles (see SCHEMA.md)
    20261121000000_app_support.sql       additions found while building the app (below)
    20261123000000_formal_trainings.sql  formal training sessions between mentor and trainee (below)
  functions/
    stream-upload     Cloudflare Stream basic direct upload (≤200 MB) + media_files row
    stream-tus-upload resumable tus upload (any size) + media_files row; used by the app and the admin web
    stream-playback   signed HLS / MP4 URLs, only if the caller can read the media_files row
    stream-webhook    Cloudflare callback: marks videos ready / failed with duration
    stream-sweep      hourly: clears uploads abandoned for 2 hours, repairs rows whose webhook was missed
    ai-practical-check every minute: AI check of practical test videos (shadow mode, see below)
    admin-users       creates staff accounts (one or a spreadsheet import) with the Staff role
    push              sends each new notifications row through OneSignal
  tests/              behaviour tests, run in PGlite (npm run test:db)
  bootstrap_first_admin.sql   makes the first HQ admin
  seed_example.sql            example org, checklists, module and path for testing
  seed_demo.sql               the client demo: 5 outlets, 23 people, 4 weeks of history (see Demo)
  demo_reset.sql              empties the data so seed_demo.sql can run again
  SCHEMA.md                   tables by module and how access works
```

## Setup

```bash
supabase link --project-ref <ref>
supabase db push
```

In the dashboard:

1. **Database › Extensions**: enable `pg_cron` (`pg_net` is enabled by the second migration). Run the
   `cron.schedule` lines at the end of both migrations.
2. **Authentication › Providers › Phone**: enable it with an SMS provider (Twilio, Vonage,
   MessageBird...). For development, add test numbers with fixed OTPs. Sign-ups stay off; HQ
   creates accounts.
3. **First admin**: add a user with a phone in Authentication › Users, then run
   `supabase/bootstrap_first_admin.sql` with that phone.
4. Optional: `supabase/seed_example.sql` for test data (replace names before the pilot).

### Edge Functions and secrets

```bash
supabase secrets set \
  CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_STREAM_API_TOKEN=... CLOUDFLARE_STREAM_CUSTOMER_CODE=... \
  CLOUDFLARE_STREAM_WEBHOOK_SECRET=... CLOUDFLARE_STREAM_SIGNING_KEY_ID=... CLOUDFLARE_STREAM_SIGNING_JWK=... \
  ONESIGNAL_APP_ID=... ONESIGNAL_REST_API_KEY=... PUSH_HOOK_SECRET=<random> \
  AI_PROVIDER=qwen AI_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1 \
  AI_MODEL=qwen3-vl-plus AI_API_KEY=... AI_WORKER_SECRET=<random> MEDIA_SWEEP_SECRET=<random>

# User tokens are ES256, which the gateway's verify_jwt rejects; every function checks the caller itself.
supabase functions deploy stream-upload stream-tus-upload stream-playback stream-webhook stream-sweep ai-practical-check \
  admin-users ai-photo-precheck push ai-photo-check --no-verify-jwt
```

**Cloudflare Stream**: create an API token with *Stream: Edit*. The customer code is in any Stream
URL (`https://customer-<code>.cloudflarestream.com/...`). Stream stores the original, transcodes it to
an adaptive HLS ladder (compressed renditions up to the source resolution) and, when asked, an MP4
for offline viewing. Videos require signed URLs. Register the webhook and store the returned secret
as `CLOUDFLARE_STREAM_WEBHOOK_SECRET`:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/stream/webhook" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"notificationUrl":"https://<ref>.supabase.co/functions/v1/stream-webhook"}'
```

Optional but recommended: a signing key, so playback URLs are signed inside the function instead of
one Cloudflare API call per video. Store `result.id` as `CLOUDFLARE_STREAM_SIGNING_KEY_ID` and
`result.jwk` (the base64 string as returned) as `CLOUDFLARE_STREAM_SIGNING_JWK`:

```bash
curl -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/stream/keys" \
  -H "Authorization: Bearer $TOKEN"
```

Pipeline: the app and admin upload in resumable chunks (`stream-tus-upload`, row `uploading`) →
Cloudflare transcodes → `stream-webhook` marks the row `ready` (or `failed`) with duration and size →
`stream-playback` returns signed HLS, thumbnail and MP4 URLs to anyone who may read the row.

Uploads that never finish leave a row in `uploading`. `stream-sweep` checks every row still
uploading or processing 2 hours after it was created: finished at Cloudflare → `ready` (missed
webhook), error → `failed`, still transcoding → left alone, never uploaded → the Cloudflare upload
and the row are deleted (`failed` instead if a lesson or submission points at it). Schedule it with
the same secret in Vault:

```sql
select vault.create_secret('<MEDIA_SWEEP_SECRET>', 'media_sweep_secret');
select cron.schedule('asah-stream-sweep', '20 * * * *', $$
  select net.http_post(
    url     := 'https://<ref>.supabase.co/functions/v1/stream-sweep',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'media_sweep_secret')),
    body    := '{}'::jsonb)
$$);
```

**Push**: store the hook in Vault so the `notifications_push` trigger can call the `push` function.
Until then notifications still show in the app's inbox.

```sql
select vault.create_secret('https://<ref>.supabase.co/functions/v1/push', 'push_hook_url');
select vault.create_secret('<same value as PUSH_HOOK_SECRET>', 'push_hook_secret');
```

**AI photo check**: any OpenAI-compatible vision API works; switching provider is `AI_BASE_URL` +
`AI_MODEL` only. For Qwen, create the API key in Alibaba Cloud Model Studio in the **Singapore**
region (keys only work in their own region). Store the worker secret in Vault and schedule the
worker (needs `pg_cron`; replace `<ref>`):

```sql
select vault.create_secret('<same value as AI_WORKER_SECRET>', 'ai_worker_secret');
select cron.schedule('asah-ai-photo-check', '* * * * *', $$
  select net.http_post(
    url     := 'https://<ref>.supabase.co/functions/v1/ai-photo-check',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'ai_worker_secret')),
    body    := '{}'::jsonb)
$$);
select cron.schedule('asah-ai-requeue', '*/10 * * * *', $$select app.requeue_stale_ai_checks()$$);
-- Practical test videos: same secret, its own worker
select cron.schedule('asah-ai-practical-check', '* * * * *', $$
  select net.http_post(
    url     := 'https://<ref>.supabase.co/functions/v1/ai-practical-check',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'ai_worker_secret')),
    body    := '{}'::jsonb, timeout_milliseconds := 5000)
$$);
select cron.schedule('asah-ai-practical-requeue', '*/10 * * * *', $$select app.requeue_stale_ai_practical_checks()$$);
```

The kill switch is `app_settings.ai_photo_check.mode = 'off'`; the pilot starts in `shadow`.

## Demo

The live project (`ovrmicpviebbysbeupdg`) holds mock data for the client demo from `seed_demo.sql`:
YUME (YUME Renon, YUME Kuta) and Bandar Nelayan, 23 people (19 active), six modules and
four weeks of checklist history, issues, audits and mentor ratings. Only the training video
"3 Seconds Rule of Eye Contact" is real; it is in Storage (`asah-media/training/8a000000-…-0001.mp4`,
compressed to 1080p), not Cloudflare Stream yet. `require_geofence` is off so checklists can be
submitted away from the outlets.

Sign-in uses Supabase test numbers, so no SMS is sent. In the dashboard, **Authentication ›
Sign In / Providers › Phone**: enable it, pick any SMS provider with placeholder credentials (it is
never called for test numbers) and set **Test phone numbers and OTPs** to

```
6281100000001=123456,6281100000002=123456,6281100000003=123456,6281100000004=123456,6281100000005=123456,6281100000006=123456,6281100000007=123456
```

| Phone (+62) | Person | Use it to show |
| --- | --- | --- |
| 811 0000 001 | Rina Wijaya, HQ admin + HQ trainer | Admin web: setup, modules, checklists, dashboards |
| 811 0000 002 | Dewi Lestari, Training manager + HR | Admin web: approve "Handling guest complaints", mentor ratings |
| 811 0000 003 | Budi Santoso, Area manager (Badung, Denpasar) | App: area view, audit visit |
| 811 0000 004 | Made Ayu Pratiwi, Outlet manager, YUME Renon | App: team, accept the chiller fix, assign issues |
| 811 0000 005 | Komang Adi Saputra, Captain + Mentor, YUME Renon | App: mentor Putu (formal training tomorrow; answer Putu's new request), fix the soap dispenser issue |
| 811 0000 006 | Putu Sari Dewi, new Server, YUME Renon (day 4) | App: eye-contact video and quiz, checklists, formal training with Komang |
| 811 0000 007 | Wayan Darma, Cook + Mentor, YUME Renon | App: fridge temperature log, mentee behind on training |

Dates are relative to when the seed ran, and every day nobody fills the checklists they turn
"missed". The morning of a demo, start again with fresh dates (deletes everything except roles,
permissions, settings and auth users):

```bash
supabase link --project-ref ovrmicpviebbysbeupdg
npm run demo:reset
```

`npm run test:seed` checks the seed (and a reset + reseed) in PGlite first.

## Contract for clients

- Sign in with `signInWithOtp(phone, shouldCreateUser: false)` then `verifyOTP(type: sms)`.
- Read what the user may do with `rpc('my_permissions')` (permission, scope type, scope id). The
  server checks every action again; clients only hide what would be refused.
- State changes with business rules go through RPCs (`submit_checklist_run`, `start_quiz_attempt`,
  `submit_quiz_attempt`, `score_practical`, `assign_mentor`, `raise_issue`, `assign_issue`,
  `fix_issue`, `verify_issue`, `review_module_version`, ...). See `SCHEMA.md`.
- Photos and PDFs: upload to bucket `asah-media` (`personal/<outlet>/<user>/<uuid>.jpg` or
  `training/<uuid>.<ext>`), then insert a `media_files` row; read with signed URLs.
- Videos: Cloudflare Stream; until it is configured, the app stores practical videos in `asah-media`
  and `stream-playback` returns a signed Storage URL for any video there. Either call `stream-upload` and POST the file (multipart, field `file`) to the returned URL,
  or use a tus client with endpoint `functions/v1/stream-tus-upload?kind=training_video|practical_video`
  (the media id comes back in the `X-Media-File-Id` header). Play with `stream-playback`.
- Names of colleagues: `rpc('people_names', {p_ids})`.
- Formal training: read `formal_trainings` (mentor, trainee, and anyone with `mentorship.view`
  or `mentorship.manage` at the outlet); write only through `request_formal_training`,
  `respond_formal_training` and `cancel_formal_training` (see below).
- AI photo check: staff see nothing. Reviewers (`ai_check.review`) read `ai_photo_checks` for their
  scope and answer with `review_ai_photo_check(p_check, 'clean' | 'not_clean', p_note?)`. Issue
  timelines can contain the event type `dismissed` (AI false alarm closed on review).
- Practical test recording guide: `module_versions.practical_guide` =
  `{setup, example_media_id?, steps: [{key, title, hint?}], min_seconds?, max_seconds?}` (authors edit it
  on drafts). Show the setup, record, and let the trainee tap Next at each step; submit with
  `submit_practical(p_assignment, p_media, p_steps => [{"key": "cutlery", "at": 0}, {"key": "glass", "at": 31.2}])`
  (seconds into the video; the two-argument call still works).
- AI practical check (shadow mode): rubric lines with `ai_check_enabled` have their own standard
  (`ai_criteria`) and step (`ai_step`, null = whole video). After a submission, once its video is
  ready, `ai-practical-check` takes still frames of each step from Cloudflare (1 per second, max 90
  per step, 480p) and stores in `ai_practical_checks.results` one `{criterion_id, verdict: pass|redo|unsure,
  at_seconds, note}` per line. Anyone who can see the submission can read it (show it to the mentor
  next to each line, with a jump to `at_seconds`). It never scores: the mentor scores every line, and
  `v_ai_practical_agreement` compares the two. No sound: lines about speech should stay mentor-only.
- AI photo pre-check (staff, before submit): `functions/v1/ai-photo-precheck` with
  `{item_id, images: [base64 JPEG, max 6]}` returns `{checked: true, photo_usable, views_missing: [{key, label}]}`
  or `{checked: false, reason}`. Only says which photo areas (`ai_views`) are missing, never a verdict.
  A soft hint: on any error, show nothing and let the person submit.

## What `20261121000000_app_support.sql` adds

The MVP schema is unchanged; this migration fills gaps:

| Gap | Fix |
| --- | --- |
| A trainee could not read their mentor's profile | Policy `trainee reads own mentor` |
| Staff could not see colleagues' names in issue timelines without `user.view` | RPC `people_names(ids)`, limited to people the caller works with |
| Area managers (no outlet of their own) could not upload audit photos | Policy `upload media for outlets in scope` |
| No storage bucket for photos and PDFs | Private bucket `asah-media`; reading an object requires reading its `media_files` row |
| Reminders for A2, M3, M4 were not scheduled | `app.remind_due_checklists`, `app.remind_mentor_checkins`, `app.escalate_behind_trainees` |
| `notifications` rows never reached phones | Trigger → `pg_net` → `push` function → OneSignal; Realtime on `notifications` |

## What `20261123000000_formal_trainings.sql` adds

A formal "on the spot" training session (Asuh) between a mentor and their trainee:

| RPC | Who | What |
| --- | --- | --- |
| `request_formal_training(p_mentorship, p_scheduled_at, p_topic, p_note?, p_duration_minutes? = 30)` → id | mentor or trainee of an active mentorship | future time, non-empty topic, no overlap with a pending or approved session; notifies the other side (`formal_training_requested`) |
| `respond_formal_training(p_training, p_approve, p_note?)` | the other side, not the requester | before the start time only; notifies the requester (`formal_training_approved` / `_declined`); approving also notifies everyone with `mentorship.view` at the outlet (`formal_training_scheduled`) |
| `cancel_formal_training(p_training, p_reason?)` | mentor or trainee | pending or approved only; notifies the other side, and the higher-ups if it was approved (`formal_training_cancelled`) |

Every notification carries `data = {formal_training_id, mentorship_id, scheduled_at}`. Ending a
mentorship cancels its upcoming sessions.

## What `20261128000000_ai_photo_check.sql` adds

Photos on checklist items marked "AI check" are judged by a vision model after submit, against
plain-language criteria written by HQ. **AI flags, people decide**: a verdict never changes
`compliance_pct` or any staff score, and never blocks submitting.

| Object | What |
| --- | --- |
| `checklist_items.ai_check_enabled`, `ai_criteria` | Per item; only on photo items, criteria required |
| `ai_photo_checks` | One row per photo: criteria and prompt version snapshot, mode at enqueue, verdict, reasons, tokens, cost, latency, attempts, linked issue, manager review |
| `app_settings.ai_photo_check` | `mode` (`off` / `shadow` / `flag`), `prompt_version`, `flag_min_confidence` (0.8), `max_attempts` (3), `max_checks_per_day` (2000), token prices |
| permission `ai_check.review` | Outlet manager, Area manager |
| trigger `checklist_runs_enqueue_ai` | Queues one check per photo when a run is submitted (not in mode `off`) |
| `ai_claim_photo_checks`, `ai_complete_photo_check`, `ai_fail_photo_check` | **service_role only**, called by the `ai-photo-check` function. In `flag` mode a confident, usable, right-area `not_clean` on an answer that passed raises an `ai_check` issue and notifies `issue.assign` holders |
| `review_ai_photo_check(p_check, p_label, p_note?)` | Reviewer confirms or overrules, once per check, not on a run they submitted. `not_clean` with no issue raises one; `clean` on a still-open AI issue closes it as a false alarm (event `dismissed`) |
| `v_ai_check_agreement` | Per outlet, item, prompt version and model: checked, reviewed, agreed, false flags, misses, unsure, cost |

The worker (`supabase/functions/ai-photo-check`) claims 10 checks a minute, 3 at a time, with a
30 s model timeout; prompts live in `prompts/` by version. Never reword a released prompt: add a
new version and change `prompt_version`, so the agreement view stays comparable.

## What `20261203000000_ai_photo_check_v2.sql` changes

- **One check per answer**: all photos of an AI item (e.g. a toilet's outside area and the cubicle) are
  judged together in one model call (max 6 photos).
- **Per item, three fields** (admin web): `ai_views` (photo areas staff must cover, with optional reference
  photos: `[{"key","label","reference_media_ids"}]`), `ai_criteria` (the cleanliness standard, one point per
  line) and `ai_supplies` (one supply per line).
- **Prompt `clean-v2`**: the model reports each point as `ok` / `problem` / `not_visible`, which areas it
  saw and each supply's state, with explicit "not a problem" rules (reflections, hanging tissue, wear).
  The worker derives the verdict: any problem = `not_clean`; nothing judgeable = `unsure`.
- **Supplies are separate from cleanliness**: `supplies_missing` never changes the verdict; in flag mode it
  raises a low-severity `Restock: <item>` issue (`restock_issue_id`).
- **Missing areas** are stored in `views_missing` (e.g. `{inside}`); the app will use this to ask staff
  for the missing photo before submitting.
- New result columns: `media_file_ids`, `findings`, `views_missing`, `supplies_missing`.
  `ai_claim_photo_checks` now returns `photos` (array of `{bucket, object_key}`), `supplies` and `views`.

## Deploying

There is one Supabase project for the MVP (the live one), so deploys are manual:

1. Merge to `main`. The **Test** workflow runs on every PR and push.
2. GitHub › Actions › **Deploy** › Run workflow. Leave *Dry run* on first to see which migrations
   would apply, then run again with it off.

Repository secrets: `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_ID`, `SUPABASE_DB_PASSWORD`.
Edge Function secrets (Cloudflare, OneSignal, AI) are set once with `supabase secrets set`.
To require a second approver, add reviewers to the `production` environment in the repo settings.

Never change the schema in the dashboard: write a migration, so the repo stays the source of truth.

## Checks

```bash
npm install
npm run test:db          # migrations + 125 behaviour checks in PGlite (Postgres in WASM), no Docker
npm run test:seed        # migrations + seed_demo.sql, then reset and seed again
npm run check:functions  # type-checks the Edge Functions with Deno
npm run test:functions   # Edge Function unit tests (model and Supabase faked)
```

`test:db` runs `00_supabase_stub.sql` (auth, storage, vault and pg_net stand-ins), the migrations,
then `10_behaviour_tests.sql` (40 checks: least privilege, separation of duties, quiz grading,
practical tests, checklist submit with geofence, issues, anonymous ratings, deactivation) and
`20_app_support_tests.sql` (25 checks for the second migration), `30_formal_training_tests.sql`
(33 checks: request, approve, decline rules, visibility by outlet, overlap, expiry, cancel,
notifications, no direct writes) and `40_ai_photo_check_tests.sql` (27 checks: enqueue, claim,
flag vs shadow, cost, retries, review rules, false-alarm close, multi-photo checks, restock issues, scoping, compliance untouched).

Not covered yet: the Edge Functions against live Cloudflare Stream and OneSignal, and pg_cron
scheduling (the job functions themselves are tested).
