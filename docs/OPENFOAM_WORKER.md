# Climoptix OpenFOAM worker

## Deployment and access

The dedicated Railway service `climoptix-openfoam` is separate from the existing
preparation/commercial API. Its URL is
`https://climoptix-openfoam-production.up.railway.app`.
The planner forwards narrowly allowlisted `/climoptix/worker/*` routes through
its same-origin engineering proxy using `CFD_WORKER_ORIGIN`. Every worker route
except the minimal health endpoint requires a Supabase bearer token. The worker
verifies the token with Supabase and requires a confirmed email for every
account. The former `CFD_ALLOWED_EMAIL` allowlist no longer grants or restricts
access. Account tokens never enter URLs or localStorage.
No service-role key, billing secret or browser-supplied executable is required.

Climoptix is publicly discoverable in the Workspace menu. Signed-out users are
shown the existing account dialog with paid plan and email verification
requirements. Workbench content and the source-editor return link require
authenticated worker capabilities for the current account namespace.
Sign-out/account changes immediately remove access and return to Floorplan;
saved local simulations are preserved. Focus and periodic checks revalidate
access, failing closed on errors. Runtime acceptance is separate from access:
a verified paid account may open setup while execution is temporarily unavailable
or its completed-simulation allowance is exhausted.
Local Next.js uses the same worker through a scoped same-origin rewrite, with
an optional server-only `CFD_WORKER_ORIGIN` override. No browser email allowlist
or plan-preview setting grants access; server-verified identity and persistent
quota admission remain authoritative on every compute request.

Railway project: `45ec36d9-5b66-437c-a1b3-d85bdfb5a97f`.
Production: `e1e7e064-a93e-4c5d-8f96-fa21dcc00e2b`.
Worker service: `535fa69d-bd31-4595-bec3-b2a00c1f66b1`.
Persistent volume: `1b6af3cf-5607-47e7-8b75-294febbbfff2`, mounted at `/data`.

## Supported initial profile

- OpenCFD v2312 `simpleFoam`, steady isothermal SIMPLE.
- One- and two-processor laminar, kEpsilon and kOmegaSST adapters.
- Canonical room surfaces, full-open normal-flow devices and solid proxies.
- Generated background/snappy mesh, checked topology and measured quality limits.
- Canonical box/sphere/object, jet-neighbourhood and obstacle-wake refinements.
- Actual residual logs, boundary flux balance, probes, ASCII legacy VTK slices and
  an original native-case ZIP with source/configuration provenance and hashes.

Both processor counts are tested on service startup. All three serial models
must pass before execution is enabled. If any parallel case fails, capabilities
advertise one validated processor and explicitly explain the limitation; new
two-processor requests are rejected server-side, not silently run serially.
Previously accepted immutable submissions remain recoverable after a profile
downgrade. The Railway hard ceiling remains two CPU / 4 GB.
Thermal/CO2/comfort/age-of-air, transient solvers, porous sources, angled jets,
partial-open/discharge models, boundary layers, rotated background grids and
slab-void cases remain disabled. Unsupported requests return actionable errors.
This worker does not change deterministic fit/uncertainty decisions.

Source geometry remains in millimetres. The compiler converts once to solver
metres, without the renderer's coordinate transform. Native incompressible `p`
is kinematic pressure (m²/s²), not Pa; multiply by the recorded density when
converting to dynamic pressure. Absolute reference pressure is not added.
The convection selector controls momentum; turbulence equations use upwind.
Equation under-relaxation uses the requested factor; pressure uses the adapter's
fixed 0.3 factor. Snap search is normalized by the requested minimum cell size;
it is not a certified maximum physical displacement of the meshed surface.
The generated dictionaries in the native archive record these choices explicitly.

## Resource and persistence policy

The Railway replica is hard-capped at **2 vCPU and 4 GB RAM**. The initial
execution profile uses **one job with up to two processors**, with at most 4 GB requested memory,
15 minutes wall time, 500,000 checked cells and 1 GB case storage. Child memory,
CPU time, file size and descriptor/process counts are bounded. The queue is
single-runner/volume locked, with one active job per account, four queue slots,
20 submissions per account per day and a 3 GB admission threshold. Results
expire after the requested retention, at most three days. The volume can incur
storage charges even when there are no jobs.
After expiry, a small owner/submission digest tombstone remains, without source
payload or artifacts, so late retries cannot create another paid execution.

