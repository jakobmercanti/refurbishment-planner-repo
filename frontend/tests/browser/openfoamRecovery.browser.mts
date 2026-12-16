// Regression coverage: all worker traffic below is mocked, never deployed.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {CFDSubmission,CFDWorkerJob} from '../../lib/climoptixJobs';
import test, {before,after} from 'node:test';
import {cfdProject} from '../climoptixFixtures';
import {startBrowserHarness,eventually,cfdWindow} from './harness.mjs';

let harness;
before(async()=>{harness=await startBrowserHarness({climoptixEnabled:true});});
after(async()=>{await harness?.close();});
test("authenticated HTTP worker feeds real log samples, cancels jobs and recovers after page reload", async t => {
  const {page,context,ui}=await open(t, async route => route.fulfill({json: route.request().url().endsWith('/capabilities') ? caps : []}));
  const owner="11111111-1111-4111-8111-111111111111";
  let job;
  const log='Time = 1\nsmoothSolver: Solving for Ux, Initial residual = 0.2, Final residual = 0.001, No Iterations 2\nTime = 2\nsmoothSolver: Solving for Ux, Initial residual = 0.02, Final residual = 0.0001, No Iterations 2\n';
  await context.route('**/climoptix/worker/**',async route=>{
    assert.equal(route.request().headers().authorization,'Bearer test-access');
    const url=new URL(route.request().url()); const path=url.pathname;
    let result:unknown;
    if(path.endsWith('/capabilities')) result={connected:true,planAccess:true,mesh:true,run:true,reason:'Runtime accepted',namespace:owner,
      limits:{cpu:2,memoryGb:4,wallTimeMinutes:15,storageGb:1,retentionDays:3,maxCells:1000000,concurrentJobs:1}};
    else if(path.endsWith('/jobs')&&route.request().method()==='POST'){
      const request=route.request().postDataJSON(); job={id:'22222222-2222-4222-8222-222222222222',studyId:request.studyId,clientRevision:request.clientRevision,phase:'Running',progress:null,message:'Actual test telemetry'}; result=job;
    }else if(path.endsWith('/jobs')) result=job?[job]:[];
    else if(path.endsWith('/logs')){const cursor=Number(url.searchParams.get('cursor'));result={...job,cursor,nextCursor:Buffer.byteLength(log),text:cursor?"":log};}
    else if(path.endsWith('/cancel')){job={...job,phase:'Cancelled'};result=job;}
    else if(path.endsWith('/result')){await route.fulfill({status:409,contentType:'application/json',body:'{"detail":"No finalized result"}'});return;}
    else result=job;
    await route.fulfill({contentType:'application/json',body:JSON.stringify(result)});
  });
  await page.evaluate(owner=>{sessionStorage.setItem('freefloorplan3d:commercial-session:v1',JSON.stringify({access_token:'test-access',refresh_token:'test-refresh',expires_at:Math.floor(Date.now()/1000)+3600,user:{id:owner}}));window.dispatchEvent(new Event('freefloorplan3d:auth-session-changed'));},owner);
  // Account changes close the private workspace until server reauthorization.
  await eventually(()=>page.locator('.workspace-mode-select option[value="CLIMOPTIX"]').count(), n=>n===1);
  await page.getByRole('combobox',{name:'Workspace',exact:true}).selectOption('CLIMOPTIX');
  await eventually(()=>ui.getByRole('button',{name:'Run Office airflow',exact:true}).isEnabled(),Boolean);
  await ui.getByRole('button',{name:'Run Office airflow',exact:true}).click();
  await eventually(()=>job,Boolean);
  await cfdWindow(ui,'Convergence monitor');
  await ui.getByRole('img',{name:'Residual graph for Ux',exact:true}).waitFor();
  await ui.getByRole('button',{name:'Cancel job',exact:true}).click();
  await eventually(()=>job.phase,s=>s==='Cancelled');
  await page.reload();
  await page.getByRole('combobox',{name:'Workspace',exact:true}).selectOption('CLIMOPTIX');
  await eventually(()=>ui.locator('.cfx-study-row .cfx-job-progress').textContent(),text=>text?.includes('Cancelled'));
});
const namespace='11111111-1111-4111-8111-111111111111';
const caps={connected:true,planAccess:true,mesh:true,run:true,reason:'Audit mock runtime',namespace,
  limits:{cpu:1,memoryGb:4,wallTimeMinutes:15,storageGb:1,retentionDays:3,maxCells:1000000,concurrentJobs:1}};
