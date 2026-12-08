# Push notification management

The Admin Panel talks to the existing Express backend. The backend verifies
Firebase ID tokens or Supabase access tokens and then checks a server-side admin
allowlist or trusted administrator claims. It ignores client-supplied user IDs
for mobile token registration and validates the requested role against
`users/{uid}/roles/{role}`.

## Local development and tests (no deployment)

The local development project is `auth-b404a`; the production project `iherd`
must not be used for local campaign testing.

1. Copy the frontend `.env.example` to `.env.local` and supply the web app
   credentials for the `auth-b404a` development project. Keep
   `VITE_FIREBASE_PROJECT_ID=auth-b404a`, `VITE_FIREBASE_ENV_LABEL=DEV`, and
   `VITE_API_URL=http://localhost:5000`. `VITE_API_BASE_URL` remains supported
   for existing local configurations.
2. In `Backend/.env`, set `FIREBASE_PROJECT_ID=auth-b404a`, optionally set
   `FIREBASE_ENV_LABEL=DEV`, and configure `NOTIFICATION_ADMIN_EMAILS` for a
   development administrator. The backend service-account key must also belong
   to `auth-b404a`; never copy a production service-account key into the local
   environment. If API-only authentication bypass is needed, explicitly set
   `DEV_BYPASS_AUTH=true` in `Backend/.env` and
   `VITE_DEV_BYPASS_AUTH=true` in `.env.local`. The bypass is disabled in
   production builds and only accepts requests whose Host and socket peer are
   loopback addresses; it does not bypass the Admin Panel's own sign-in screen.
   `ALLOW_SCHEDULER_ON_PROD` defaults to `false`; leave it unset for local
   development. It should only be set to `true` for an explicitly approved
   production scheduler run.
3. Start the frontend and backend in separate terminals:

   ```powershell
   cd iherd-farm-hub-main
   npm run dev -- --host 127.0.0.1
   ```

   ```powershell
   cd Backend
   npm run dev
   ```

   The frontend uses `VITE_API_URL` (or the legacy `VITE_API_BASE_URL`) when
   configured and otherwise defaults to `http://localhost:5000` for local
   browser hosts. Express permits the panel's local dev-server origin (including
   ports 5173 and 8081) through its wildcard CORS policy; credentials are not
   enabled.
4. Run checks without sending messages or deploying:

   ```powershell
   cd Backend
   npm test
   cd ..\iherd-farm-hub-main
   npm run build
   npx eslint src/components/admin/MessagingCampaigns.tsx src/lib/pushNotificationApi.ts src/lib/apiClient.ts
   ```

   Tests use mocked persistence and FCM; they do not call Firebase Messaging.
   To exercise a real send locally, sign in with a development admin account
   and use only development-project topics or a development test token.
5. The local Express server runs a `node-cron` job every minute and immediately
   catches up overdue schedules at startup. Startup logs the active Firebase
   project, scheduler decision, and cron expression; each run logs its UTC start
   time, candidate document IDs, and totals. Scheduled campaign `scheduledAt`
   values are stored as Firestore `Timestamp`s; the Admin Panel converts India
   Time (`Asia/Kolkata`, UTC+05:30) to a UTC ISO instant before saving. The
   scheduler claims each campaign in a Firestore transaction, fails schedules
   over 24 hours late, and marks `sending` records older than five minutes
   failed. The scheduler is skipped for project `iherd` or environment label
   `PROD` unless `ALLOW_SCHEDULER_ON_PROD=true`. In development, an authenticated
   administrator can trigger one run with `POST /api/campaigns/run-scheduler`.
   No Firebase Function or backend deployment is needed for local runs.

## Manual campaign checks

Use the development project only; do not confirm a production send.

1. Save a draft from the Notification step with a title and no body. Confirm the
   composer closes and a Draft row appears.
2. Click the Draft row, add the body, change the internal name, and save again.
   Confirm the same row is updated rather than duplicated.
3. Enable English/Hindi/Tamil copies and save a draft. Confirm each language
   appears as a row in one group, then reopen one row and verify all copies are
   prefilled.
4. Open a draft, choose Scheduled, select a time at least one minute ahead, and
   schedule it. Confirm the row shows the UTC-backed time in India Time and the
   Scheduled status.
5. Use Edit schedule and Cancel on a scheduled row. Confirm the schedule is
   updated in place and the cancelled row is no longer eligible for dispatch.
6. Backend tests mock FCM. For a manual end-to-end scheduler send, use only a
   development-project topic or test token and account for the local server's
   startup catch-up and one-minute cron run.

