import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CFDWorkbenchStatus } from "../components/CFDWorkbenchStatus";
import { ClimoptixReview } from "../components/ClimoptixReview";
import { cfdScenarioSchema, duplicateCFDScenario, newCFDScenario } from "../lib/climoptixDocument";
import { backgroundCellCount } from "../lib/climoptixWorkflow";
import { parseCFDReport } from "../lib/climoptixReport";
import { railwayCFDWorker, type WorkerCapabilities } from "../lib/railwayCFDWorker";
import { CFDValidationError, prepareWorkerSubmission } from "../lib/climoptixJobs";
import { preparationRequestBody } from "../lib/climoptix";
import { cfdProject, realPreparation } from "./climoptixFixtures";

const project = cfdProject(), scenario = project.cfdScenarios![0], revision = "a".repeat(64);
const report = realPreparation(JSON.parse(preparationRequestBody(project, scenario, revision)));
const limits: WorkerCapabilities["limits"] = { cpu: 1, memoryGb: 4, wallTimeMinutes: 15, storageGb: 1, retentionDays: 3, maxCells: 500000, concurrentJobs: 1 };
const worker = railwayCFDWorker("unused", { connected:true,planAccess:true, mesh: true, run: true, namespace: crypto.randomUUID(), reason: "", limits });

test("explicit small sampling requests survive imports, duplication and real preparation", () => {
  for (const count of [1, 2, 3, 9, 15, 250]) {
    const input = structuredClone(scenario);
    input.postProcessing = { ...input.postProcessing, x: { enabled: true, count }, y: { enabled: false, count: 1 }, z: { enabled: false, count: 1 } };
    const parsed = cfdScenarioSchema.parse(input);
    assert.equal(parsed.postProcessing.x.count, count);
    assert.equal(duplicateCFDScenario(parsed).postProcessing.x.count, count);
    const body = JSON.parse(preparationRequestBody(project, parsed, revision));
    assert.equal(body.scenario.postProcessing.x.count, count);
    assert.equal(realPreparation(body).validation.errors, report.validation.errors);
  }
  const defaults = newCFDScenario(project.projectId);
  assert.equal(defaults.postProcessing.z.count, 15);
  assert.equal(defaults.mesh.snapIterations, 30);
  assert.equal(defaults.mesh.snapToleranceMm / defaults.mesh.minCellMm, 2);
  const explicit = cfdScenarioSchema.parse({ ...defaults, mesh: { ...defaults.mesh, snapIterations: 7, snapToleranceMm: 3 } });
  assert.equal(explicit.mesh.snapIterations, 7);
  assert.equal(explicit.mesh.snapToleranceMm, 3);
});

test("padded cell counts agree between browser prediction and authoritative preparation", () => {
  assert.equal(report.meshRecipe.estimate.backgroundCells, backgroundCellCount(report.domain.boundsMm!, scenario.mesh));
});

test("impossible fixed flows block a native run before dispatch while a mesh-only request remains available", () => {
  const input = structuredClone(report);
  input.flowBalance = { supplyM3S: .005, extractM3S: .00499, pressurePath: false };
  // The synthetic fixed-flow inlet is sufficient to exercise the separate imbalance gate.
  input.patches[0].kind = "supply";
  assert.match(worker.reportIssue(input, "run")!, /Fixed supply and extract flows cannot balance/);
  assert.doesNotMatch(worker.reportIssue(input, "mesh") ?? "", /Fixed supply and extract flows/);
  input.flowBalance.extractM3S = .005;
  assert.doesNotMatch(worker.reportIssue(input, "run") ?? "", /Fixed supply and extract flows/);
  input.flowBalance.extractM3S = 0;
  input.flowBalance.pressurePath = true;
  assert.doesNotMatch(worker.reportIssue(input, "run") ?? "", /Fixed supply and extract flows/);
});

test("readiness describes unresolved run settings instead of presenting geometry readiness as permission to run", () => {
  const html = renderToStaticMarkup(createElement(CFDWorkbenchStatus, {
    checking: false, stale: false, report, failure: "", runIssue: "Unsupported output", onIssues() {},
  }));
  assert.match(html, /Run settings need attention/);
  assert.match(html, /Review issues/);
  assert.doesNotMatch(html, /Geometry ready/);
});

function review(stale: boolean) {
  const input = structuredClone(report);
  input.diagnostics = [{ code: "flow-imbalance", severity: "warning", group: "vents", objectId: null,
    message: "Fixed flows cannot balance", repair: "Add a pressure outlet" }];
  input.validation = { ...input.validation, errors: 0, warnings: 1 };
  return renderToStaticMarkup(createElement(ClimoptixReview, {
    scenario, report: input, revision, stale, blocked: false, openingNames: new Map(), workerConnected: true,
    onChange() {}, onImport() {}, onExport() {}, onError() {}, onRefresh() {}, onInspect() {}, onHighlight() {},
  }));
}

test("diagnostics without a geometry ID still offer a settings link and old findings disappear while rechecking", () => {
  const current = review(false);
  assert.match(current, /Inspect vents settings/);
  assert.match(current, /Fixed flows cannot balance/);
  const stale = review(true);
  assert.match(stale, /Checks out of date/);
  assert.doesNotMatch(stale, /Fixed flows cannot balance|No diagnostics for this filter/);
});

test("inconsistent diagnostic counts cannot be presented as a valid readiness report", () => {
  for (const field of ["errors", "warnings"] as const) {
    const input = structuredClone(report);
    input.validation[field]++;
    assert.throws(() => parseCFDReport(input, revision), /inconsistent diagnostic counts/);
  }
});


test("local settings rejections are distinguished from uncertain network dispatch failures", async t => {
  t.mock.method(globalThis, "fetch", async (_url, options) => Response.json(realPreparation(JSON.parse(String(options!.body)))));
  const adapter = { ...worker, configurationIssue: (): string | undefined => "Review the chosen physics" };
  await assert.rejects(prepareWorkerSubmission("unused", project, scenario, "run", new AbortController().signal, "id", adapter),
    error => error instanceof CFDValidationError && error.message.includes("chosen physics"));
  adapter.configurationIssue = () => undefined;
  adapter.reportIssue = () => "Review the prepared boundaries";
  await assert.rejects(prepareWorkerSubmission("unused", project, scenario, "run", new AbortController().signal, "id", adapter),
    error => error instanceof CFDValidationError && error.message.includes("prepared boundaries"));
});


test("a sealed domain can be meshed but cannot start a native ventilation run with no airflow boundaries", () => {
  const input = structuredClone(report);
  input.patches.forEach(patch => { patch.kind = "wall"; patch.boundary.flow.type = "noSlip"; });
  assert.match(worker.reportIssue(input, "run")!, /needs an airflow boundary/);
  assert.doesNotMatch(worker.reportIssue(input, "mesh") ?? "", /needs an airflow boundary/);
});