const log='Time = 1\nsmoothSolver: Solving for Ux, Initial residual = 0.2, Final residual = 0.001, No Iterations 2\n';
const hash=(value:Buffer)=>createHash('sha256').update(value).digest('hex');

test('Solver progress retains pending state and measured phase percentages across all subtabs',async t=>{
  let job:CFDWorkerJob|undefined,preparing=false,release=()=>{};
  const hold=new Promise<void>(resolve=>{release=resolve;});t.after(()=>release());
  const s=await open(t,async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/capabilities'))return route.fulfill({json:caps});
    if(path.endsWith('/jobs')&&route.request().method()==='POST'){
      const request=route.request().postDataJSON();job={id:'88888888-8888-4888-8888-888888888888',studyId:request.studyId,clientRevision:request.clientRevision,phase:'Meshing',progress:33.3,progressBasis:'steps',message:'Executing snappyHexMesh',operation:'run'};
      return route.fulfill({json:job});
    }
    if(path.endsWith('/jobs'))return route.fulfill({json:job?[job]:[]});
    if(path.endsWith('/logs'))return route.fulfill({json:{...job,cursor:0,nextCursor:0,text:''}});
    if(path.endsWith('/result'))return route.fulfill({status:409,json:{detail:'No result retained'}});
    return route.fulfill({json:job});
  });
  await s.context.route('**/climoptix/prepare',async route=>{preparing=true;await hold;await route.fallback();});
  await s.ui.getByRole('button',{name:'Run Office airflow',exact:true}).click();await eventually(()=>preparing,Boolean);
  await cfdWindow(s.ui,'Solver');await s.ui.getByRole('tab',{name:'Post-processing',exact:true}).click();
  const bars=()=>s.ui.locator('.cfx-job-progress:visible');
  assert.match(await bars().first().innerText(),/Checking & submitting.*progress not reported/);
  assert.equal(await bars().first().getAttribute('aria-valuenow'),null);
  release();await eventually(()=>!!job,Boolean);
  for(const [phase,progress,basis,message] of [['Meshing',33.3,'steps','Executing snappyHexMesh'],['MeshCheck',75,'steps','Checking mesh'],['Running',12.5,'iterationBudget','Executing simpleFoam'],['Postprocess',66.6,'steps','Writing native outputs'],['Completed',100,undefined,'Solve checks passed']] as const){
    job={...job!,phase,progress,progressBasis:basis,message};
    await eventually(()=>bars().first().getAttribute('aria-valuenow'),value=>value===String(progress));
    for(const tab of ['Mesh','Run','Monitor','Post-processing']){
      await s.ui.getByRole('tab',{name:tab,exact:true}).click();
      await eventually(()=>bars().first().innerText(),value=>value.includes(message)&&value.includes(`${progress}%`));
      for(const bar of await bars().all()){
        assert.equal(await bar.getAttribute('aria-valuenow'),String(progress));
        assert.match(await bar.innerText(),basis==='iterationBudget'?/of iteration budget/:basis==='steps'?/of phase steps/:/Completed/);
        assert.equal(await bar.locator('.cfx-progress-label').count(),1);
      }
    }
  }
});

