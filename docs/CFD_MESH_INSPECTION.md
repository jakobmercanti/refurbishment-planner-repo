# CFD mesh inspection

Results → Mesh inspects the final checked OpenFOAM volume mesh in the existing central viewport. The green Mesh badge in each simulation row opens this tab; incomplete badges remain disabled. Inspection never submits a job. This Results location follows the user's request and supersedes the original feature prompt's Solver → Mesh placement.

## Data and geometry

`openfoam_runtime.py` publishes an atomic `mesh-inspection.json` after the existing `checkMesh` gate, before solving. Inspection publication cannot fail an otherwise successful mesh or solve. Retained older cases recover from their result manifest. Raw `constant/polyMesh/{points,faces,owner,neighbour,boundary}` and the proof follow the existing worker volume and job retention policy; the proof is also included in native-case downloads.

`cfd_mesh_inspection.py` checks project/account ownership, expiry, immutable input fingerprints, source checksum, addressing, bounds, patch coverage and measured cell count. Metadata, full boundary geometry and sections have separate authenticated endpoints, also allowlisted by the production proxy. Inspection caches never bypass these checks.

The binary CMI1 adapter consists of an eight-byte magic/header-length prefix, padded versioned JSON metadata, Float64 XYZ points in millimetres, and Uint32 triangle/edge indices. Native solver metres are normalized to millimetres in the adapter. `CFDMeshScene` alone converts to scene metres, using the existing `(X,Z,-Y)` convention.

Full display shows actual boundary polygons and their original edges. Section Only intersects the faces of actual owner/neighbour volume cells. Cached face intervals select candidates. Convex source triangles/quads use batched intersections; concave faces use constrained triangulation. Closed cell-cut loops are filled and triangulated, with a GEOS fallback for complex coincidences. Nested loops preserve holes and disconnected sections. Rounded coordinate keys and canonical polygon deduplication avoid duplicate coincident faces. There is no synthetic grid, architectural surface substitution or result-plane dependency.

## View lifecycle

`useCFDMeshInspection` binds the selected study, project, worker and submitted input revision. A pending solver run can fall back to its earlier matching checked mesh. A retained checked mesh from an earlier setup remains inspectable in isolation with an explicit label; it is never represented as the mesh for later edits. Expiry and unsupported data fail closed with guidance.

Inspection scopes the normal scene under one invisible parent and separately suppresses HTML probe labels, result overlays, legends and editing controls. Existing scene components and their preferences stay mounted. Hidden objects cannot intercept picking. The camera snapshot retains position, quaternion, up vector, zoom, target and clipping distances. An in-flight Bounds fit is stopped. Section movement changes geometry without refitting the camera.

Exit, Escape, tab/window closure, source/project changes, request failures and rendering errors release the temporary mode and restore the previous camera and normal scene. Rendering errors have a local guard. Geometry buffers are disposed when replaced/unmounted; client view buffers are cleared on exit. This code does not update project documents, solver inputs, mesh parameters, HVAC objects or saved viewer preferences.

Section requests debounce for 100 ms, abort obsolete HTTP requests and reject late responses by identity. The proxy forwards inspection cancellation. The worker checks disconnects and cooperatively stops obsolete section work. Connectivity has a one-mesh LRU; client and worker geometry caches each retain at most 12 responses / 64 MiB, keyed by mesh checksum and physical section. Equal mesh content can share derived buffers across authorized cases.

## Engineering audit, 18 November 2026

Acceptance mapping:

