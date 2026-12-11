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
The initial rollout used the UK PECR statistical-purposes exception for requests
Cloudflare identifies as GB. The international extension adds US, CA, AU and NZ
for the same strictly non-identifying service-improvement counter. That extension
relies on the distinction between non-identifying statistics and personal
information, not on applying the UK exception abroad or a general exemption for
tracking. Other/unknown requests, and failed policy lookups, require explicit
consent. A caller-supplied country header cannot enable aggregate mode.
Country is used transiently for this decision and is neither persisted
nor included in events. It is not a definitive test of legal jurisdiction.

A visible, non-blocking notice explains the purpose and offers a free one-click
objection. Existing objections, including legacy refusals, remain effective.
Settings and public privacy controls allow later changes. Consent where needed
expires after 180 days. Default aggregate counting creates no analytics identifier,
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
- [California privacy statute: personal information, de-identification and exemptions](https://cppa.ca.gov/regulations/pdf/ccpa_statute.pdf)
- [Colorado privacy rules: personal data and de-identified data](https://www.coloradosos.gov/CCR/GenerateRulePdf.do?ruleVersionId=11819)
- [Canadian OPC: anonymous information is outside personal information only if it cannot identify someone](https://www.priv.gc.ca/en/privacy-topics/privacy-laws-in-canada/02_05_d_15/)
- [Australian OAIC: de-identification and the Privacy Act](https://www.oaic.gov.au/privacy/privacy-guidance-for-organisations-and-government-agencies/handling-personal-information/de-identification-and-the-privacy-act)
- [New Zealand Privacy Act 2020: interpretation of personal information](https://www.legislation.govt.nz/act/public/2020/0031/latest/LMS23352.html)
- [PostHog anonymous event capture](https://posthog.com/docs/product-analytics/capture-events)

The UK exception requires clear information, a simple/free objection, statistical
results only, a service-improvement purpose, and providers acting only to support
that purpose. Provider agreements, operational retention/transfer controls and
applicable non-UK rules remain the operator's responsibility. This technical
implementation is not a certification of complete regulatory compliance.

The reviewed non-UK rollout assumes the fixed payload remains non-identifying:
no device/session IDs, browser or network attributes, account/project keys,
location or free text; no joins with server logs or customer records; no attempt
to re-identify; and no advertising or profiling. Events are created without
identifying fields, rather than collecting personal records and merely hashing
their identifiers. Provider processing must remain limited to this purpose.
Country is an approximate deployment gate, not a legal-residence determination.
Canada's federal/provincial scope and US state privacy rules still apply to any
separate personal-data processing elsewhere in the service. These sources support
the limited counter design, not a blanket legal conclusion for every analytics
product. EU/EEA and other unreviewed countries remain consent-gated; local
audience-measurement exemptions have conditions not verified for this deployment.

## Initial UK rollout: validation and publication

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

## International extension: validation and publication

- Added US, CA, AU and NZ to the central Worker allowlist; GB remains enabled.
  All other/unknown values still require consent. Policy responses expose only
  the mode and remain private/no-store. The action payload and backend relay
  are unchanged; no country is added to analytics.
- All 24 Worker checks passed, including each reviewed country, unreviewed
  European/other countries, invalid/unknown values and a forged country header.
- Six analytics unit checks and three exported-app browser cases passed. They
  cover no-opt-in events, immediate/legacy objections, consent-only events,
  request minimisation, successful generation counted once, and failed
  validation/reopening not counted. Browser cases mock the edge policy; they
  do not represent live traffic from five geographically separate locations.
- Final frontend lint/source usage (562 modules), TypeScript and production
  static build passed. All 29 website checks passed after correcting old
  consent-only wording in the privacy notice. Asset revision advanced to
  `aggregate-regions-20261211-v2`.
- Updated the saved PostHog insight description with the five-country scope,
  leaving the user's current time-range/chart selection intact. No extra
  synthetic analytics events were sent for this regional-policy change.
- Published website Worker version `b2780531-7d27-4521-ab3a-7f37526779eb` first,
  verified its international notice, then published planner Worker version
  `ccffde01-08a1-4e67-b8d5-d776aa038224`. Railway was unchanged.
- Live policy returned 200 with exactly `{"mode":"aggregate"}` for the
  verification request and `Cache-Control: no-store, private`. Live privacy and
  cookies pages both contain the country list and new asset revision, without
  the outdated unconditional consent-only statement.
- Website source pushed to master as `67cb6b86b22b7731748ef4c2745553631e7da2ab`.