test('leaving a monitor aborts its artifact action and a late response cannot open results',async t=>{
  let job:CFDWorkerJob, started=false, release:()=>void;
  const hold=new Promise<void>(resolve=>{release=resolve;});t.after(()=>release());
  const vtk=Buffer.from('# vtk DataFile Version 3.0\nlate slice\nASCII\nDATASET POLYDATA\nPOINTS 0 float\n');
  const artifact={id:'slice-0',kind:'vtk',size:vtk.length,sha256:hash(vtk)};
  const s=await open(t,async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/capabilities'))return route.fulfill({json:caps});
    if(path.endsWith('/jobs')&&route.request().method()==='POST'){
      const request=route.request().postDataJSON();job={id:'88888888-8888-4888-8888-888888888888',studyId:request.studyId,
        clientRevision:request.clientRevision,phase:'Completed',progress:100,message:'Completed'};
      return route.fulfill({json:job});
    }
    if(path.endsWith('/jobs'))return route.fulfill({json:[]});
    if(path.endsWith('/logs'))return route.fulfill({json:{...job,cursor:0,nextCursor:0,text:''}});
    if(path.endsWith('/result'))return route.fulfill({json:{...job,jobId:job.id,sourceHash:'a'.repeat(64),configurationHash:'b'.repeat(64),pressureUnit:'m2/s2',accepted:true,artifacts:[artifact]}});
    if(path.endsWith('/artifacts/slice-0')){started=true;await hold;return route.fulfill({body:vtk}).catch(()=>{});}
    return route.fulfill({json:job});
  });
  await s.ui.getByRole('button',{name:'Run Office airflow',exact:true}).click();
  await eventually(()=>job,Boolean);await cfdWindow(s.ui,'Convergence monitor');
  await s.ui.getByRole('combobox',{name:'View result in 3D',exact:true}).selectOption('slice-0');
  await eventually(()=>started,Boolean);await cfdWindow(s.ui,'Simulations');release();
  await s.page.waitForTimeout(300);
  assert.equal(await s.ui.getByRole('region',{name:'VTK results viewer',exact:true}).count(),0);
  assert.equal(await s.ui.getByRole('alert').count(),0);
});
async function open(t, transport, project=cfdProject()){
  const s=await harness.session(project);t.after(()=>s.close());
  await s.context.route('**/climoptix/worker/**',transport);
  await s.page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await s.page.getByRole('combobox',{name:'Workspace',exact:true}).selectOption('CLIMOPTIX');
  const ui=s.page.getByRole('region',{name:'Climoptix CFD workspace',exact:true});
  await eventually(()=>ui.getByRole('button',{name:'Run Office airflow',exact:true}).isEnabled(),Boolean);
  return {...s,ui};
}

test('access outage and page reload retain the original ambiguous submission identity',async t=>{
  const requests:CFDSubmission[]=[];let job:CFDWorkerJob, outage=false;
  const s=await open(t,async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/capabilities'))return route.fulfill({status:outage?503:200,json:outage?{detail:'Temporary outage'}:caps});
    if(path.endsWith('/jobs')&&route.request().method()==='POST'){
      const request=route.request().postDataJSON();requests.push(request);
      job={id:'22222222-2222-4222-8222-222222222222',
        studyId:request.studyId,clientRevision:request.clientRevision,phase:'Completed',progress:100,message:'Accepted remotely'};
      if(requests.length===1)return route.abort('failed');
      return route.fulfill({json:job});
    }
    if(path.endsWith('/jobs'))return route.fulfill({status:503,json:{detail:'Job recovery temporarily unavailable'}});
    return route.fulfill({json:job});
  });
  await s.ui.getByRole('button',{name:'Run Office airflow',exact:true}).click();
  await s.ui.getByText('Submission status unknown',{exact:true}).waitFor();
  assert.equal(requests.length,1);
  outage=true;await s.page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await eventually(()=>s.page.locator('.climoptix-screen').count(),n=>n===0);
  outage=false;await s.page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await eventually(()=>s.page.locator('option[value="CLIMOPTIX"]').count(),n=>n===1);
  await s.page.getByRole('combobox',{name:'Workspace',exact:true}).selectOption('CLIMOPTIX');
  const run=s.ui.getByRole('button',{name:'Run Office airflow',exact:true});
  await eventually(()=>run.isEnabled(),Boolean);
  await s.ui.getByText('Submission status unknown',{exact:true}).waitFor();
  await s.page.reload();
  await s.page.getByRole('combobox',{name:'Workspace',exact:true}).selectOption('CLIMOPTIX');
  await s.ui.getByText('Submission status unknown',{exact:true}).waitFor();
  await run.click();await eventually(()=>requests.length,n=>n===2);
  assert.equal(requests[0].submissionId,requests[1].submissionId);
  assert.deepEqual(requests[0],requests[1]);
});