- A — No mesh/progress/failure/stale/domain states: hook readiness gates and panel disabled actions. Only the completed badge opens the Mesh tab; frontend regression also covers queued Run with an already checked mesh.
- B — Native provenance and geometry: worker API tests cover account/project boundaries, immutable configuration, real counts, pre-solve availability and recovery after an interrupted worker. A disposable native case ran blockMesh, surfaceFeatureExtract, snappyHexMesh and `checkMesh -allGeometry -allTopology`; the final result was `Mesh OK`.
- C — Display modes: solid, boundary edges, transparency and full-opacity reset exercised in the browser with that 16,000-cell native mesh. Resource ownership/disposal reviewed in the renderer.
- D/E — Axes, units and true sections: deterministic tests cover all X/Y/Z directions of a 2×2×2 grid, interior/boundary/coincident planes, tetrahedra, a concave prism, a one-micrometre sliver, nested holes, empty sections and invalid addressing. Node tests verify `(X,Z,-Y)` conversion and exact camera/projection restoration.
- F — Races/resources: identity checks, abort cleanup and bounded caches reviewed; cancellation is tested in the section service, HTTP disconnect handling and proxy. Geometry decoder tests reject wrong mesh/axis, truncation, non-finite coordinates and invalid indices. Legacy manifest recovery and changed-source rejection are tested against a populated geometry cache.
- G/H — Geometry/read-only boundaries: native pipeline output and concave/holed fixtures exercise actual topology. API tests compare retained files before/after requests. Source transforms are independent of floorplan/screen axes. No separate multi-floor browser fixture was exercised.
- I — Browser controls and resize: the green badge, Mesh tab, Inspect, display modes, opacity reset, Section Only, X/Y/Z selection, numeric metres, next/center/reset controls were exercised. Read-only DOM measurements at 1024×800 and 360×800 found no horizontal overflow or clipped controls. Existing theme tokens and focus/disabled styles are reused.
- J — Bounds/performance: see measurements below. Large topology processing stays on the worker, outside the browser main thread.

Defects fixed during the audit: empty single-cell neighbour lists; nested-hole containment; repeat triangulation cost; optional inspection data blocking successful solves; invisible objects intercepting result picks; unsynchronized opacity display; retained CPU buffers after tab exit; interrupted camera fitting; render-error recovery; and missing cancellation through the proxy.

Commands and observed results:

```text
./dev.ps1 test tests/test_cfd_mesh_inspection.py tests/test_openfoam_worker.py -q
51 passed (one existing Starlette/httpx deprecation warning)

cd frontend
pnpm exec tsx --require ./tests/css-register.cjs --test tests/cfdMeshInspection.test.mts tests/railwayCFDWorker.test.ts
6 passed
node --test ../deployment/cfd-worker-proxy.test.mjs
6 passed
pnpm exec tsc --noEmit --incremental false
passed
pnpm lint
passed, including source-usage check

uv run ruff check backend/app/cfd_mesh_inspection.py backend/app/openfoam_runtime.py tests/test_cfd_mesh_inspection.py
passed
```

FastAPI tests required execution outside the Windows sandbox because its loopback socket-pair creation was blocked. Temporary audit scripts, fixture UI and native cases were kept out of the commit.

## Initial visual audit and remaining verification

The browser visibly rendered the native boundary mesh, transparent mesh and filled internal sections with cell partitions. Entering inspection removed the architectural scene, probe marker, normal viewer controls and legends. Functional measurements confirmed the SI position controls and responsive widths above.

Screenshot capture later timed out after viewport changes. Computer Use then stopped because it could not establish the current browser URL confidently. No screenshot artifact is claimed. Live exit/restoration, dark-theme rendering and touch interaction could not be completed in that browser pass. Exact camera restoration is covered by the automated Three.js test; full normal-scene restoration has been reviewed in code.

To finish those visual checks manually: load a checked mesh with building/results/probes already visible; record the current camera; inspect and orbit the mesh; exit and compare the camera and all layers; repeat by leaving the Mesh tab and closing setup. Repeat at narrow width and in dark theme, including an aborted request and worker error. These checks do not require a new CFD solve.

## Follow-up polish audit, 18 November 2026

This follow-up follows the user's instruction not to run tests. The test counts above belong to the initial implementation; no tests, benchmarks, mesh generation or solver runs were repeated. Frontend lint and TypeScript are the static validation for this change.