### Paid weekly allowance — 16 December 2026

PlannerBuild is free and unlimited without sign-in. Climoptix compute requires
an active Pro (internal key `studio`) or Climoptix Unlimited subscription with a verified
email. Standard paid plans include ten completed simulations per UTC calendar
week (Monday 00:00 to Monday 00:00), shared across all projects and devices.
Climoptix Unlimited has no simulation-count allowance or daily submission cap;
its price is agreed by quotation, not a zero-price self-service checkout. Both
policies allow up to 1,000,000 cells per simulation, one active job per account,
and the existing bounded shared queue, memory, CPU, execution-time and storage limits.

The worker calls the authenticated `climoptix_entitlement()` Supabase RPC with
the user's bearer token and publishable API key. No service key is needed.
The RPC accepts no owner or plan argument; it derives auth.uid(), checks the
active commercial plan, subscription status and expiry. Account lookup failures
fail closed. `CFD_TEST_ACCOUNT_EMAIL` no longer grants a free bypass.

SQLite's durable completion ledger charges only accepted run jobs reaching
Completed, exactly once. Mesh-only, unsuccessful and cancelled jobs do not
consume the allowance. Cleanup and browser edits do not erase usage. Admission
and duplicate-request lookup share a write transaction; retries recover the
same accepted job even when the allowance has since been exhausted. The UTC
reset time and authoritative remaining count are returned in capabilities.
Owner-authenticated retrieval/export of retained results remains available.

Apply `database/migrations/202612160001_free_plannerbuild_paid_climoptix.sql`
before deploying the matching worker/API/frontend. The migration adds the
quote-only catalogue plan and the owner-scoped entitlement RPC. Provision a
negotiated Unlimited contract only after commercial agreement by setting that
account's commercial subscription to `climoptix_unlimited`, active, with the
agreed period dates and no fixed-price Stripe subscription reference. Never
assign it from the browser or a contact request. Fixed-price checkout continues
to support Pro only. Retired Starter and former Pro subscriptions remain recognisable with their original prices and allowances; `listed=false` removes an offer from sale without disabling its existing entitlements. The 17 December consolidation retains the Studio key and £29.99 catalogue price for the renamed Pro offer.


### Paid-plan audit — 17 December 2026

The admission, completion ledger, catalogue/checkout, workspace access and
mesh-inspection paths were reviewed together. The audit fixes ensure that:

- Exhausting the ten-run allowance blocks compute only. Verified paid accounts
  may still submit mesh-only jobs; free accounts cannot submit either operation.
- The native mesh reader, browser metadata/section readers and local section
  worker all accept the one-million-cell plan bound. Existing byte, face, point
  and rendering-buffer safeguards remain independent resource limits.
- Final measured meshes satisfy both the requested cell budget and the service
  cap, including the quoted Unlimited plan.
- Cancellation and final completion share a write transaction. A cancellation
  that wins the race cannot subsequently enter the completion ledger, while a
  completed run remains final and charged exactly once.
- Current messages and the PlannerBuild landing page reflect the paid weekly
  policy and free unlimited local PlannerBuild. The obsolete tier-preview
  control was removed; it never changed server entitlements.

Verification: 189 focused backend tests, all 771 frontend unit tests, 25 edge
proxy tests and 11 browser scenarios passed. Type checking, lint/source-usage
checks, the production static export and touched Python lint checks also passed.
The browser scenarios use disposable identities and mocked account/worker
responses. No customer subscription, payment or production usage was changed;
these checks do not claim a live paid checkout or a million-cell numerical run.
No additional database migration is required for these audit fixes.

## Runtime acceptance and validation

Every service startup runs a trusted measured-room/device fixture through the
same preparation/compiler/execution path for all three advertised models with
both one and two processors:
blockMesh → surfaceFeatureExtract → snappyHexMesh → checkMesh → simpleFoam →
convergence/flux checks → ASCII slices/native artifacts. Capabilities remain
disabled until all cases pass. `/health` distinguishes HTTP health from
`executionReady`; a successful container deployment alone proves no CFD result.
Acceptance passed against the pinned real runtime on 24 October 2026.

