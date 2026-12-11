import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { menu, startBrowserHarness, eventually } from "./harness.mjs";
import { newProject } from "../../lib/projectDocument";
import { defaultBuilding } from "../../lib/buildingDocument";

let harness;
before(async () => { harness = await startBrowserHarness(); });
after(async () => { await harness?.close(); });

test("optional action counts are visible, respect rejection, and count only later consented downloads", async t => {
  const session = await harness.session(); t.after(() => session.close()); const { page } = session;
  await page.goto(harness.origin + "/planner/");
  const notice = page.getByRole("region", { name: "Allow optional action counts?", exact: true });
  await notice.waitFor();
  assert.equal(harness.events.length, 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await notice.evaluate(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth + 1));
  await notice.getByRole("button", { name: "No thanks", exact: true }).click();
  await page.reload();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).waitFor();
  assert.equal(await notice.count(), 0);
  await page.setViewportSize({ width: 1440, height: 1000 });

  async function download() {
    const pending = page.waitForEvent("download");
    await menu(page, "File", /^Save\s*Ctrl/);
    await pending;
  }
  await download();
  assert.equal(harness.events.length, 0);
  await menu(page, "Settings", "Privacy and local saving…");
  await page.getByRole("dialog", { name: "Privacy and local saving", exact: true }).getByRole("button", { name: "Turn counts on", exact: true }).click();
  assert.equal(harness.events.length, 0);
  await download();
  await eventually(() => harness.events.length, value => value === 1);
  assert.deepEqual(harness.events, [{ event: "floorplan_downloaded", format: "floorplan3d" }]);
  await menu(page, "Settings", "Privacy and local saving…");
  await page.getByRole("dialog", { name: "Privacy and local saving", exact: true }).getByRole("button", { name: "Turn counts off", exact: true }).click();
  await download();
  assert.equal(harness.events.length, 1);
});

test("reviewed-region action totals work without opt-in, carry no visitor data, and honour opt-out", async t => {
  const session = await harness.session(); t.after(() => session.close()); const { page, context } = session;
  await context.route("**/analytics/policy", route => route.fulfill({ json: { mode: "aggregate" } }));
  const before = harness.events.length;
  await page.goto(harness.origin + "/planner/");
  const notice = page.getByRole("region", { name: "Anonymous action totals", exact: true });
  await notice.waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("ffp3d_analytics_consent_v1")), null);
  await notice.getByRole("button", { name: "Got it", exact: true }).click();
  const download = page.waitForEvent("download");
  await menu(page, "File", /^Save\s*Ctrl/); await download;
  await eventually(() => harness.events.length, value => value > before);
  assert.deepEqual(harness.events.at(-1), { event: "floorplan_downloaded", format: "floorplan3d" });
  const request = harness.eventRequests.at(-1);
  assert.equal(request.headers.origin, harness.origin);
  assert.equal(request.headers.cookie, undefined);
  assert.equal(request.headers.referer, undefined);
  await menu(page, "Settings", "Privacy and local saving…");
  await page.getByRole("dialog", { name: "Privacy and local saving", exact: true }).getByRole("button", { name: "Turn counts off", exact: true }).click();
  const count = harness.events.length;
  const next = page.waitForEvent("download");
  await menu(page, "File", /^Save\s*Ctrl/); await next;
  assert.equal(harness.events.length, count);
});

test("reviewed-region generated totals count a successfully validated saved plan once, not failed validation or reopening", async t => {
  const project = newProject();
  const vertices = [{ x: 0, y: 0 }, { x: 4000, y: 0 }, { x: 4000, y: 3000 }, { x: 0, y: 3000 }];
  const measure = value => ({ value, uncertainty_mm: 0, verified: true, source_type: "USER_MEASURED" });
  project.rooms = [{ id: "room-a", source_floorplan_room_id: "outline-a", name: "Private room label", version: 1,
    vertices, wall_height: measure(2400), wall_thickness: measure(100), openings: [], obstacles: [] }];
  project.floorplan = { walls: [{ id: "wall-a", points: [...vertices, vertices[0]] }],
    rooms: [{ id: "outline-a", sourceWallId: "wall-a", sourceWallIds: ["wall-a"], colourIndex: 0, name: "Private room label", vertices }],
    openings: [], measurements: [], annotations: [], dimensionOffsets: {}, hiddenDimensions: [],
    canvasSize: { width: 1100, height: 700 }, selectedRoomId: "outline-a" };
  project.building = defaultBuilding(project);
  const session = await harness.session(project); t.after(() => session.close()); const { page, context } = session;
  await context.route("**/analytics/policy", route => route.fulfill({ json: { mode: "aggregate" } }));
  let valid = false, validations = 0;
  await context.route("**/rooms/validate", route => {
    validations++;
    return route.fulfill({ status: valid ? 200 : 422, json: { valid } });
  });
  const before = harness.events.length;
  await page.reload();
  await eventually(() => validations, value => value > 0);
  assert.equal((await session.saved()).generated, false);
  assert.equal(harness.events.length, before);
  valid = true;
  await page.reload();
  await eventually(session.saved, value => value.generated === true);
  await eventually(() => harness.events.length, value => value > before);
  assert.deepEqual(harness.events.slice(before), [{ event: "floorplan_generated" }]);
  const completedValidations = validations;
  await page.reload();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).waitFor();
  await page.waitForTimeout(1600);
  assert.equal(validations, completedValidations);
  assert.deepEqual(harness.events.slice(before), [{ event: "floorplan_generated" }]);
});