test('result-fetch outages are visible, retry automatically and never rerun the job',async t=>{
  let job:CFDWorkerJob,resultCalls=0,submits=0;
  const s=await open(t,async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/capabilities'))return route.fulfill({json:caps});
    if(path.endsWith('/jobs')&&route.request().method()==='POST'){
      submits++;
      const request=route.request().postDataJSON();job={id:'44444444-4444-4444-8444-444444444444',studyId:request.studyId,clientRevision:request.clientRevision,phase:'Completed',progress:100,message:'Converged'};
      return route.fulfill({json:job});
    }
    if(path.endsWith('/jobs'))return route.fulfill({json:[]});
    if(path.endsWith('/logs')){const cursor=Number(new URL(route.request().url()).searchParams.get('cursor'));return route.fulfill({json:{...job,cursor,nextCursor:Buffer.byteLength(log),text:cursor?'':log}});}
    if(path.endsWith('/result')){resultCalls++;return resultCalls===1?route.fulfill({status:503,json:{detail:'Temporary result outage'}}):route.fulfill({json:{...job,jobId:job.id,sourceHash:'a'.repeat(64),configurationHash:'b'.repeat(64),pressureUnit:'m2/s2',accepted:true,artifacts:[]}});}
    return route.fulfill({json:job});
  });
  await s.ui.getByRole('button',{name:'Run Office airflow',exact:true}).click();
  await eventually(()=>job,Boolean);await cfdWindow(s.ui,'Convergence monitor');
  await eventually(()=>resultCalls,n=>n===1);
  await s.ui.getByText(/Native result retrieval failed/).waitFor();
  await eventually(()=>resultCalls,n=>n===2);
  const monitor=s.ui.getByRole('region',{name:'Authenticated OpenFOAM job',exact:true});
  await monitor.getByRole('region',{name:'Worker artifacts',exact:true}).waitFor();
  assert.equal(await monitor.getByRole('alert').count(),0);
  assert.equal(submits,1);
});

