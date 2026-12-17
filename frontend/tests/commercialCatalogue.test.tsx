// Exercise live account entry points and the catalogue shared with the deployment worker.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PlansRedirect } from "../components/PlansRedirect";
import { AccountDialog } from "../components/AccountDialog";
import { AccountExperience } from "../components/AccountExperience";
import { AccountStatusButton } from "../components/AccountStatusButton";
import {
  FALLBACK_PLANS,
  FALLBACK_RENDER_PACKS,
  buildPlanComparison,
  includesPlannerBuild,
  resolveCommercialCatalogue,
} from "../lib/commercialCatalogue";

test("all account Plans entry points use the standalone page and retain a selected tier", () => {
  const entry = renderToStaticMarkup(createElement(AccountStatusButton));
  assert.match(entry, /<a[^>]+href="[^\"]*\/account\/"[^>]+target="_blank"[^>]+rel="noopener noreferrer"/);
  const redirected = renderToStaticMarkup(createElement(PlansRedirect, { selectedPlanKey: "studio" }));
  assert.match(redirected, /<form[^>]+action="[^\"]*\/plans\/" method="get"/);
  assert.match(redirected, /name="plan" value="studio"/);
  assert.match(redirected, /target="_blank"/);
  assert.match(redirected, /rel="noopener noreferrer"/);
  assert.doesNotMatch(redirected, /Opening plans and billing/);
  const embedded = renderToStaticMarkup(createElement(AccountDialog, { initialSection: "plans", onClose: () => undefined }));
  assert.match(embedded, /action="[^\"]*\/plans\/" method="get" target="_blank"/);
  assert.ok(embedded.includes('data-plans-redirect="true"'));
  const standalone = renderToStaticMarkup(createElement(AccountExperience));
  assert.match(standalone, /id="plans-section-tab" href="[^\"]*\/plans\/"/);
  assert.doesNotMatch(standalone, /AI render/i);
  assert.match(standalone, /Heating Layout/);
  assert.match(standalone, /EPC retrofit planning/);
});

test("fallback offer contains the approved plans and quote-only tier and render pack prices", () => {
  assert.equal(includesPlannerBuild("studio"), true);
  for (const plan of ["free", "starter", "pro"] as const) assert.equal(includesPlannerBuild(plan), true);
  assert.deepEqual(FALLBACK_PLANS.map((plan) => [plan.plan_key, plan.monthly_price_pence]), [
    ["free", 0], ["studio", 2999], ["climoptix_unlimited", 0],
  ]);
  assert.deepEqual(FALLBACK_PLANS.map((plan) => [plan.storage_limit_bytes, plan.asset_limit, plan.project_limit, plan.included_medium, plan.included_high]), [
    [0, 0, 0, 0, 0],
    [100 * 1024 ** 3, 1000, 1000, 60, 15],
    [100 * 1024 ** 3, 1000, 1000, 60, 15],
  ]);
  assert.deepEqual(FALLBACK_RENDER_PACKS.map((pack) => [pack.pack_key, pack.price_pence]), [
    ["medium_1", 50], ["medium_10", 449], ["medium_50", 1999], ["medium_100", 3499],
    ["high_1", 99], ["high_10", 899], ["high_50", 3999], ["high_100", 6999],
  ]);
});

test("live catalogue values override fallback without gating electrical module access", () => {
  const catalogue = resolveCommercialCatalogue({
    plans: [
      { plan_key: "free", name: "Free", monthly_price_pence: 0, storage_limit_bytes: 0, asset_limit: 0, project_limit: 0, included_medium: 0, included_high: 0 },
      { plan_key: "studio", name: "Studio", monthly_price_pence: 3099, storage_limit_bytes: 100 * 1024 ** 3, asset_limit: 1200, project_limit: 1050, included_medium: 60, included_high: 15 },
    ],
    packs: [],
    billing_enabled: true,
    cloud_enabled: true,
  });
  assert.equal(catalogue.serviceAvailable, true);
  assert.equal(catalogue.billingEnabled, true);
  assert.equal(catalogue.plans.find((plan) => plan.plan_key === "studio")?.monthly_price_pence, 3099);
  assert.equal(catalogue.plans.find((plan) => plan.plan_key === "studio")?.asset_limit, 1200);
  assert.equal(catalogue.availablePlanKeys.has("studio"), true);
  assert.equal(catalogue.packs.length, 0);
});

test("comparison table includes the Electrical Layout module on every plan and unlimited PlannerBuild everywhere", () => {
  const sections = buildPlanComparison(FALLBACK_PLANS);
  const row = (sectionName: string, label: string) => {
    const section = sections.find((item) => item.title === sectionName);
    assert.ok(section, `missing ${sectionName} comparison section`);
    const result = section.rows.find((item) => item.label === label);
    assert.ok(result, `missing ${label} comparison row`);
    return result.values;
  };
  assert.deepEqual(row("Cloud", "Private cloud storage"), { free: "—", studio: "100 GB", climoptix_unlimited: "100 GB" });
  assert.deepEqual(row("Cloud", "Cloud projects"), { free: "—", studio: "1,000", climoptix_unlimited: "1,000" });
  for (const label of ["Heating Layout module", "Energy & Insulation / EPC retrofit planning"]) {
    assert.deepEqual(row("Other", label), { free: "Included", studio: "Included", climoptix_unlimited: "Included" });
  }
  assert.ok(!sections.some((section) => /render/i.test(section.title)));
  assert.deepEqual(row("Other", "Electrical Layout module"), { free: "Included", studio: "Included", climoptix_unlimited: "Included" });
  assert.deepEqual(row("Other", "Full PlannerBuild project-planning module"), Object.fromEntries(FALLBACK_PLANS.map(plan=>[plan.plan_key,"Free · unlimited activities"])));

});


test("Climoptix is paid-only, weekly and bounded per simulation while the custom tier is quote-only",()=>{
  const section=buildPlanComparison(FALLBACK_PLANS).find(section=>section.title==="Climoptix CFD")!;
  assert.deepEqual(section.rows[0].values,{free:"Not included",studio:"10",climoptix_unlimited:"Unlimited"});
  assert.equal(section.rows[1].values.free,"—");
  assert.equal(section.rows[1].values.studio,"1,000,000");
  assert.equal(FALLBACK_PLANS.find(plan=>plan.plan_key==="climoptix_unlimited")?.price_on_request,true);
});


test("only Free, the renamed Pro and Unlimited are offered even with a stale five-plan response",()=>{
 const catalogue=resolveCommercialCatalogue({plans:[...FALLBACK_PLANS,{...FALLBACK_PLANS[1],plan_key:"starter",name:"Starter"},
  {...FALLBACK_PLANS[1],plan_key:"pro",name:"Pro",monthly_price_pence:1999}],packs:[],billing_enabled:true});
 assert.deepEqual(catalogue.plans.map(p=>[p.plan_key,p.name,p.monthly_price_pence]),[
  ["free","Free",0],["studio","Pro",2999],["climoptix_unlimited","Climoptix Unlimited",0]]);
 assert.equal(catalogue.availablePlanKeys.has("starter"),false);
 assert.equal(catalogue.availablePlanKeys.has("pro"),false);
});
