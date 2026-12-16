// Synthetic projects and worker responses only; no live account jobs are submitted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { cfdProject, realDefaultSetup, validateNativeSubmission } from "../climoptixFixtures";
import { workerClientRevision } from "../../lib/climoptixJobs";
import { startBrowserHarness, cfdWindow, eventually } from "./harness.mjs";

const caps = { connected:true,planAccess:true, mesh:true, run:true, clearResults:true, reason:"Isolated persistence fixture",
  namespace:"11111111-1111-4111-8111-111111111111", rotatedGrid:true,
  limits:{cpu:1,memoryGb:4,wallTimeMinutes:15,storageGb:1,retentionDays:3,maxCells:1000000,concurrentJobs:1} };
const vtk=Buffer.from(`# vtk DataFile Version 3.0
Persistence fixture
ASCII
DATASET POLYDATA
POINTS 4 float
0 0 .5
1 0 .5
1 1 .5
0 1 .5
POLYGONS 1 5
4 0 1 2 3
POINT_DATA 4
VECTORS U float
1 0 0
1 0 0
1 0 0
1 0 0
SCALARS p float 1
LOOKUP_TABLE default
0 1 2 3
`);
const artifact={id:"slice-0",kind:"vtk",name:"slice_z_001.vtk",size:vtk.length,sha256:createHash("sha256").update(vtk).digest("hex")};
const button=(scope,name)=>scope.getByRole("button",{name,exact:true});

