import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { cfdProject, realDefaultSetup } from "../climoptixFixtures";
import { startBrowserHarness, eventually } from "./harness.mjs";

test("CFD readiness repairs revalidate automatically and diagnostic links open the relevant Post settings", async t => {
  const harness = await startBrowserHarness({ climoptixEnabled: true });
  t.after(() => harness.close());
  const project = cfdProject(false);
  const study = realDefaultSetup({ project, scenario: project.cfdScenarios![0], clientRevision: "a".repeat(64) });
  const originalX = study.outputs.probesMm[0][0];
  study.outputs.probesMm[0][0] = 1000000;
  project.cfdScenarios = [study];
  const session = await harness.session(project);
  t.after(() => session.close());
  const { page, context } = session;
  await context.route("**/climoptix/worker/**", route => route.fulfill({ json: route.request().url().endsWith("/capabilities") ? {
    connected:true,planAccess:true, mesh: true, run: true, namespace: "11111111-1111-4111-8111-111111111111", reason: "Isolated readiness fixture",
    limits: { cpu: 1, memoryGb: 4, wallTimeMinutes: 15, storageGb: 1, retentionDays: 3, maxCells: 1000000, concurrentJobs: 1 },
  } : [] }));
  await page.reload();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("CLIMOPTIX");
  const ui = page.locator(".cfx-workspace"), status = ui.locator(".cfx-workbench-status");
  await eventually(() => status.textContent(), text => text?.includes("1 blocking issue"));
  await status.getByRole("button", { name: "Review issues", exact: true }).click();
  await ui.getByRole("button", { name: "Inspect outputs settings", exact: true }).click();
  const post = ui.getByRole("tab", { name: "Post-processing", exact: true });
  assert.equal(await post.getAttribute("aria-selected"), "true");
  const input = ui.getByLabel("Probe 1 X (mm)", { exact: true });
  await input.fill(String(originalX));
  await input.press("Tab");
  await eventually(() => status.textContent(), text => text?.includes("Geometry ready") && !text.includes("Checks out of date"));
  await status.getByRole("button", { name: "Review issues", exact: true }).click();
  await eventually(() => ui.locator(".cfx-review").textContent(), text => text?.includes("Preparation passed"));
  assert.equal(await ui.getByRole("button", { name: "Inspect outputs settings", exact: true }).count(), 0);
  if (process.env.BROWSER_ARTIFACTS) {
    await mkdir(process.env.BROWSER_ARTIFACTS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.BROWSER_ARTIFACTS, "cfd-readiness-repaired.png") });
  }
});