test('native downloads, VTK viewing, resource controls, probe/flow graphs and CSV are connected',async t=>{
  let job:CFDWorkerJob,request:CFDSubmission;
  const vtk=Buffer.from('# vtk DataFile Version 3.0\nAudit slice\nASCII\nDATASET POLYDATA\nPOINTS 4 float\n0 0 0\n1 0 0\n1 1 0\n0 1 0\nPOLYGONS 1 5\n4 0 1 2 3\nPOINT_DATA 4\nSCALARS p float 1\nLOOKUP_TABLE default\n0 1 2 3\n');
  const zip=Buffer.from('504b0506000000000000000000000000000000000000','hex');
  const artifacts=[{id:'slice-0',kind:'vtk',size:vtk.length,sha256:hash(vtk)},{id:'native-case',kind:'zip',size:zip.length,sha256:hash(zip)}];
  const telemetry={version:1,truncated:false,warnings:[],
    balance:{tolerance:.05,fluxM3S:{p_a:-.005,p_b:.005},samples:[
      {iteration:1,incomingM3S:.005,outgoingM3S:.0045,netM3S:-.0005,relativeImbalance:.105263},
      {iteration:2,incomingM3S:.005,outgoingM3S:.005,netM3S:0,relativeImbalance:0}]},
    probes:[0,1].map(index=>({index,positionMm:[1000+index*100,500,250],samples:[
      {iteration:1,velocityMS:[1,2,3],pressureM2S2:.1},{iteration:2,velocityMS:[2,3,4],pressureM2S2:.2}]}))};
  const s=await open(t,async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    if(path.endsWith('/capabilities'))return route.fulfill({json:caps});
    if(path.endsWith('/jobs')&&route.request().method()==='POST'){
      request=route.request().postDataJSON();job={id:'55555555-5555-4555-8555-555555555555',studyId:request.studyId,clientRevision:request.clientRevision,phase:'Completed',progress:100,message:'Converged'};return route.fulfill({json:job});
    }
    if(path.endsWith('/jobs'))return route.fulfill({json:[]});
    if(path.endsWith('/logs')){const cursor=Number(url.searchParams.get('cursor'));return route.fulfill({json:{...job,cursor,nextCursor:Buffer.byteLength(log),text:cursor?'':log,telemetry}});}
    if(path.endsWith('/result'))return route.fulfill({json:{...job,jobId:job.id,sourceHash:request.sourceHash,configurationHash:request.configurationHash,pressureUnit:'m2/s2',accepted:true,artifacts,
      mesh:{cells:100,maxNonOrthogonality:3,maxSkewness:.2},conservation:{passed:true,relativeImbalance:0.001,tolerance:.05,fluxM3S:{p_a:-.005,p_b:.005}},convergence:{converged:true,target:1e-5,finalInitialResiduals:{Ux:1e-6,p:1e-6}}}});
    if(path.endsWith('/artifacts/native-case'))return route.fulfill({body:zip,contentType:'application/zip'});
    if(path.endsWith('/artifacts/slice-0'))return route.fulfill({body:vtk,contentType:'application/octet-stream'});
    return route.fulfill({json:job});
  });
  await cfdWindow(s.ui,'Solver');await s.ui.getByRole('tab',{name:'Run',exact:true}).click();
  await s.ui.getByRole('button',{name:'Use worker resource limits',exact:true}).click();
  await eventually(s.saved,p=>p.cfdScenarios[0].resources.cpu===1&&p.cfdScenarios[0].resources.wallTimeMinutes===15&&p.cfdScenarios[0].resources.memoryGb===4);
  await s.ui.getByRole('button',{name:'Run solver',exact:true}).click();
  await eventually(()=>job,Boolean);await cfdWindow(s.ui,'Solver');
  await s.ui.getByRole('tab',{name:'Run',exact:true}).click();
  await s.ui.getByRole('button',{name:'Open monitor',exact:true}).click();
  await s.ui.getByRole('combobox',{name:'Download simulation data',exact:true}).waitFor();
  await s.ui.getByRole('img',{name:'Relative flow imbalance history (fraction)',exact:true}).waitFor();
  await s.ui.getByRole('img',{name:'Probe 1 speed history (m/s)',exact:true}).waitFor();
  await s.ui.getByRole('combobox',{name:'Probe to monitor',exact:true}).selectOption('1');
  await s.ui.getByRole('img',{name:'Probe 2 pressure history (m²/s²)',exact:true}).waitFor();
  await s.ui.getByRole('region',{name:'Final measured acceptance metrics',exact:true}).waitFor();
  const metrics=s.ui.getByRole('region',{name:'Final measured acceptance metrics',exact:true});
  assert.equal(await metrics.locator('dl').count(),1,'Final residuals share the same aligned metric grid');
  for (const [width,columns] of [[1440,4],[900,3],[390,1]]) {
    await s.page.setViewportSize({width,height:1000});
    await eventually(()=>metrics.locator('dl').evaluate(n=>getComputedStyle(n).gridTemplateColumns.split(' ').length),n=>n===columns);
    const style=await metrics.locator('dt').first().evaluate(n=>({size:parseFloat(getComputedStyle(n).fontSize),opacity:getComputedStyle(n).opacity,
      font:getComputedStyle(n).fontFamily.split(',')[0],normal:getComputedStyle(document.body).fontFamily.split(',')[0]}));
    assert.ok(style.size>=12);assert.equal(style.opacity,'1');assert.equal(style.font,style.normal);
    const values=await metrics.locator('dd').evaluateAll(nodes=>nodes.slice(0,4).map(n=>n.getBoundingClientRect().y));
    if(columns===4)assert.ok(Math.max(...values)-Math.min(...values)<2,'Metric values align across a row');
  }
  await s.page.setViewportSize({width:1440,height:1000});
  const csv=s.page.waitForEvent('download');await s.ui.getByRole('button',{name:'Download telemetry CSV',exact:true}).click();
  const csvText=await readFile(await (await csv).path(),'utf8');assert.match(csvText,/probe,1,2,1000,500,250,2,3,4,0.2/);
  if(process.env.BROWSER_ARTIFACTS) await s.ui.getByRole('region',{name:'Measured worker telemetry',exact:true}).screenshot({path:`${process.env.BROWSER_ARTIFACTS}/openfoam-probes-desktop.png`});
  await s.page.setViewportSize({width:390,height:844});
  await eventually(()=>s.ui.locator('.cfx-setup-window').evaluate(e=>e.scrollWidth<=e.clientWidth+2),Boolean);
  await s.ui.getByRole('img',{name:'Probe 2 pressure history (m²/s²)',exact:true}).waitFor();
  if(process.env.BROWSER_ARTIFACTS) await s.page.screenshot({path:`${process.env.BROWSER_ARTIFACTS}/openfoam-probes-mobile.png`});
  await s.page.setViewportSize({width:1440,height:1000});
  const logDownload=s.page.waitForEvent('download');await s.ui.getByRole('button',{name:'Download worker log',exact:true}).click();
  assert.match((await logDownload).suggestedFilename(),/\.log$/);
  const download=s.page.waitForEvent('download');await s.ui.getByRole('combobox',{name:'Download simulation data',exact:true}).selectOption('native-case');
  assert.match((await download).suggestedFilename(),/native-case\.zip$/);
  await s.ui.getByRole('combobox',{name:'View result in 3D',exact:true}).selectOption('slice-0');
  const viewer = s.ui.locator(".floating-toolbar").filter({ has: s.page.getByText("Building result display", { exact: true }) });
  await viewer.getByRole("combobox", { name: "Building 3D plane", exact: true }).waitFor();
  assert.match(await viewer.getByRole("combobox", { name: "Building 3D plane", exact: true }).inputValue(), /55555555.*slice-0\.vtk$/);
  await viewer.getByRole("combobox", { name: "Building result field", exact: true }).locator("option").first().waitFor({ state: "attached" });
  await viewer.getByRole("button", { name: "Unload selected plane", exact: true }).click();
  await viewer.waitFor({ state: "hidden" });

});