The panel now follows the other workbench menus: compact spacing, equal-width aligned actions, smaller regular-weight number/select text, two-column fields with a narrow single-column layout, and explicit help for every collapsible section. Readiness and errors stay brief; worker details, units, limits and restoration guidance are in `?`. Without real metadata, the panel has only its readiness card and Mesh setup action, with no invented section coordinate. The Results tab has no redundant outer card. Interactive Mesh phase badges retain the same rectangular size and semantic colours as Run/Post, even under the global button theme.

Progress polling no longer reloads an unchanged mesh source. A section update retains only the previous cut on the same mesh and axis, and states its actual displayed coordinate until the replacement arrives. Changes and exits abort pending requests immediately. Failed requests exit inspection explicitly; changing a control cannot silently reactivate it. Camera fitting/restoration flushes pending OrbitControls motion before applying the retained pose. Mesh materials use the current theme colours so edges remain visible in dark mode.

Manual browser review used the actual panel, hook, floating toolbar and central viewer with the existing 16,000-cell native mesh served by a temporary loopback-only preview. It covered solid/transparent display, full-opacity reset, section axis and movement, numeric bounds errors, help content, 720/360-pixel panel widths, dark/light materials, orbit then exit, leaving the tab, and an unavailable geometry request followed by explicit recovery. The normal building view, controls and legend returned after exit and failure. DOM measurements showed no horizontal overflow at the narrow width; paired controls had equal widths/aligned bottoms, and number/select fields used the same regular font. Desktop screenshots were saved locally, resolving the initial capture limitation above. The preview route/helper were removed/stopped before committing.

The live workbench was also reviewed at Results → Mesh with no checked job: it shows the concise empty state, preserves the normal building/probe view, and Mesh setup opens Solver → Mesh without submitting anything. This follow-up did not exercise a new authenticated production mesh, touch interaction or a separate multi-floor fixture. It does not claim new automated regression coverage.

## Retained-job compatibility, 20 November 2026

Completed jobs from workers without the mesh-inspection endpoints can now use their authenticated, SHA-256-verified native-case download. The local engineering service reads only `result.json` and the five final polyMesh files, verifies the submitted hashes and checked cell count, and reuses the existing volume parser and section algorithm. It executes no archive content. Uploads are limited to 32 MiB compressed / 192 MiB selected source; opaque temporary handles expire after ten minutes, with at most two parsed meshes and one computation at a time. Obsolete section calculations cooperate with disconnect cancellation. Cloud account/project checks remain in the authenticated download path; the temporary local handle does not create a new cloud mesh or job. Direct worker inspection remains the preferred path.

The reported job's downloaded archive was inspected directly: 108,240 checked cells, 332,518 faces and 116,200 points. The repaired local API loaded that archive and returned a Z section with 4,688 intersected cells. No tests, solver jobs or remeshing were run. The local backend was restarted to expose the compatibility route. Browser inspection established the earlier-setup gate and retained native artifact; subsequent browser verification was unavailable after Computer Use stopped because it could not verify the browser URL.

Related workbench changes move Monitor to Results, rename the Solver Run tab to Compute, move OpenFOAM import/export to Resources & retention, and place probe actions beside their names above the coordinates. Settings import reads validated `scenario.json` from a Climoptix settings ZIP, retains the current simulation/domain/shared HVAC identity and never executes raw dictionaries. Thermal activation and restoring active defaults now persist editable London reference inputs, including coordinates and Europe/London timezone. These feed the existing thermal calculation/export path; they do not add an energy solver to the isothermal native worker. Assumed weather/elevation remain labelled as assumptions.

## Measured performance and supported limits

Local Windows/Python timings, without network latency:

- Native checked mesh: 16,000 cells, 50,000 faces, 18,081 points. Parse/index: 0.20 s. Fresh X/Y/Z sections: 0.23 / 0.44 / 0.45 s, with 400 / 800 / 800 intersected cells and 73–145 kB response buffers. Repeating an authenticated section request: 0.009 s after a 0.46 s cold request.
- Structured comparison mesh: 97,336 cells, 298,356 faces, 103,823 points. Parse/index: 1.53 s. Fresh sections: 1.15–1.22 s for 2,116 cells, about 379 kB. Python allocation tracing during parsing peaked at approximately 130 MiB; this is not total process/GPU memory. Large fresh sections are not claimed to be frame-rate updates.

Detailed source input is limited to 192 MiB, 1,000,000 cells, 4,000,000 faces and 2,000,000 points. Binary geometry responses are limited to 48 MiB, 1,000,000 triangles and 2,000,000 edges. Oversized detailed boundaries offer section inspection instead of silently decimating.

Supported: native ASCII single-fluid/default-region polyMesh, arbitrary polygonal faces, tetrahedral/polyhedral cells, disconnected fluid parts, concave sections and holes. Warped faces use a consistent piecewise-linear triangulation through source vertices. Self-intersecting/degenerate faces are unsupported. Binary/compressed polyMesh needs ASCII conversion; a VTK result plane is never accepted as proof of a volume mesh. There is no new mesh importer or multi-material/conjugate region loader. Transparency uses standard approximate WebGL depth sorting. Connectivity is reparsed after a worker restart; no permanent duplicate of the volume mesh is created for inspection.

## Native mesh checks and refinement interfaces

The November 30 supplied log contained 15,526 cells and one extended finding:
50 concave cells under the face-plane check. Topology, positive volumes, face
pyramids/tets, non-orthogonality, skewness and the other reported checks passed.
An extended shape finding alone was previously treated as a failed mesh.

Native acceptance now requires `checkMesh -allTopology -meshQuality` to report
success against the generated `system/meshQualityDict`, followed by all measured
study limits and exact expected patch coverage. Reused meshes undergo these
checks again. `checkMesh -allGeometry -allTopology -meshQuality` then retains the
extended diagnostics. Only a complete report containing exactly one failure,
exactly the named face-plane concavity finding, and a matching cell count may
be advisory. Mixed findings, unknown findings, invalid counts, truncated reports,
nonzero utility exits and every strict quality failure remain blocking.

The result/proof retains the concave-cell count, extended-check outcome and
warning text. Mesh inspection and Monitor display these warnings; they are not
silently discarded. Solver convergence and conservation gates are unchanged.
This policy does not certify mesh independence or the accuracy of a solution.

