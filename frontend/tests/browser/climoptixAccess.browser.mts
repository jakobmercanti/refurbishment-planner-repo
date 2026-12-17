import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { cfdProject } from "../climoptixFixtures";
import { cfdWindow, eventually, readProject, startBrowserHarness, writeProject } from "./harness.mjs";

let harness;
before(async () => { harness = await startBrowserHarness(); });
after(async () => { await harness?.close(); });
const owner = "11111111-1111-4111-8111-111111111111";
const capabilities = {connected:true,planAccess:true, mesh:false, run:false, reason:"Solver temporarily unavailable", namespace:owner,
  limits:{cpu:2,memoryGb:4,wallTimeMinutes:15,storageGb:1,retentionDays:3,maxCells:1000000,concurrentJobs:1}};
const workspace = page => page.getByRole("combobox", {name:"Workspace", exact:true});
const privateOption = page => workspace(page).locator('option[value="CLIMOPTIX"]');

async function account(page, token: string | null, id = owner) {
  if (token && !(await readProject(page, id))) await writeProject(page, cfdProject(), id);
  const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded" });
  await page.evaluate(({token,id}) => {
    if (token) sessionStorage.setItem("freefloorplan3d:commercial-session:v1", JSON.stringify({
      access_token:token, refresh_token:"test-refresh", expires_at:Math.floor(Date.now()/1000)+3600,
      user:{id, email:"enabled@example.invalid"},
    }));
    else sessionStorage.removeItem("freefloorplan3d:commercial-session:v1");
    window.dispatchEvent(new Event("freefloorplan3d:auth-session-changed"));
  }, {token,id});
  await navigation;
  await workspace(page).waitFor();
}

test("public Climoptix is discoverable but signed-out users must verify an account before compute access", async t => {
  const s = await harness.session(cfdProject()); t.after(() => s.close());
  const {page} = s;
  assert.deepEqual(await workspace(page).locator("option").allTextContents(), ["Floorplan", "PlannerBuild", "Climoptix CFD · paid"]);
  assert.equal(await page.locator(".climoptix-screen").count(), 0);
  await workspace(page).selectOption("CLIMOPTIX");
  await page.getByRole("dialog", {name:"Account & plans"}).waitFor();
  assert.match(await page.getByRole("status").allTextContents().then(text=>text.join(" ")), /10 completed simulations per week/);
  assert.equal(await page.locator(".climoptix-screen").count(), 0);
  assert.equal(harness.requests.some(r => r.path.endsWith("/climoptix/worker/capabilities")), false);
});

test("a denied account cannot force access, regardless of browser email", async t => {
  const s = await harness.session(cfdProject()); t.after(() => s.close());
  let checks = 0;
  await s.context.route("**/commercial/summary", route => route.fulfill({json:{plan:"free"}}));
  await s.context.route("**/climoptix/worker/capabilities", route => {
    checks++; assert.equal(route.request().headers().authorization, "Bearer test-denied");
    return route.fulfill({status:403, json:{detail:"Account not enabled"}});
  });
  await account(s.page, "test-denied");
  await eventually(() => checks, n => n > 0);
  assert.equal(await privateOption(s.page).textContent(), "Climoptix CFD · paid");
  assert.equal(await s.page.locator(".climoptix-screen").count(), 0);
});