test('a definite 422 rejection releases its payload so corrected settings get a fresh submission',async t=>{
  const requests:CFDSubmission[]=[];
  const project=cfdProject();
  project.cfdScenarios![0].resources.cpu=2;
  const s=await open(t,async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/capabilities'))return route.fulfill({json:requests.length ? caps : {...caps, limits:{...caps.limits,cpu:2}}});
    if(path.endsWith('/jobs')&&route.request().method()==='POST'){
      requests.push(route.request().postDataJSON());
      if(requests.length===1)return route.fulfill({status:422,json:{detail:'Worker limit: cpu must be at most 1. Change the study explicitly.'}});
      const request=requests[1];return route.fulfill({json:{id:'66666666-6666-4666-8666-666666666666',studyId:request.studyId,clientRevision:request.clientRevision,phase:'Completed',progress:100,message:'Accepted corrected input'}});
    }
    return route.fulfill({json:[]});
  },project);
  await s.ui.getByRole('button',{name:'Run Office airflow',exact:true}).click();
  await s.ui.getByText(/Worker limit: cpu must be at most 1/).waitFor();
  await s.ui.getByText('Issues · see top panel',{exact:true}).waitFor();
  assert.ok(await s.ui.getByRole('button',{name:'Delete Office airflow',exact:true}).isEnabled());
  await s.ui.locator('.cfx-workbench-status').getByRole('button',{name:'Review issues',exact:true}).click();
  await s.ui.getByRole('tabpanel',{name:'Warnings & checks',exact:true}).getByRole('alert').filter({hasText:'Simulation was not accepted by the worker'}).waitFor();
  const physics = await s.ui.getByRole("button", { name: "Review physics settings", exact: true }).boundingBox();
  const solver = await s.ui.getByRole("button", { name: "Review solver settings", exact: true }).boundingBox();
  assert.equal(physics?.y, solver?.y);
  assert.equal(requests[0].scenario.resources.cpu,2);
  await cfdWindow(s.ui,'Solver');await s.ui.getByRole('tab',{name:'Run',exact:true}).click();
  await s.ui.getByRole('button',{name:'Refresh connection',exact:true}).click();
  await s.ui.getByText(/Worker compatibility/).first().waitFor();
  await s.ui.getByRole('button',{name:'Use worker resource limits',exact:true}).click();
  await eventually(s.saved,p=>p.cfdScenarios[0].resources.cpu===1);
  assert.equal(await s.ui.locator('.cfx-worker-compatibility').count(),0);
  await s.ui.getByRole('button',{name:'Run solver',exact:true}).click();
  await eventually(()=>requests.length,n=>n===2);
  assert.equal(requests[1].scenario.resources.cpu,1);
  assert.notEqual(requests[0].submissionId,requests[1].submissionId);
  await s.ui.getByText('Completed',{exact:true}).waitFor();
});