Backend tests cover canonical units, resource/unsupported-feature rejection,
stale hashes, idempotency/conflicts, ownership, cancellation, restart recovery,
finite/bounded JSON, cursor ordering and artifact integrity. Browser tests cover
the HTTP adapter, live log graph, cancellation/reload, grouped lists, boundary
surface assignment, deselection, compact panels and responsive navigation.
Live anonymous and invalid-token requests were rejected. An end-to-end run using
the user's actual signed-in account still requires that user's authenticated
browser session; administrator acceptance does not impersonate it.

## Reliability updates, 25 October 2026

The API Dockerfile now installs the pinned `cfd` extra, which is required by the
diagnostic settings-ZIP endpoint as well as the separate solver worker. Exported
settings remain a diagnostic handoff, not a runnable case.

Definite HTTP 422 validation rejections release their immutable payload so a
corrected study can be prepared again. Ambiguous dispatches instead retain the
original payload/ID in a per-tab session journal scoped by authenticated worker
namespace and project. It survives workspace closure, account checks and reload;
no bearer credentials are stored. If retry storage cannot be saved, dispatch
fails before creating a job. Backend owner/submission deduplication stays the
authority; browser recovery does not bypass it.

The Monitor retries result retrieval with bounded backoff and an explicit retry
button. These are read-only GETs, never a new solve. Failed/cancelled jobs with
no native manifest are explained separately from a failed result download.

Protected log responses can now include bounded native probe/patch-flux telemetry.
The worker reads recent `postProcessing/probes/*/{U,p}` and
`postProcessing/flux_*/*/surfaceFieldValue.dat` rows, omitting incomplete/non-finite
samples and aligning all expected boundary patches on common iteration times.
The compiler records probe coordinates in mm and the requested balance tolerance;
the native case still converts probe coordinates once to metres. The UI shows
probe XYZ velocity (m/s), kinematic pressure (m²/s²), histories, measured flow
imbalance, final mesh/convergence metrics, and an explicit-unit CSV export.
No missing sample is interpolated or reported as zero. Live views retain at most
100 probes × 32 recent samples, 120 balance samples and 128 flow patches; full
native files remain in the archive. Legacy workers without telemetry remain
usable and explicitly say live probe/flux data is not supplied.

These changes require the updated API, worker and frontend when deployment is
authorized. Git publication is not a fresh real-OpenFOAM cloud solve. The previously
recorded native runtime acceptance remains evidence for the unchanged supported
serial solver profile; no new cloud job or manual worker/frontend deployment was
made for these fixes. Historical source/test counts and publication status can be retrieved with
`git show d5f3575:docs/CFD_WORKBENCH_ASSESSMENT.md`.
The updated startup fixture also requires actual readable probe U/p samples and
aligned native flux output for all three supported models before enabling runs.

## Deploying changes

Use `deployment/package-openfoam.ps1 -Deploy` from the repository root. It uploads
only tracked runtime inputs plus the explicit worker sources to the exact worker
service; it does not recursively upload a dirty checkout or touch the existing API.
The worker is CLI-upload deployed, not automatically redeployed by pushing `cfd`.
Its Docker/health settings are configured on that separate Railway service; the
root API's legacy `railway.json` must not override the worker's build.
The pinned OpenCFD image includes GPL-licensed software, as does the optional
Foamlib compiler dependency. Preserve upstream notices when distributing images.

Planner publishing follows `deployment/README.md` after a static build, lint,
typecheck, unit/project tests, proxy tests and browser audit. Do not overwrite
`frontend/out/` while a browser test is using it. Restore only Next's generated
`next-env.d.ts` imports to `.next/dev/types` after a production build.

Never print raw Railway config/variable dumps: shared secrets may be included.
Filter inside the command before returning output. A prior configuration dump
was reported to the user; recommended credential rotation remains separate from
this worker connection and must not unexpectedly disrupt existing services.


## Readiness and settings safeguards