Native cases and downloadable settings share the same snapping/quality control
builders, including internal refinement-interface smoothing. The original
snapping, non-orthogonality, skewness, volume and other quality thresholds are
retained. The upstream distinction between extended and solver quality checks
is documented in the [OpenFOAM checkMesh reference](https://api.openfoam.com/2306/checkMesh_8C.html).

Regression cases cover isolated concavity, failed strict metrics, missing
patches, additional/unknown failures, mismatched counts and incomplete reports.
The mandatory startup acceptance also includes a mesh-only central refinement
box and verifies native coarse and fine cell counts, so an ignored region cannot
pass as a successful reproduction. These checks were added without executing
tests or native jobs. The separate CLI-uploaded
worker requires deployment; a Git push alone does not update it. Its mandatory
startup acceptance fixtures also execute native solves, so deployment must respect
the user's current test-execution constraint.

### November 30 follow-up: native regression and release readiness

The second supplied failure log still used the old single command
`checkMesh -allGeometry -allTopology`, without the new strict configured-quality
stage. The separate worker had not yet been deployed. Test execution and the
native deployment checks were subsequently authorized.

Five opt-in native regression tests passed under the installed OpenCFD 2312
runtime. Four synthetic rooms use the reported non-grid-aligned room bounds,
200/50/400 mm base/min/max settings and a 500,000-cell budget, covering no box,
a central box, an offset box and a two-level offset box. They are not a
reconstruction of the user's full project. All four passed both native checks
with zero concave cells: 13,776–28,840 cells, maximum non-orthogonality below
17.264 degrees and maximum skewness below 0.294. The other test runs the actual
startup acceptance: an internal coarse/fine box plus native solves and measured
telemetry for laminar, k-epsilon and k-omega SST on one and two processors.

The exported native and downloadable dictionaries are also parsed and compared
in regression coverage, including snapping, quality thresholds, refinement
coordinates in metres and levels. Existing sampling tests now specify their
intended counts rather than depending on a changed UI default. Startup mocks
retain the required coarse/fine evidence and the existing telemetry/CPU gates.

Worker `/health` now returns HTTP 503 until native acceptance succeeds, and HTTP
200 only after it passes. Its public `meshCheckPolicy: native-quality-v2` marker
lets deployment verification distinguish this pipeline from the old worker;
neither health response exposes user data.

Release `9154de2` was uploaded to the existing worker as Railway deployment
`e24a562b-036f-4cc5-94c3-7f3345f2fcf7`. Its pinned cloud runtime passed central
refinement, all three serial and all three two-processor solver/telemetry
acceptance cases. The public health endpoint subsequently returned HTTP 200,
`meshCheckPolicy: native-quality-v2`, `executionReady: true` and
`validatedProcessors: 2`. The targeted Python regression selection passed
253 tests; the separate local OpenCFD selection passed five native tests.
Ruff and whitespace checks passed. The uploaded runtime source hashes matched
the committed release. Existing failed jobs retain their historical logs;
rerunning Mesh creates a fresh execution under the deployed policy.

## Mesh display, residual layout and steady-solver audit

The follow-up run log supplied for this audit is exactly 1 MiB and ends halfway
through iteration 875. It cannot establish the completed run's final residuals.
It does show a laminar solve with a 0.005 m3/s wall supply and a 0.05 m3/s floor
supply, balanced by a pressure outlet. The earlier native-case download contains
the same inlet patch names and flow rates. Good instantaneous flow balance does
not establish steady convergence.

New and restored ventilation defaults now use k-epsilon consistently with the
existing schema default. Existing explicit laminar selections are preserved.
Steady advection uses OpenFOAM's bounded formulation for the selected momentum
scheme and the turbulence equations. Residual targets, iteration/resource limits
and conservation tolerances are unchanged. See the upstream
[simpleFoam guidance](https://doc.openfoam.com/2312/tools/processing/solvers/rtm/incompressible/simpleFoam/)
and [initial-residual termination controls](https://doc.openfoam.com/2212/tools/processing/numerics/solvers/case-termination/).

A synthetic room with the reported dimensions, local refinement, two wall vents
and the stronger floor jet converged in 345 iterations. All active initial
residuals were below 1e-4; measured relative flow imbalance was approximately
1.79e-8. This is not a reconstruction of the complete user project. A further
multi-inlet case is now mandatory in worker startup acceptance, alongside the
existing coarse/fine mesh and serial/parallel turbulence-model checks. The
opt-in native suite passed six tests, including those complete native pipelines.

Preflight now flags nominally under-resolved openings and laminar inlet Reynolds
numbers of at least 4000 for model review. This is advisory screening, not a
universal transition criterion or a mesh-independence claim. Monitor preserves
the actual final iteration, model, missing residual fields, fields above target
and exhausted-budget status, with a link to Physics. Older retained manifests
use their existing model and residual data when the newer diagnostics are absent.
Non-finite or negative native residuals are rejected. Pressure corrections cannot
substitute their reduced residual for the first outer pressure residual.

The log download action reads the owner's complete bounded server log at click
time rather than the currently loaded browser prefix. Tests cover logs larger
than 1 MiB, final-tail retention, ownership isolation, the 8 MiB ceiling and
rejection of an old worker's JSON response. Live polling remains incremental.

Boundary edges now uses a depth-only face pass to hide occluded rear edges;
Transparent shows translucent faces and lighter through-mesh edges. Returning
from Full opacity to Transparent restores 35 percent opacity. Residual plots use
the available width and responsive columns, with measured SVG dimensions rather
than stretching text. Browser regressions cover one, two and four plots and the
actual renderer material states for both mesh modes.

The targeted audit passed 263 Python tests, 20 frontend worker/mesh/telemetry
tests, 19 project integration tests, three focused browser tests and 15 CFD/auth
proxy tests. The initial broad frontend unit run passed
746 of 750 tests; all four failures were reproduced in an isolated copy of the
unchanged release: progress-label copy, thermal-handoff fingerprint expectations,
legacy sampling-count expectations and explicit insulation-selection behavior.
The broader deployment test selection passed 34 of 36; the two remaining tests
expect the old cache-header spelling and former third-party CSP allowlist.
These unrelated baseline failures remain outstanding and are not hidden by the
focused release checks. A legacy recovery browser test also still expects a Run
button before the current Mesh-first workflow; the new focused browser test
independently verifies full-log download from a partially loaded failed run and
its historical-model diagnostic link to Physics. Native CFD, current browser-layout/material checks,
lint, type checking and the production build are separate release evidence.

The additional native regression with offset ports on the Y-normal walls also
passed, converging in 375 iterations at the same 1e-4 target with relative flow
imbalance approximately 9.29e-9. It keeps the same stronger floor jet and adds
orientation/placement coverage without weakening acceptance.

Runtime release `80e3b2d` was published to the existing worker as deployment
`a8f82b51-c15e-49d8-afee-0c86a8f5d9d4` and to the original API as deployment
`34d0ee97-a215-4727-9807-30df6adbe5c8`. The cancelled replacement API remains
untouched. The worker's cloud startup passed the new multiple-inlet solve as
well as all existing serial/parallel checks; public health reports
`solverPolicy: steady-bounded-rans-v1`, ready with two validated processors.
Forty-two additional original-API route/default/deployment tests passed. Live
stateless API checks verified k-epsilon defaults, valid preparation, settings
ZIP export, rejection of non-finite input and private/mutation route protection.

The matching planner assets were published as Cloudflare version
`75b26055-973a-4de9-bc13-d127cd100aca`. Public planner verification returned
HTTP 200, all 28 current initial asset references, and a JavaScript SHA-256
identical to the tested local build. This verifies deployment independently of
Git publication. Existing studies are deliberately not migrated: a previously
saved laminar jet case can select k-epsilon in Physics and rerun while keeping
its vents and refinement settings.

## 5 December 2026: disclosure frames and saved laminar defaults

The supplied `e6617439-f8f4-4e5b-95c4-14112d5a1351.log` is complete
(2,371,497 bytes). Both native topology/solver-quality and extended geometry
checks report `Mesh OK` for 15,526 cells. The solve explicitly selects laminar
Stokes flow and exhausts 2,000 iterations. At the last outer iteration, the
first pressure residual is 0.01464021424 and velocity residuals are about
0.0022–0.0029. Later pressure-correction residuals and the good net flow balance
do not make this a converged steady solution. Its three ports carry 0.005 and
0.05 m³/s into the room and approximately 0.055 m³/s out.

Changing new-study defaults in the preceding release did not change stored
laminar studies. Physics and failed-job Monitor now offer **Use k-epsilon
ventilation model**. This changes only the model and its obsolete description,
invalidates validation and goes through the normal saved-project/change and
preparation paths. It preserves explicit numerical settings, mesh regions,
vents, boundary conditions and outputs. It does not silently rerun a paid job
or alter an explicitly chosen model on project load. The Monitor action is
available only for a terminal job and a currently laminar steady study.

The bare Python and TypeScript numerical defaults now agree with New/Restore
defaults: k-epsilon, bounded upwind, 2,000 maximum iterations and a 1e-4 outer
residual target. Explicit stored targets remain unchanged. Restore defaults
also protects against an older preparation API reinstating laminar/old
iteration settings. The tests verify that the model-only upgrade persists
after reopening and does not replace the user's mesh or port configuration.

The border defect was selector scope: old rules framed disclosures under
`.cfx-inspector` and selected direct children, missing moved Monitor sections
and nested telemetry. A common CFD disclosure rule now supplies the outer
border, radius and minimum width in open and closed states. Row action menus
retain their own button framing. The nested online-results section also gets
the same separation as its sibling Monitor sections.

Browser verification covers all main phases, enabled solar controls, view
properties, equipment and boundary editors, and nested Monitor disclosures.
Monitor frames and separation were checked at 390, 1,440 and 2,000 px in light
and dark themes, with open and closed disclosures; screenshots were inspected.

Validation:

- 263 backend CFD regressions and 37 API/deployment tests passed.
- All nine opt-in OpenCFD 2312 native regressions passed, including central
  refinement, both wall-port orientations, CPU 1/2 runtime acceptance and
  freshly restored defaults. Restored defaults converged in 393 iterations;
  adding the stronger floor jet converged in 517, with relative imbalance
  approximately 8.67e-9. Acceptance thresholds were not weakened.
- An additional offline replay used the actual boundary STL and three inlet/
  outlet flow rates from the previously supplied native archive. The current
  exporter remeshed that surface at 200 mm: 13,776 cells, both mesh checks
  passed, maximum non-orthogonality 25.23°, maximum skewness 0.332. K-epsilon
  converged in 307 iterations at 1e-4, relative imbalance 8.40e-9. Inlet
  turbulence uses current defaults; this is an archive-surface replay, not a
  reconstruction of the complete saved project or the exact 15,526-cell job.
- A separate replay keeping the older 108,240-cell archive mesh passed both
  mesh checks but exceeded the local 600-second diagnostic solve limit.
  Convergence of that retained fine mesh is unverified; it is not counted as
  a passing solve. This does not replace or weaken the worker's resource,
  residual, conservation or mesh-quality gates.
- 22 focused frontend unit tests and four focused browser regressions passed;
  the extended disclosure/editor audit also passed separately.
- Frontend lint, type checking, production export, Python lint and whitespace
  checks passed. The full frontend suite reported 749 passed and the same
  four previously documented failures (progress text, thermal handoff snapshot,
  legacy slice count and shared insulation selection), with no new failures.

Private logs, native case data and screenshots remain in ignored local audit
storage; they are not published to Git or uploaded with application bundles.

Runtime release `fe58e5c` was deployed to the existing worker as
`5a096c95-6996-476d-b213-94316044ebc5` and the original API as
`9d304ab5-87ba-46c5-8daa-bb772fec2f02`; both report successful deployment.
The cloud worker passed serial native acceptance, including the multiple-inlet
solve. Two-CPU MPI startup failed on this host with a PMIx progress-thread error,
so its public health correctly reports `executionReady: true` and
`validatedProcessors: 1`. Two-CPU execution remains unverified on that deployed
host; local serial/parallel native regressions passed. Default cases use one
CPU. No solver acceptance threshold or startup gate was bypassed.

The original API passed the stateless live release check, including current
default numerical values, geometry preparation, settings ZIP, thermal-envelope
preparation and private-route/non-finite-input protections. Runtime bundle
hashes matched the committed model, defaults, exporter and runtime sources.
The cancelled replacement API was not deployed.

Cloudflare planner version `c0e21558-4df2-4145-9b2c-945193eab1f6` serves the
matching production export. Public verification returned HTTP 200 and all 28
current initial asset references. The page JavaScript and both changed CSS
files have SHA-256 hashes identical to the tested export. A final browser check
also passed with the actual setup window maximized at all three audited widths,
matching the reported full-width Monitor reproduction.