test('manual result retry is a read-only recovery action and works without reopening the monitor',async t=>{
  let job:CFDWorkerJob,submits=0,results=0,available=false;
  const s=await open(t,async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    if(path.endsWith('/capabilities'))return route.fulfill({json:caps});
    if(path.endsWith('/jobs')&&route.request().method()==='POST'){
      submits++;const request=route.request().postDataJSON();job={id:'77777777-7777-4777-8777-777777777777',studyId:request.studyId,
        clientRevision:request.clientRevision,phase:'Completed',progress:100,message:'Completed'};
      return route.fulfill({json:job});
    }
    if(path.endsWith('/jobs'))return route.fulfill({json:[]});
    if(path.endsWith('/logs'))return route.fulfill({json:{...job,cursor:0,nextCursor:0,text:''}});
    if(path.endsWith('/result')){
      results++;return route.fulfill(available?{json:{...job,jobId:job.id,sourceHash:'a'.repeat(64),configurationHash:'b'.repeat(64),pressureUnit:'m2/s2',accepted:true,artifacts:[]}}:
        {status:503,json:{detail:'Results temporarily unavailable'}});
    }
    return route.fulfill({json:job});
  });
  await s.ui.getByRole('button',{name:'Run Office airflow',exact:true}).click();
  await eventually(()=>job,Boolean);await cfdWindow(s.ui,'Convergence monitor');
  const retry=s.ui.getByRole('button',{name:'Retry loading results',exact:true});await retry.waitFor();
  const previous=results;available=true;await retry.click();
  await s.ui.getByRole('region',{name:'Worker artifacts',exact:true}).waitFor();
  assert.ok(results>previous);assert.equal(submits,1);
});

test('storage failure before dispatch never starts an unrecoverable paid job',async t=>{
  let submits=0;
  const s=await open(t,async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/capabilities'))return route.fulfill({json:caps});
    if(route.request().method()==='POST')submits++;
    return route.fulfill({json:[]});
  });
  await s.page.evaluate(()=>{
    const write=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value){if(key.startsWith('freefloorplan3d:cfd-pending:'))throw new DOMException('Storage is full','QuotaExceededError');write.call(this,key,value);};
  });
  await s.ui.getByRole('button',{name:'Run Office airflow',exact:true}).click();
  await s.ui.getByText(/No job was sent; free browser storage/).waitFor();
  assert.equal(submits,0);
  assert.ok(await s.ui.getByRole('button',{name:'Delete Office airflow',exact:true}).isEnabled());
});
