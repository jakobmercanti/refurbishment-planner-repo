import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { analytics, downloaded } from "../lib/analytics.ts";
import { analyticsConsentStatus, analyticsEnabled, setAnalyticsEnabled, subscribeAnalyticsConsent } from "../lib/analyticsConsent.ts";

const consentKey = "ffp3d_analytics_consent_v1";

function browser(t: TestContext) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  const descriptors = ["localStorage", "window"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
  t.after(() => { for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  } });
  return { values, storage };
}

test("action counts require fresh explicit consent and preserve existing refusals", t => {
  const { values } = browser(t);
  assert.equal(analyticsConsentStatus("consent"), "unanswered");
  assert.equal(analyticsEnabled(), false);
  values.set(consentKey, "malformed");
  assert.equal(analyticsConsentStatus("consent"), "unanswered");
  values.set(consentKey, JSON.stringify({ version: 1, expiresAt: Date.now() - 1 }));
  assert.equal(analyticsEnabled(), false);
  assert.equal(setAnalyticsEnabled(true), true);
  assert.equal(analyticsConsentStatus(), "enabled");
  values.set("freefloorplan3d:analytics", "no");
  assert.equal(analyticsConsentStatus(), "disabled");
  values.delete("freefloorplan3d:analytics");
  assert.equal(setAnalyticsEnabled(false), true);
  assert.equal(analyticsConsentStatus(), "disabled");
  assert.equal(values.has(consentKey), false);
});

test("consented downloads transmit only action and fixed format; withdrawal stops immediately", async t => {
  browser(t);
  const calls: {url: string; options: RequestInit}[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url.endsWith("/analytics/policy")) return Response.json({ mode: "consent" });
    calls.push({ url, options }); return new Response(null, { status: 204 });
  });
  await downloaded("pdf");
  assert.equal(calls.length, 0);
  setAnalyticsEnabled(true);
  assert.equal(calls.length, 0, "Consent must not replay pre-consent actions");
  await downloaded("pdf");
  await analytics.capture("floorplan_generated");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/engineering-api/analytics/event`);
  assert.deepEqual(JSON.parse(String(calls[0].options.body)), { event: "floorplan_downloaded", format: "pdf" });
  assert.deepEqual(JSON.parse(String(calls[1].options.body)), { event: "floorplan_generated" });
  assert.equal(calls[0].options.credentials, "omit");
  assert.equal(calls[0].options.referrerPolicy, "no-referrer");
  assert.equal(calls[0].options.keepalive, true);
  assert.deepEqual(calls[0].options.headers, { "Content-Type": "application/json" });
  setAnalyticsEnabled(false);
  await downloaded("floorplan3d");
  assert.equal(calls.length, 2);
});

test("reviewed-region statistical counts need no opt-in but never override an objection", t => {
  const { values } = browser(t);
  assert.equal(analyticsConsentStatus("aggregate"), "aggregate");
  assert.equal(values.size, 0, "Default aggregate mode creates no browser identifier or consent record");
  setAnalyticsEnabled(false);
  assert.equal(analyticsConsentStatus("aggregate"), "disabled");
  values.delete("ffp3d_analytics_opt_out");
  values.set("freefloorplan3d:analytics", "no");
  assert.equal(analyticsConsentStatus("aggregate"), "disabled");
});

test("privacy choices notify the current page and other tabs without generating events", t => {
  browser(t);
  let changes = 0;
  const stop = subscribeAnalyticsConsent(() => { changes++; });
  setAnalyticsEnabled(true);
  setAnalyticsEnabled(false);
  window.dispatchEvent(new Event("storage"));
  assert.equal(changes, 3);
  stop();
  setAnalyticsEnabled(true);
  assert.equal(changes, 3);
});

test("blocked storage and failed network requests never prevent downloads", async t => {
  const { storage } = browser(t);
  t.mock.method(storage, "getItem", () => { throw new Error("Storage blocked"); });
  assert.equal(analyticsConsentStatus(), "unavailable");
  assert.equal(analyticsEnabled(), false);
  const send = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline"); });
  assert.doesNotThrow(() => downloaded("png"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(send.mock.callCount(), 0);
  t.mock.restoreAll();
  setAnalyticsEnabled(true);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline"); });
  assert.doesNotThrow(() => downloaded("png"));
  await new Promise(resolve => setImmediate(resolve));
});

test("an objection takes effect for this page even if the browser cannot persist it", t => {
  const { storage } = browser(t);
  assert.equal(analyticsConsentStatus("aggregate"), "aggregate");
  t.mock.method(storage, "setItem", () => { throw new Error("Storage quota reached"); });
  assert.equal(setAnalyticsEnabled(false), false);
  assert.equal(analyticsConsentStatus("aggregate"), "disabled");
  t.mock.restoreAll();
  setAnalyticsEnabled(true);
});