test("a verified paid account can open setup without a ready solver; logout unmounts it and preserves studies", async t => {
  const s = await harness.session(cfdProject()); t.after(() => s.close());
  await s.context.route("**/commercial/summary", route => route.fulfill({json:{plan:"free"}}));
  await s.context.route("**/climoptix/worker/capabilities", route => route.fulfill({json:capabilities}));
  const guest = await s.saved();
  await account(s.page, "test-enabled");
  const before = JSON.stringify((await s.saved()).cfdScenarios);
  await eventually(() => privateOption(s.page).textContent(), text => text === "Climoptix CFD");
  await workspace(s.page).selectOption("CLIMOPTIX");
  await s.page.getByRole("region", {name:"Climoptix CFD workspace", exact:true}).waitFor();
  await account(s.page, null);
  assert.equal(await privateOption(s.page).textContent(), "Climoptix CFD · paid");
  assert.equal(await workspace(s.page).inputValue(), "FLOORPLAN");
  assert.equal(await s.page.locator(".climoptix-screen").count(), 0);
  assert.equal(await s.page.getByRole("button", {name:"Return to Climoptix", exact:true}).count(), 0);
  assert.equal((await s.saved()).projectId, guest.projectId);
  const after = (await readProject(s.page, owner)).cfdScenarios;
  // Automatic preparation may update validation metadata, never editable data.
  for (const study of after) delete study.validation;
  const previous = JSON.parse(before); for (const study of previous) delete study.validation;
  assert.deepEqual(JSON.parse(JSON.stringify(after)), previous);
});

test("access fails closed on outages and wrong namespaces, then rechecks on focus", async t => {
  const s = await harness.session(cfdProject()); t.after(() => s.close());
  let response = {status:503, json:{detail:"Unavailable"}}, checks = 0;
  await s.context.route("**/climoptix/worker/capabilities", route => { checks++; return route.fulfill(response); });
  await account(s.page, "test-enabled");
  await eventually(() => checks, n => n === 1);
  assert.equal(await privateOption(s.page).textContent(), "Climoptix CFD · paid");
  response = {status:200, json:{...capabilities, namespace:"22222222-2222-4222-8222-222222222222"}};
  await s.page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await eventually(() => checks, n => n === 2);
  assert.equal(await privateOption(s.page).textContent(), "Climoptix CFD · paid");
  response = {status:200, json:capabilities};
  await s.page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await eventually(() => privateOption(s.page).textContent(), text => text === "Climoptix CFD");
});

test("a delayed allow response cannot restore access after logout", async t => {
  const s = await harness.session(cfdProject()); t.after(() => s.close());
  let release: () => void;
  let requested = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  await s.context.route("**/climoptix/worker/capabilities", async route => {
    requested = true; await held;
    await route.fulfill({json:capabilities}).catch(() => {}); // aborted by logout
  });
  await account(s.page, "test-enabled");
  await eventually(() => requested, Boolean);
  await account(s.page, null); release!();
  await s.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await privateOption(s.page).textContent(), "Climoptix CFD · paid");
  assert.equal(await workspace(s.page).inputValue(), "FLOORPLAN");
});

test("exhausted paid allowance keeps mesh-only jobs available and explains blocked compute",async t=>{
 const s=await harness.session(cfdProject());t.after(()=>s.close());let submissions=0,job,request;
 await s.context.route("**/climoptix/worker/capabilities",route=>route.fulfill({json:{...capabilities,mesh:true,run:false,
  reason:"Weekly allowance used: 10 completed simulations. Resets Monday at 00:00 UTC.",
  simulationQuota:{tier:"paid",period:"week",limit:10,completed:10,remaining:0,resetsAt:"2026-12-21T00:00:00Z"}}}));
 await s.context.route("**/climoptix/worker/jobs?*",route=>route.fulfill({json:job?[job]:[]}));
 await s.context.route("**/climoptix/worker/jobs",route=>{
  submissions++;request=route.request().postDataJSON();assert.equal(request.operation,"mesh");
  job={id:request.submissionId,studyId:request.studyId,clientRevision:request.clientRevision,phase:"Completed",
   operation:"mesh",progress:100,message:"Checked mesh completed."};return route.fulfill({json:job});
 });
 await s.context.route("**/climoptix/worker/jobs/*/result",route=>route.fulfill({json:{jobId:job.id,studyId:job.studyId,
  clientRevision:job.clientRevision,sourceHash:request.sourceHash,configurationHash:request.configurationHash,
  accepted:true,operation:"mesh",pressureUnit:"m2/s2",artifacts:[]}}));
 await account(s.page,"exhausted-paid");await eventually(()=>privateOption(s.page).textContent(),text=>text==="Climoptix CFD");
 await workspace(s.page).selectOption("CLIMOPTIX");const ui=s.page.locator(".cfx-workspace");await cfdWindow(ui,"Simulations");
 await ui.getByRole("button",{name:"Mesh Office airflow",exact:true}).click();await eventually(()=>submissions,count=>count===1);
 await ui.getByRole("button",{name:"Run Office airflow",exact:true}).click();
 const popup=s.page.getByRole("dialog",{name:"Simulation limit reached",exact:true});
 await popup.getByText(/10 completed simulations per week/).waitFor();
 assert.match(await popup.innerText(),/Monday at 00:00 UTC/);assert.match(await popup.innerText(),/Climoptix Unlimited/);
 assert.doesNotMatch(await ui.innerText(),/all five simulations/);
 await popup.getByRole("button",{name:"Close",exact:true}).click();assert.equal(submissions,1);
});

