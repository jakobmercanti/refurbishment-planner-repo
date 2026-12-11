# Aggregate planner action counts — 11 December 2026

## Cause

The 21 November privacy release required a fresh versioned opt-in but only
exposed it inside Settings. Previously counted visitors therefore stopped sending
both action events. The backend relay was still functional: a verification
download event returned 204 and appeared in PostHog Activity under the shared
`aggregate-production` identifier, with person processing and geolocation off.
The date matches the reported gap starting 22 November. Earlier missed actions
cannot be recovered from these statistics and must not be invented or replayed.

## Current scope

The owner's instruction is to count generated plans/downloads without recording
visitor or drawing data, and without consent where current rules permit it.
The deployment uses the UK PECR statistical-purposes exception only for requests
Cloudflare identifies as GB. Other/unknown requests, and failed policy lookups,
require explicit consent. A caller-supplied country header cannot enable the UK
mode. Country is used transiently for this decision and is neither persisted
nor included in events. It is not a definitive test of legal jurisdiction.

A visible, non-blocking notice explains the purpose and offers a free one-click
objection. Existing objections, including legacy refusals, remain effective.
Settings and public privacy controls allow later changes. Consent where needed
expires after 180 days. Default UK counting creates no analytics identifier,
cookie or opt-in record. Device storage is read only for privacy preferences;
project saving remains an independent requested feature.

Only the first successfully validated/saved plan per local project and subsequent
export/download/native-share dispatches are counted. The payload is exactly the
event name plus an allowlisted download format when applicable. No browser
PostHog SDK, visitor/session ID, page URL, user agent, filename, account or drawing
data is sent. The existing proxy strips browser headers, and the backend relays
events with one shared identifier, no person profile and no geolocation. The
providers still process network/security records; the entire service is not
claimed to process no personal data. PostHog sees the backend's request, not the
visitor's IP. The counts measure actions, not unique visitors or cross-device
unique projects; use **Total count**, not **Unique users**, in insights.

Counts are solely for improving the service, not advertising, profiling,
individual decisions, or combining activity with account/customer records.
Google Ads stays behind its separate consent gate. The public privacy and
cookie notices describe the prospective policy change and opt-out controls.

## References and limits

Checked 11 December 2026:

- [ICO exceptions, including statistical purposes](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guidance-on-the-use-of-storage-and-access-technologies/what-are-the-exceptions/)
- [ICO storage/access technologies and server-side tags](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guidance-on-the-use-of-storage-and-access-technologies/what-are-storage-and-access-technologies/)
- [PostHog anonymous event capture](https://posthog.com/docs/product-analytics/capture-events)

The UK exception requires clear information, a simple/free objection, statistical
results only, a service-improvement purpose, and providers acting only to support
that purpose. Provider agreements, operational retention/transfer controls and
applicable non-UK rules remain the operator's responsibility. This technical
implementation is not a certification of complete regulatory compliance.

## Validation and publication

- Six focused analytics unit tests passed, including expiry, payload minimisation,
  immediate objections, network failure and unwritable preference storage.
- Three focused exported-app browser cases passed: non-UK consent/rejection and
  downloads; UK no-opt-in downloads and objections; successful validation/saving
  counted once, failed validation and reopening not counted. The browser requests
  contained no cookies or referrer, and only the fixed action payload.
- All 24 planner Worker checks and 29 website checks passed. Two stale Worker
  assertions were updated to preserve the privacy release's private account cache
  headers and exclusion of advertising hosts from the planner CSP.
- Final frontend lint/source usage (562 modules), TypeScript and production static
  build passed. All generated outputs remained in the external local workspace.
- Published website Worker version `e72a53b3-e823-43ea-976e-2ac5b24d8dcd` and planner
  Worker version `83e8c223-5bec-4d93-ab7d-97bda0efd2d9`. Railway did not need a change.
- Live policy returned 200 with aggregate mode for the UK verification request
  and private/no-store caching. Live privacy/cookies pages show the 11 December
  update and the sitemap records that content date. Asset versioning was advanced
  so previously cached preference controls do not keep the old policy.
- In a separate browser, the published planner showed the UK notice without an
  opt-in. A project-download interaction was dispatched. PostHog Activity then
  showed `floorplan_downloaded` with the shared aggregate identifier, no URL or
  browser library. One additional minimal generation relay verification returned
  204 and `floorplan_generated` appeared in Activity too. Verification actions
  are included in the day's totals; no historical actions were fabricated.
- Saved PostHog insight `cs5hYd06` as **Plans generated and downloaded — action
  totals**, with two Total count series, the last 30 days grouped daily, and a
  description explaining aggregate IDs, regional choices and verification counts.
  The two misleading Unique users series were removed from this report only;
  no source events or person data were deleted.
- Website source pushed to master as `fd0c71756fcb616aede2930d13566a0ba609d20c`.