test("creating, duplicating and deleting studies preserves the original checked mesh, results and loaded planes",async t=>{
  const harness=await startBrowserHarness({climoptixEnabled:true});t.after(()=>harness.close());
  const p=cfdProject(false);p.cfdScenarios=[realDefaultSetup({project:p,scenario:p.cfdScenarios![0],clientRevision:"a".repeat(64)})];
  p.cfdScenarios[0].name="Simulation 1";
  const s=await harness.session(p);t.after(()=>s.close());
  const {page,context,saved}=s, jobs=[], requests=new Map(), clears=[];
  let downloads=0;
  await context.route("**/climoptix/worker/**",async route=>{
    const u=new URL(route.request().url());
    if(u.pathname.endsWith("/capabilities"))return route.fulfill({json:caps});
    if(u.pathname.endsWith("/results/clear")){
      clears.push(route.request().postDataJSON());
      return route.fulfill({status:503,json:{detail:"Deletion is deliberately unavailable in this persistence test"}});
    }
    if(u.pathname.endsWith("/jobs")&&route.request().method()==="POST"){
      const request=route.request().postDataJSON();validateNativeSubmission(request);
      const id=`22222222-2222-4222-8222-${String(jobs.length+1).padStart(12,"0")}`;
      const job={id,projectId:p.projectId,studyId:request.studyId,clientRevision:request.clientRevision,operation:request.operation,
        phase:"Completed",progress:100,message:request.operation==="mesh"?"Checked mesh completed.":"Solve converged and conservation checks passed.",createdAt:jobs.length+1};
      requests.set(id,request);jobs.unshift(job);return route.fulfill({json:job});
    }
    if(u.pathname.endsWith("/jobs"))return route.fulfill({json:jobs});
    const id=/\/jobs\/([^/]+)/.exec(u.pathname)?.[1], job=jobs.find(j=>j.id===id), request=requests.get(id);
    if(u.pathname.endsWith("/result"))return route.fulfill({json:{jobId:id,studyId:job.studyId,clientRevision:job.clientRevision,
      sourceHash:request.sourceHash,configurationHash:request.configurationHash,pressureUnit:"m2/s2",accepted:true,operation:job.operation,
      artifacts:job.operation==="run"?[artifact]:[],convergence:job.operation==="run"?{converged:true,target:1e-4,turbulence:"kEpsilon",finalInitialResiduals:{Ux:1e-5,p:1e-5}}:undefined}});
    if(u.pathname.endsWith("/artifacts/slice-0")){downloads++;return route.fulfill({body:vtk,contentType:"application/octet-stream"});}
    if(u.pathname.endsWith("/logs"))return route.fulfill({json:{...job,cursor:0,nextCursor:0,text:""}});
    if(u.pathname.endsWith("/slices"))return route.fulfill({status:404,json:{detail:"No slice manifest in this fixture"}});
    return route.fulfill({json:job});
  });
  await context.addInitScript(`window.__persistentStores=[];window.__REACT_DEVTOOLS_GLOBAL_HOOK__={supportsFiber:true,inject:()=>1,onCommitFiberUnmount(){},onCommitFiberRoot(_,root){const store=root.containerInfo;if(typeof store?.getState==='function'&&!window.__persistentStores.includes(store))window.__persistentStores.push(store);}};window.__persistentScene=()=>window.__persistentStores.map(store=>store.getState()).find(state=>state.gl?.domElement?.closest('.cfx-viewport'));`);
  await page.reload();
  await page.getByRole("button",{name:"No thanks",exact:true}).click();
  await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("CLIMOPTIX");
  const ui=page.locator(".cfx-workspace");await cfdWindow(ui,"Simulations");
  await eventually(()=>ui.getAttribute("data-preparation-state"),v=>v==="checked");
  const original=()=>ui.locator(".cfx-study-row").filter({has:page.getByRole("button",{name:"Select Simulation 1",exact:true})});
  const completed=(row,label)=>button(row,`${label}: completed · Simulation 1`);
  await button(original(),"Mesh Simulation 1").click();await completed(original(),"Mesh").waitFor();
  const toggle=button(original(),"Collapse status for Simulation 1");await toggle.click();
  assert.equal(await original().locator(".cfx-study-status").isVisible(),false);
  await button(original(),"Expand status for Simulation 1").click();assert.ok(await original().locator(".cfx-study-status").isVisible());
  await button(original(),"Run Simulation 1").click();await completed(original(),"Post").waitFor();
  const before=await saved(),originalId=before.cfdScenarios[0].id,revision=await workerClientRevision(before,before.cfdScenarios[0]);
  const originalJob=jobs[0].id;
  await completed(original(),"Post").click();
  await ui.locator("summary").filter({hasText:"Planes loaded in building 3D · 1"}).waitFor();
  assert.ok(downloads>0);
  await cfdWindow(ui,"Simulations");await button(ui,"New simulation").click();
  await eventually(saved,doc=>doc.cfdScenarios.length===2);
  assert.equal(await page.getByRole("dialog",{name:"Create a new simulation?",exact:true}).count(),0);
  assert.deepEqual(clears,[]);assert.ok(await completed(original(),"Mesh").isEnabled());assert.ok(await completed(original(),"Post").isEnabled());
  await button(original(),"Select Simulation 1").click();
  await eventually(()=>page.evaluate(()=>!!window.__persistentScene()?.scene.getObjectByName("verified-cfd-result")),Boolean,
    "Returning to the original simulation must restore its already-loaded plane before another download action");
  await completed(original(),"Post").click();
  await ui.locator("summary").filter({hasText:"Planes loaded in building 3D · 1"}).waitFor();
  await cfdWindow(ui,"Simulations");
  await original().getByLabel("Actions for Simulation 1",{exact:true}).click();
  await button(original(),"Duplicate simulation").click();
  const copied=await eventually(saved,doc=>doc.cfdScenarios.length===3),copy=copied.cfdScenarios.find(study=>study.name==="Simulation 1 copy");assert.ok(copy);
  const copyRow=ui.locator(".cfx-study-row").filter({has:page.getByRole("button",{name:"Select Simulation 1 copy",exact:true})});
  assert.equal(await copyRow.locator('.cfx-study-phases [data-state="pending"]').count(),3);
  assert.equal(await copyRow.locator(".cfx-study-status").count(),0);
  assert.equal(await original().locator('.cfx-study-actions > .cfx-danger').count(),0);
  await copyRow.getByLabel("Actions for Simulation 1 copy",{exact:true}).click();await button(copyRow,"Delete Simulation 1 copy").click();
  let dialog=page.getByRole("dialog",{name:"Delete CFD scenario",exact:true});await button(dialog,"Cancel").click();
  assert.equal((await saved()).cfdScenarios.length,3);
  assert.ok(await button(copyRow,"Mesh Simulation 1 copy").evaluate(node=>node===document.activeElement));
  await copyRow.getByLabel("Actions for Simulation 1 copy",{exact:true}).click();await button(copyRow,"Delete Simulation 1 copy").click();
  dialog=page.getByRole("dialog",{name:"Delete CFD scenario",exact:true});await button(dialog,"Delete simulation").click();
  await eventually(saved,doc=>doc.cfdScenarios.length===2);assert.ok(await completed(original(),"Post").isEnabled());
  const header=ui.locator(".cfx-group-heading").filter({has:page.getByRole("textbox",{name:"Rename group General",exact:true})});
  assert.equal(await header.locator(":scope > .cfx-group-actions").getByRole("button").count(),1);
  await header.getByLabel("Actions for group General",{exact:true}).click();await button(header,"Duplicate group General").click();
  const groupCopied=await eventually(saved,doc=>doc.cfdScenarios.length===4);
  const duplicateGroup=groupCopied.cfdSimulationGroups.find(group=>group.name==="General copy");assert.ok(duplicateGroup);
  const copiedHeader=ui.locator(".cfx-group-heading").filter({has:page.getByRole("textbox",{name:"Rename group General copy",exact:true})});
  await copiedHeader.getByLabel("Actions for group General copy",{exact:true}).click();await button(copiedHeader,"Delete group General copy").click();
  const grouped=await eventually(saved,doc=>!doc.cfdSimulationGroups.some(group=>group.id===duplicateGroup.id));
  assert.equal(grouped.cfdScenarios.length,4);assert.ok(await completed(original(),"Mesh").isEnabled());
  assert.equal(await workerClientRevision(grouped,grouped.cfdScenarios.find(study=>study.id===originalId)),revision);
  assert.equal(jobs.find(job=>job.id===originalJob).phase,"Completed");assert.deepEqual(clears,[]);
  await page.reload();await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("CLIMOPTIX");await cfdWindow(ui,"Simulations");
  await completed(original(),"Post").waitFor();assert.ok(await completed(original(),"Mesh").isEnabled());
  await button(ui,"Clear all").click();dialog=page.getByRole("dialog",{name:"Clear all simulations",exact:true});await button(dialog,"Delete all simulations").click();
  await eventually(saved,doc=>doc.cfdScenarios.length===0);
  await button(ui.locator(".cfx-history"),"Undo").click();await eventually(saved,doc=>doc.cfdScenarios.length===4);
  await completed(original(),"Post").waitFor();assert.deepEqual(clears,[]);
  for(const width of [1440,640]){
    await page.setViewportSize({width,height:1000});
    const fit=await ui.locator('.cfx-study-group').evaluateAll(groups=>groups.every(group=>group.scrollWidth<=group.clientWidth+1));
    assert.ok(fit,`Simulation groups must fit at viewport width ${width}`);
    assert.ok(await original().locator('.cfx-study-description strong').evaluate(node=>node.scrollWidth<=node.clientWidth+1),
      `The simulation name must remain readable at viewport width ${width}`);
    await original().getByLabel('Actions for Simulation 1',{exact:true}).click();
    const deleteColor=await button(original(),'Delete Simulation 1').evaluate(node=>getComputedStyle(node).color);
    const channels=deleteColor.match(/\d+/g).map(Number);assert.ok(channels[0]>channels[1]*1.5&&channels[0]>channels[2]*1.5);
    await page.keyboard.press('Escape');
    if(process.env.BROWSER_ARTIFACTS){await mkdir(process.env.BROWSER_ARTIFACTS,{recursive:true});await page.screenshot({path:path.join(process.env.BROWSER_ARTIFACTS,`cfd-dec15-persistent-simulations-${width}.png`)});}
  }
});