test("a quota race is a known refusal rather than an ambiguous dispatched job",async t=>{
 const s=await harness.session(cfdProject());t.after(()=>s.close());let submissions=0;
 await s.context.route("**/climoptix/worker/capabilities",route=>route.fulfill({json:{...capabilities,mesh:true,run:true}}));
 await s.context.route("**/climoptix/worker/jobs?*",route=>route.fulfill({json:[]}));
 await s.context.route("**/climoptix/worker/jobs",route=>{submissions++;return route.fulfill({status:429,json:{detail:"Weekly allowance used: 10 completed simulations."}});});
 await account(s.page,"race-paid");await eventually(()=>privateOption(s.page).textContent(),text=>text==="Climoptix CFD");
 await workspace(s.page).selectOption("CLIMOPTIX");const ui=s.page.locator(".cfx-workspace");await cfdWindow(ui,"Simulations");
 await ui.getByRole("button",{name:"Mesh Office airflow",exact:true}).click();await eventually(()=>submissions,count=>count===1);
 const popup=s.page.getByRole("dialog",{name:"Simulation limit reached",exact:true});await popup.getByRole("button",{name:"Close",exact:true}).click();
 assert.equal(await ui.getByText("Submission status unknown",{exact:true}).count(),0);
 assert.ok(await ui.getByRole("button",{name:"Mesh Office airflow",exact:true}).isEnabled());
});

test("a verified free account cannot open the paid workspace even when worker connection succeeds",async t=>{
  const s=await harness.session(cfdProject());t.after(()=>s.close());
  await s.context.route("**/commercial/summary",route=>route.fulfill({json:{plan:"free"}}));
  await s.context.route("**/climoptix/worker/capabilities",route=>route.fulfill({json:{...capabilities,planAccess:false}}));
  await account(s.page,"test-free");
  assert.equal(await privateOption(s.page).textContent(),"Climoptix CFD · paid");
  await workspace(s.page).selectOption("CLIMOPTIX");
  await s.page.getByRole("dialog",{name:"Account & plans",exact:true}).waitFor();
  assert.equal(await s.page.locator(".climoptix-screen").count(),0);
});


