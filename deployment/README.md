# FreeFloorplan3D public planner

Canonical URL: https://www.freefloorplan3d.com/planner/
Legacy /planner-test and /planner-test/* routes permanently redirect to /planner.
The editor is public and indexable at its canonical URL.

## Hosting

Cloudflare account: e7b15d4071cac7e990eee39776523c4f
Zone: b70e9c7623bf478b6d7d7ef776d83936
Planner Worker: freefloorplan3d-planner-test (existing internal name retained)
Public routes: www.freefloorplan3d.com/planner and /planner/*
Legacy redirect routes: www.freefloorplan3d.com/planner-test and /planner-test/*
Backend: https://freefloorplan3d-api-production.up.railway.app
Railway project: 45ec36d9-5b66-437c-a1b3-d85bdfb5a97f
Environment: e1e7e064-a93e-4c5d-8f96-fa21dcc00e2b
Service: freefloorplan3d-api (31789d11-d7e6-471c-81bf-665edfb634c2)
Source: jakobmercanti/refurbishment-planner-repo, master, root Dockerfile.
The original API is currently CLI-upload deployed; pushing master alone does not
update it. Prepare a tracked runtime snapshot with `package-api.ps1` without
`-Deploy`, review it against the original service above, and upload only that
snapshot to the original service. The historical helper's `-Deploy` guard protects
a cancelled replacement service and must remain in place. Verify the deployed
defaults with `check-api.py` before publishing the matching planner assets.

The marketing website has its own repository:
https://github.com/jakobmercanti/freefloorplan3d-website
Its local checkout is freefloorplan3d-website/ and its Worker is freefloorplan3d.
Do not deploy the historical freefloorplan3d/ or landing/ folders over that site.

## Publishing

Commercial configuration is described in `docs/commercial-phase-2-setup.md`.
The planner Worker permits only the enumerated commercial API routes and forwards
user bearer tokens (never cookies). Stripe webhook bytes/signatures are preserved.
Set Worker variables `SUPABASE_URL` and `R2_ORIGIN` to the exact HTTPS provider
origins to permit authentication and signed storage requests in its CSP.
Build the frontend with `NEXT_PUBLIC_COMMERCIAL_API_URL=/planner/engineering-api`,
`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`; never use
the service-role key in a browser build. Rebuild after changing public auth values.
Browser authentication uses `/planner/auth-api/*` on the planner origin, not a
direct cross-origin Supabase request. The Worker allows only the account endpoints,
checks write origins and email return URLs, strips cookies, bounds request sizes,
and uses a 15-second provider timeout. Configure `AUTH_RATE_LIMIT` using the binding
in `wrangler.jsonc`; authentication fails closed if it is missing. Only the browser's
publishable key and optional user bearer token are forwarded, never a secret key.
Supabase's own provider/email/IP limits still apply (proxy traffic shares edge IPs);
do not bypass those limits with a service-role key. No credential request is retried
automatically, and auth responses are never cached. Email verification and recovery
return URLs must still be allowed in the Supabase dashboard, including
`https://www.freefloorplan3d.com/planner/account/` and local account URLs as needed.
Local Next.js development rewrites the same `/auth-api/*` route to the configured
public Supabase origin, so it does not require Cloudflare or a local secret key.
The browser refuses account requests over plain HTTP except on loopback addresses;
local Wi-Fi access to the free planner remains available without signing in.

### Password attempts and workspace privacy

Deploy the planner Worker with the `PASSWORD_ATTEMPTS` Durable Object binding
and its SQLite migration from `wrangler.jsonc`. Five failed passwords for the
same email within 15 minutes pause password sign-in for 15 minutes. The counter
is shared across IP addresses and cleared by a successful sign-in before the
limit. The Worker stores the attempt count and expiry, and account recovery
remains available.

The public Supabase Auth endpoint can be called independently of the planner.
Apply `database/migrations/202611070001_password_attempts.sql` and register
`public.planner_password_verification` under **Authentication → Hooks →
Password Verification Attempt** to apply the same ceiling there. Hosted
Supabase currently offers this hook on Teams and Enterprise. Verify the deployed
hook with two dedicated test accounts and verify that a correct password is
also blocked during the cooldown. [Supabase Auth Hooks](https://supabase.com/docs/guides/auth/auth-hooks)

Signed-in local workspaces use separate browser databases for each account.
Existing unscoped projects stay in the signed-out workspace. Export a
`.floorplan3d` file while signed out and import it under your own account to
move a project. Browser profiles and device access remain the boundary for
browser storage. Private online projects, assets, renders and solver results
use server-verified account ownership.

Keep `RENOVATION_FIT_PUBLIC=true` on public API deployments. Development-only
prototype and programmer routes require an explicit local setting and a
loopback request. Set `ENABLE_PROGRAMMER_TOOLS=false` in deployed services.

On the API set `AI_RENDERING_ENABLED=true` only after the dedicated worker has
its OpenAI key, storage access and queue migrations. The API does not need that key.


Build from frontend/ with:
- PLANNER_STATIC_EXPORT=true
- NEXT_PUBLIC_BASE_PATH=/planner
- NEXT_PUBLIC_API_URL=/planner/engineering-api
- NEXT_PUBLIC_ENABLE_PROGRAMMER_TOOLS=false

Run pnpm build, then from the repository root:
pnpm --dir frontend run deploy

Production builds explicitly use Webpack. In the isolated DOM reproduction of
the Next.js 16.3.3 static export, the Turbopack bootstrap failed its currentScript
invariant before hydration. The Webpack export passed account tab navigation,
signed-out plan selection, and mocked signed-in checkout-handler checks. Do not
switch production bundlers without repeating exported-page interaction checks;
a successful compile or HTTP 200 alone does not verify functioning buttons.

The browser no longer contains a PostHog project token or sends to PostHog directly.
The Railway backend uses POSTHOG_PROJECT_TOKEN, set in the deployment Dockerfile
to the existing public project token. This is not an administrative API credential.
Do not expose owner catalogue-management tools or private database contents.
The public proxy only permits the configured read and calculation endpoints.
Public CAD, server project storage and catalogue mutations remain blocked.

## Public launch, 22 September 2026

The /planner URL replaces the former preview URL. Public metadata and canonical
links now describe the free 2D/3D editor. Existing same-origin browser projects
remain accessible after the path move. My 3D models is hidden from the menu;
stored projects and assets are preserved. Squared walls remains enabled by default.
Compact devices display one selected tool panel at a time.
Project archives can be saved/opened on mobile; native sharing depends on browser support.

The marketing site now has live planner CTAs, updated guides, sitemap and metadata,
structured data, a social image, responsive styling, and current privacy/cookie notices.

## Privacy-minimal aggregate analytics

PostHog US project 621378 receives only floorplan_generated once for the first
validated, locally saved plan in a project, and floorplan_downloaded after a
download/export dispatch, with a fixed format label. No visitor or page-view
count is collected. The browser sends only this allowlisted payload to the
same-origin /planner/engineering-api/analytics/event endpoint. The Cloudflare
Worker relays only a small JSON body to Railway, stripping browser headers.
An ephemeral Cloudflare rate-limit bucket prevents routine event flooding;
its IP key is not placed in the event or sent to PostHog.
The backend validates the event and forwards it server-side with one constant
distinct_id, person-profile processing disabled and IP geolocation disabled.
No browser PostHog SDK, autocapture, replay or browser-to-PostHog request is used.
Cloudflare and Railway still see technical request data. Counts are best-effort
and cannot prove a file was saved to disk.

UK visits use the PECR statistical-purposes exception for service improvement
only. The same non-identifying counts are enabled for the United States, Canada,
Australia and New Zealand under the reviewed scope in
docs/ANALYTICS_2026-12-11.md. This is not a general exemption for browser analytics
or personal data. The Worker chooses aggregate mode only when request.cf.country
is GB, US, CA, AU or NZ; country is not retained or sent to PostHog. All
other/unknown locations and failed policy checks require explicit versioned
consent, which expires after 180 days. Caller-supplied country headers cannot
enable counting. A non-blocking notice provides a one-click objection in aggregate
mode, or equally prominent Allow counts / No thanks choices in consent mode.
Settings → Privacy and local saving allows an objection or a later opt-in.
An explicit rejection (including the legacy
freefloorplan3d:analytics=no setting) suppresses the notice. If localStorage is
unavailable, sending fails closed. Neither choice affects planner functionality.
Only subsequent actions are counted: accepting never replays earlier downloads.
Use total event counts in PostHog, not unique users: all actions deliberately
share one aggregate-production identifier, which cannot measure people/sessions.

Before claiming regulatory compliance, the operator must verify the PostHog
project has IP capture, autocapture, replay, heatmaps, person profiles and
automatic page views disabled, review retention and international-transfer
terms, and review the regional scope before changing the allowlist or payload. These account
settings and arrangements have not been independently verified by code changes.

## Validation

Historical launch validation is described above. The September 23 aggregate
analytics change was requested without running tests.

## Local build and deployment paths

The frontend package commands prepare a disposable workspace outside the synced
checkout. Build the reviewed static export with `pnpm build` in `frontend/`,
using the existing release environment settings, then use `pnpm run deploy`
from that same directory. Wrangler reads the copied deployment configuration
and its local `frontend/out/`; its generated state stays outside Google Drive.
Use `pnpm run deploy --dry-run` for a local packaging check without publishing.
The backend packaging scripts likewise write to the external `bundles/` folder
reported by `node scripts/local-workspace.mjs paths`.