Preparation is not evidence of a successful volume mesh or converged flow. The
readiness header distinguishes fresh geometry checks from worker settings that
block a run. Review details link to the affected settings, including diagnostics
without an individual object. Outdated findings are hidden while checks refresh;
definite local preflight rejections can be superseded by validated edits. Unknown
network dispatches keep their recovery journal and cannot be cleared as though
no job was submitted.

The preparation service and native compiler use `geometry/climoptix_mesh.py` for
the padded, rotated background grid. The hard budget includes this entire grid,
not just air volume divided by nominal cell volume. `backgroundCells` is an
exact pre-refinement count; final refined cells and memory remain estimates
until the native mesh is checked. Over-budget grids and invalid probes are
reported before submission, with a repair location.

A prescribed net flow with no pressure/opening path has no compatible steady
incompressible mass balance. Its preparation warning blocks solver submission
on both client and worker when relative mismatch exceeds 1e-6, independently of
the looser *measured result* acceptance tolerance. A sealed case without any airflow boundary is also rejected as an unsupported
native ventilation run, before the worker would wait for nonexistent flux telemetry.
Geometry preparation and mesh-only work remain available while the flow path is being designed. No flow
or geometry is silently corrected.

Missing snap settings now use 30 displacement iterations and a 50 mm search
parameter (two minimum-cell lengths for the default 25 mm minimum). Existing
explicit values are retained; unusually small saved search/iteration settings
raise a review warning. Search tolerance is a local-edge search factor after
conversion; it is not a certified maximum displacement. The OpenCFD snapping
controls are documented at https://doc.openfoam.com/2306/tools/pre-processing/mesh/generation/snappyhexmesh/snapping/.
Snapping and strict quality controls remain shared with the settings export.

Explicit slice counts from 1 to 250 survive parsing and duplication, matching
the backend contract; missing counts still default to 15. Duplication preserves
sampling choices. Explicit per-floor insulation choices, including Existing
Building (`null`), are not overwritten by the active shared scenario.

Regression coverage is in `tests/test_cfd_readiness.py`,
`frontend/tests/cfdReadiness.test.mts`, and
`frontend/tests/browser/cfdValidationRecovery.browser.mts`. Native acceptance in
`tests/test_openfoam_native.py` also covers non-grid-aligned rooms, level-1/2
refinement interfaces, offset ports, strong floor jets, triangular and rotated
rooms, and sloped roofs. Run it with explicit `CFD_RUN_NATIVE_TESTS=1` in the
supported Linux OpenCFD v2312 environment before releasing numerical changes.
All enabled models must still pass strict mesh, final initial-residual and
measured flux-conservation checks. Passing these fixtures does not guarantee a
steady solution for arbitrary geometry/forcing or establish mesh independence.


## Independent simulation results and convergence evidence

Creating a simulation adds independent input settings and never clears another
simulation's checked mesh, job journal or result planes. Individual and group
duplicates get new identifiers and no copied jobs/results. Removing a folder
keeps its simulations in Ungrouped; deleting simulations keeps the existing
Undo semantics and server retention. Restore defaults and Clean simulation
require confirmation and clear only the explicitly selected simulation. Clean
permanently deletes its retained worker artifacts; ordinary creation does not
call the worker deletion endpoint. Loaded planes are removed by study ID.

Steady acceptance uses each field's first initial residual in the final outer
iteration, including turbulence fields when enabled. Final linear-equation
residuals are separate evidence, never a substitute for that criterion. The
Monitor labels this outcome Not converged, shows both measures side by side,
and draws the submitted target on initial-residual graphs only. Non-finite or
negative final residual evidence is rejected. Strong-jet laminar cases have an
explicit action to review/switch to the k-epsilon ventilation model; saved
laminar choices are never silently changed or accepted by relaxing tolerance.

Persistence/disclosure/menu regressions are covered by
`frontend/tests/browser/cfdSimulationPersistence.browser.mts`. Residual evidence
and the reviewed model change are exercised by `cfdResults.browser.mts`; the
reported laminar plateau is preserved as a small numerical fixture in
`tests/test_openfoam_worker.py`, without retaining the user's full log.
