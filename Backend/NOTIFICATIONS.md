# Push notification management

The Admin Panel talks to the existing Express backend. The backend verifies
Firebase ID tokens or Supabase access tokens and then checks a server-side admin
allowlist or trusted administrator claims. It ignores client-supplied user IDs
for mobile token registration and validates the requested role against
`users/{uid}/roles/{role}`.

## Local development and tests (no deployment)

Treat `auth-b404a` and `iherd` as production even with a DEV label. Use a
separate sandbox project for development. Keep Firebase Admin credentials
server-side and match the frontend and backend project IDs. The development
auth bypass is disabled for protected projects.

Run `node --test Backend/notificationApi.test.js` from the repository root
for isolated checks using mocked storage, Firestore and messaging.

Topic campaigns and legacy all-user notifications require an explicit
`confirmedProductionSend: true` on publish, schedule and send-again.
Draft duplication does not grant confirmation. Unconfirmed broad schedules
are skipped without status changes. Topic acceptance records an FCM message
ID and analytics label. Device sends and impressions remain unknown.
Uncertain topic outcomes require manual reconciliation before any resend.

## Manual campaign checks

Use a separate sandbox project with mocked messaging or an isolated QA topic only.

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
also identify projects `auth-b404a` and `iherd` as production regardless of the environment label;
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
- `ALLOW_SCHEDULER_ON_PROD` defaults to disabled for protected projects.
  Only an explicitly authorized dispatch worker may set this to `true`.
  This enables immediate startup catch-up, minute cron and the authenticated
  internal dispatch endpoint. Review all due work before enabling it.
- `NOTIFICATION_SCHEDULER_SECRET`: random secret shared with the scheduled
  Firebase Function (only needed for that deployment reference; local cron
  does not require it).
- Existing Firebase Admin credentials and Storage bucket configuration must
  include Firebase Cloud Messaging send and Storage write permissions.

`VITE_ADMIN_EMAIL` is accepted as a local compatibility fallback by the
backend, but production should configure the notification-specific allowlist.
The frontend's `user_metadata.role` is not considered authorization.

If no server allowlist is configured, the notification API also accepts a
verified Firebase account with the boolean Firebase Auth custom claim
`iherdNotificationsAdmin: true`. This grants access to campaigns, reports and
notification management only. The server checks the current account on each
request. Remove the claim with the Admin SDK to revoke this permission,
preserving all other custom claims. An explicit server allowlist takes
precedence over this notification-specific claim.

## Scheduled dispatch

The Express scheduler needs an always-running worker and the indexes in
`firestore.indexes.json`. Keep the Cloud Function disabled unless separately
approved. Transactions prevent simultaneous claims. FCM has no exactly-once
guarantee across a process crash. An expired topic send is marked unconfirmed
instead of automatically replayed. Legacy token sends retain bounded retries.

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

## Device enrollment and backfill

The mobile register endpoint accepts a Firebase ID token and a JSON body with
`token`, `role`, optional `preferredLanguage` and optional `previousToken`.
Use the same endpoint for token rotation and locale changes. Unregister with
`token` before signing out. The server controls membership in `all_users` and
one language topic for en, ta, hi, id, kn, pa or mr. An unknown locale gets
only the global topic. A conflicting known profile language returns 409.
Topic enrollment does not grant access to private account data.

Each canonical registration stores `topicSync` containing a revision, pending
flag, possible memberships and a short-lived worker lease. Return code 503
with TOPIC_SYNC_PENDING means that Firestore may already contain the change.
Repeat the same request, including the previous token. A 410 response means
the current device must replace the rejected token. A process interruption
can leave a two-minute lease, so retry after expiry. No automatic backfill
worker runs on server startup.

### Manual backfill

Run from Backend using application default credentials for the selected
project. The CLI does not load the web server, its cron, or its key file.
The default is read-only. For example, in a sandbox:

```sh
node backfillDeviceTopics.js demo-iherd --dry-run
```

Dry-run counts locally eligible records. It cannot verify FCM acceptance or
subscription membership. Review aggregate counts, role mismatches and locale
conflicts first. For an authorized write run the syntax is
`node backfillDeviceTopics.js PROJECT_ID --apply PROJECT_ID`. This changes
topic membership and Firestore sync metadata. It never publishes a message.
Do not overlap a rollout with a broadcast. The CLI refuses emulator apply.

The scan uses 200-document pages by default. It counts documents scanned,
eligible, global-only, pending cleanup, succeeded, failed and skipped, plus
reason totals. Eligibility includes cleanup of pending inactive registrations.
Malformed and noncanonical IDs are skipped, never copied or deleted. Review
those separately. Missing locales can use the verified profile language.
Expired tokens are deactivated only on definite invalid-token responses.
Retry an interrupted run with the same arguments. Completed rows are skipped,
and a nonzero exit indicates failures or an aborted run. The scan never
enumerates Firebase Auth users or obtains tokens from unregistered devices.