test("signed-out PlannerBuild creates and duplicates beyond the former demo allowance offline",async t=>{
 const p=cfdProject();p.plannerBuild={activities:Array.from({length:6},(_,i)=>({activityId:`activity-${i}`,name:`Task ${i}`,
  startDate:"2026-12-16",endDate:"2026-12-17",colour:"#2563EB",roomId:null,progress:0,type:"task",status:"not_started",dependencyIds:[]}))};
 const s=await harness.session(p);t.after(()=>s.close());let accountChecks=0;
 await s.context.route("**/commercial/summary",route=>{accountChecks++;return route.fulfill({status:503,json:{detail:"Offline"}});});
 const page=s.page;await workspace(page).selectOption("PLANNERBUILD");
 await page.getByRole("combobox",{name:"PlannerBuild view",exact:true}).selectOption("GANTT");
 await page.getByRole("button",{name:"＋ Activity",exact:true}).click();await page.getByRole("button",{name:/Create custom activity/}).click();
 const editor=page.getByRole("dialog",{name:"Add activity",exact:true});
 await editor.getByLabel(/Activity name/).fill("Seventh activity");
 await editor.getByLabel(/^Start date/).fill("2026-12-16");await editor.getByLabel(/^End date/).fill("2026-12-18");
 await editor.getByRole("button",{name:"Add activity",exact:true}).click();
 await eventually(s.saved,doc=>doc.plannerBuild.activities.length===7);
 await page.getByRole("button",{name:/^Seventh activity,/}).click({button:"right"});
 await page.locator('.pb-activity-context-menu').getByRole("button",{name:"Duplicate",exact:true}).click();
 await eventually(s.saved,doc=>doc.plannerBuild.activities.length===8);
 assert.equal(accountChecks,0);assert.equal(await page.locator('.pb-free-demo-banner').count(),0);
 await page.reload();await workspace(page).selectOption("PLANNERBUILD");assert.equal((await s.saved()).plannerBuild.activities.length,8);
});


test("plans page shows free unlimited PlannerBuild and a quote-only Unlimited card at desktop and mobile widths",async t=>{
 const {plansPage}=await import('../../../deployment/plans-page.mjs');
 const s=await harness.session();t.after(()=>s.close());
 await s.context.route(harness.origin+'/planner/plans/',route=>route.fulfill({body:plansPage(null),contentType:'text/html'}));
 await s.page.goto(harness.origin+'/planner/plans/');
 assert.equal(await s.page.locator('[data-plan]').count(),5);
 const custom=s.page.locator('[data-plan="climoptix_unlimited"]');
 await custom.getByRole('link',{name:'Request a quote',exact:true}).waitFor();
 assert.equal(await custom.locator('form').count(),0);assert.match(await custom.innerText(),/Price on request/);
 assert.doesNotMatch(await custom.innerText(),/£0|Free forever/);
 for(const width of [1440,480]){
  await s.page.setViewportSize({width,height:1050});
  assert.ok(await s.page.locator('.grid').evaluate(node=>node.scrollWidth<=node.clientWidth+1));
  if(process.env.BROWSER_ARTIFACTS)await s.page.screenshot({path:`${process.env.BROWSER_ARTIFACTS}/plans-dec16-${width}.png`,fullPage:true});
 }
});


test("paid entitlement revoked before submission leaves no ambiguous recovery journal",async t=>{
 const s=await harness.session(cfdProject());t.after(()=>s.close());let submissions=0;
 await s.context.route("**/climoptix/worker/capabilities",route=>route.fulfill({json:{...capabilities,mesh:true,run:true}}));
 await s.context.route("**/climoptix/worker/jobs?*",route=>route.fulfill({json:[]}));
 await s.context.route("**/climoptix/worker/jobs",route=>{submissions++;return route.fulfill({status:403,json:{detail:"Climoptix requires an active paid plan."}});});
 await account(s.page,"revoked-paid");await eventually(()=>privateOption(s.page).textContent(),text=>text==="Climoptix CFD");
 await workspace(s.page).selectOption("CLIMOPTIX");const ui=s.page.locator(".cfx-workspace");await cfdWindow(ui,"Simulations");
 await ui.getByRole("button",{name:"Mesh Office airflow",exact:true}).click();await eventually(()=>submissions,count=>count===1);
 await ui.getByRole("button",{name:"Review issues",exact:true}).click();
 await ui.getByText(/Climoptix requires an active paid plan/).first().waitFor();
 await cfdWindow(ui,"Simulations");
 assert.equal(await ui.getByText("Submission status unknown",{exact:true}).count(),0);
 assert.ok(await ui.getByRole("button",{name:"Mesh Office airflow",exact:true}).isEnabled());
});