The admin header displays the active Firebase project ID. The UI and backend
also identify project `iherd` as production regardless of the environment label;
the red `PROD` indicator cannot be hidden by setting the label to `DEV`.

## Campaign image URLs

The campaign composer accepts public HTTP or HTTPS image URLs on the standard
HTTP/HTTPS ports. Before saving a draft, schedule, or immediate campaign, the
backend resolves the host and blocks private/internal IP addresses, pins the
vetted address for the request, and revalidates every redirect. Downloads have
a 10-second limit and a 5 MB maximum;
only JPEG, PNG, and WebP content with matching image signatures is accepted.
Validated bytes are uploaded through the existing Firebase Admin Storage
configuration under `notification_campaigns/`. Firestore stores the Firebase
Storage download URL (not image bytes), and unchanged campaign images reuse
their existing Storage object. Empty image URLs remain supported. Failures are
returned to the composer and prevent the campaign save/send.

The Android FCM payload uses this Storage URL for the notification image; the
Flutter notification handler accepts HTTPS URLs and downloads images up to the
same 5 MB limit. Backend tests mock downloads and Storage and do not send FCM
messages.

## Backend environment

Configure these values in the backend environment; never put them in Vite or
Flutter build variables:

- `NOTIFICATION_ADMIN_EMAILS` or `NOTIFICATION_ADMIN_UIDS`: comma-separated
  administrator allowlist. Firebase custom admin claims are also accepted.
- `SUPABASE_URL`: required when Admin Panel sessions are issued by Supabase.
- `SUPABASE_JWT_SECRET`: only required for legacy HS256 Supabase JWTs. Current
  asymmetric Supabase JWTs are verified against the project's JWKS endpoint.
- `GOOGLE_TRANSLATE_API_KEY`: server-only Google Cloud Translation v2 API key.
- `ALLOW_SCHEDULER_ON_PROD`: defaults to `false`; set to `true` only to
  explicitly override the production Firebase scheduler guard.
- `NOTIFICATION_SCHEDULER_SECRET`: random secret shared with the scheduled
  Firebase Function (only needed for that deployment reference; local cron
  does not require it).
- Existing Firebase Admin credentials and Storage bucket configuration must
  include Firebase Cloud Messaging send and Storage write permissions.

`VITE_ADMIN_EMAIL` is accepted as a local compatibility fallback by the
backend, but production should configure the notification-specific allowlist.
The frontend's `user_metadata.role` is not considered authorization.

## Scheduled dispatch deployment reference (not used for local testing)

Set `NOTIFICATION_BACKEND_URL` in `Backend/functions/.env.auth-b404a` using the
URL from `.env.example`. Set the matching secret with:

```powershell
firebase functions:secrets:set NOTIFICATION_SCHEDULER_SECRET --project auth-b404a
firebase deploy --only functions:dispatchScheduledNotifications,firestore:indexes --project auth-b404a
```

Deploy the Express backend with `NOTIFICATION_SCHEDULER_SECRET` set to the same
secret value. The Cloud Function invokes the backend once per minute; Firestore
transaction claims and leases prevent concurrent scheduler invocations from
starting the same notification. Failed scheduler attempts are persisted with
backoff and a retry limit. FCM itself does not provide an exactly-once
idempotency key, so a process crash after FCM acceptance but before Firestore
finalization can still create an external-send ambiguity.

Firebase scheduled functions require Cloud Scheduler support and an eligible
Firebase billing plan. Do not deploy the supplied rules fragment as a complete
ruleset: merge its `match` blocks into the project's existing Firestore rules.
No Firestore rules file was present in these repositories, so replacing the
project rules would risk breaking existing app access.

## Firestore data

- `GET /api/admin/push-notifications` returns push campaign history. The HTTP
  route is hyphenated; `push_notifications` is the Firestore collection name.
- `GET /api/admin/notifications` returns the Admin Panel's existing platform
  alerts through the same authenticated administrator middleware. The panel
  must not query this collection directly with the Firebase browser SDK.
- `notification_device_tokens/{sha256(fcmToken)}` stores the token, verified
  user ID, active role, preferred language, active state, and timestamps.
- `push_notifications/{notificationId}` stores audience, original text,
  editable `en`/`ta`/`hi` translations, image URL, schedule, status, creator,
  and aggregate FCM result counts.
- `push_notifications/{notificationId}/delivery_results/{batchId}` stores
  per-role/language FCM accepted/failed counts and error-code totals. It never
  stores raw tokens in delivery result documents.

All management reads and writes go through the authenticated backend. The
rules fragment denies direct client access to token and administrative
notification records; backend Admin SDK operations bypass Firestore rules.
