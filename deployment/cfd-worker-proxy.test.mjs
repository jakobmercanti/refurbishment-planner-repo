import test from 'node:test';
import assert from 'node:assert/strict';
import {cfdWorkerProxy} from './cfd-worker-proxy.mjs';

test('complete log download preserves query, owner token and full plaintext tail', async t => {
  const previous=globalThis.fetch;t.after(()=>{globalThis.fetch=previous;});
  const path='/climoptix/worker/jobs/11111111-1111-4111-8111-111111111111/logs';
  const log='x'.repeat(1024**2+17)+'\nEnd\n';
  globalThis.fetch=async(url,options)=>{
    assert.equal(url.href,'https://worker.example'+path+'?download=true');
    assert.equal(options.headers.Authorization,'Bearer log-token');
    return new Response(log,{headers:{'Content-Type':'text/plain; charset=utf-8'}});
  };
  const response=await cfdWorkerProxy(new Request('https://planner.example'+path+'?download=true',
    {headers:{Authorization:'Bearer log-token'}}),path,'https://worker.example');
  assert.equal(response.status,200);assert.equal(response.headers.get('Cache-Control'),'no-store');
  assert.match(response.headers.get('Content-Type'),/^text\/plain/);assert.equal(await response.text(),log);
});

test('mesh inspection keeps authenticated exact routes and forwards cancellation', async t => {
  const original = globalThis.fetch; t.after(() => {globalThis.fetch = original;});
  const id = '11111111-1111-4111-8111-111111111111', controller = new AbortController();
  const headers = {Authorization:'Bearer mesh-token','Content-Type':'application/json',Origin:'https://planner.example'};
  let upstreamSignal;
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer mesh-token');
    upstreamSignal = options.signal;
    return new Response(new Uint8Array([67,77,73,49]), {headers:{'Content-Type':'application/octet-stream'}});
  };
  for (const suffix of ['mesh', 'mesh-geometry']) {
    const path = `/climoptix/worker/jobs/${id}/${suffix}`;
    const response = await cfdWorkerProxy(new Request('https://planner.example'+path, {headers,signal:controller.signal}), path, 'https://worker.example');
    assert.equal(response.status,200); assert.equal(response.headers.get('Cache-Control'),'no-store');
    assert.equal((await cfdWorkerProxy(new Request('https://planner.example'+path, {headers}),path+'/execute','https://worker.example')).status,403);
  }
  controller.abort(); assert.equal(upstreamSignal.aborted,true);
  const path = '/climoptix/worker/mesh-section';
  assert.equal((await cfdWorkerProxy(new Request('https://planner.example'+path,{headers,method:'POST',body:'{}'}),path,'https://worker.example')).status,200);
  assert.equal((await cfdWorkerProxy(new Request('https://planner.example'+path,{headers}),path,'https://worker.example')).status,403);
});

test('CFD proxy requires a bearer token, exact routes and same-origin writes', async () => {
  const origin = 'https://worker.example';
  const read = new Request('https://planner.example/planner/engineering-api/climoptix/worker/capabilities');
  assert.equal((await cfdWorkerProxy(read,'/climoptix/worker/capabilities',origin)).status,401);
  const headers = {Authorization:'Bearer opaque-token','Content-Type':'application/json',Origin:'https://evil.example'};
  const post = new Request(read.url,{method:'POST',headers,body:'{}'});
  assert.equal((await cfdWorkerProxy(post,'/climoptix/worker/jobs',origin)).status,403);
  assert.equal((await cfdWorkerProxy(new Request(read.url,{headers}),'/climoptix/worker/execute',origin)).status,403);
  assert.equal((await cfdWorkerProxy(new Request(read.url,{headers}),'/climoptix/worker/jobs/../../admin',origin)).status,403);
});

test('CFD proxy preserves authenticated scope and does not follow redirects', async t => {
  const original = globalThis.fetch; t.after(() => {globalThis.fetch=original;});
  const headers = {Authorization:'Bearer opaque-token','Content-Type':'application/json',Origin:'https://planner.example'};
  const request = new Request('https://planner.example/planner/engineering-api/climoptix/worker/jobs',{method:'POST',headers,body:'{"x":1}'});
  globalThis.fetch = async (url, options) => {
    assert.equal(url.href,'https://worker.example/climoptix/worker/jobs');
    assert.equal(options.headers.Authorization,'Bearer opaque-token');
    assert.equal(options.redirect,'manual');
    assert.equal(new TextDecoder().decode(options.body),'{"x":1}');
    return Response.json({id:'job'});
  };
  const result = await cfdWorkerProxy(request,'/climoptix/worker/jobs','https://worker.example');
  assert.equal(result.headers.get('Cache-Control'),'no-store');
  assert.deepEqual(await result.json(),{id:'job'});
  globalThis.fetch = async () => new Response(null,{status:302,headers:{Location:'https://evil.example'}});
  assert.equal((await cfdWorkerProxy(new Request(request.url,{headers}),'/climoptix/worker/capabilities','https://worker.example')).status,503);
});

test('post-processing downloads stay on the exact authenticated no-cache artifact route',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const id='11111111-1111-4111-8111-111111111111',endpoint=`/climoptix/worker/jobs/${id}/artifacts/postprocessing`;
  globalThis.fetch=async(url,options)=>{
    assert.equal(new URL(url).pathname,endpoint);assert.ok(!String(url).includes('private-token'));
    assert.equal(options.headers.Authorization,'Bearer private-token');assert.equal(options.redirect,'manual');
    return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'application/zip','Content-Disposition':'attachment; filename=postprocessing.zip'}});
  };
  const request=new Request('https://planner.example/engineering-api'+endpoint,{headers:{Authorization:'Bearer private-token'}});
  const result=await cfdWorkerProxy(request,endpoint,'https://worker.example');assert.equal(result.status,200);assert.equal(result.headers.get('Cache-Control'),'no-store');assert.equal(result.headers.get('Content-Type'),'application/zip');
  assert.equal((await cfdWorkerProxy(request,endpoint+'-other','https://worker.example')).status,403);
});

test('slice inventory and bounded numerical comparison use only exact authenticated routes',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const id='11111111-1111-4111-8111-111111111111',headers={Authorization:'Bearer test-token','Content-Type':'application/json',Origin:'https://planner.example'};
  globalThis.fetch=async(url,options)=>{assert.equal(options.headers.Authorization,'Bearer test-token');return Response.json({schemaVersion:1});};
  const get=new Request(`https://planner.example/climoptix/worker/jobs/${id}/slices?projectId=${id}`,{headers});
  assert.equal((await cfdWorkerProxy(get,`/climoptix/worker/jobs/${id}/slices`,'https://worker.example')).status,200);
  const post=new Request('https://planner.example/climoptix/worker/slice-data',{method:'POST',headers,body:'{}'});
  assert.equal((await cfdWorkerProxy(post,'/climoptix/worker/slice-data','https://worker.example')).status,200);
  assert.equal((await cfdWorkerProxy(get,'/climoptix/worker/slice-data','https://worker.example')).status,403);
  assert.equal((await cfdWorkerProxy(post,'/climoptix/worker/slice-data/execute','https://worker.example')).status,403);
});

test('result deletion uses the exact authenticated same-origin POST route',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const endpoint='/climoptix/worker/results/clear', url='https://planner.example'+endpoint, origin='https://worker.example';
  const headers={Authorization:'Bearer test-token','Content-Type':'application/json',Origin:'https://planner.example'};
  const body=JSON.stringify({projectId:'11111111-1111-4111-8111-111111111111',studyIds:['study-1']});
  let forwarded=0;
  globalThis.fetch=async(target,options)=>{
    forwarded++;
    assert.equal(target.href,origin+endpoint);
    assert.equal(options.headers.Authorization,'Bearer test-token');
    assert.equal(new TextDecoder().decode(options.body),body);
    return Response.json({cleared:true});
  };
  const post=(source=headers)=>new Request(url,{method:'POST',headers:source,body});
  assert.equal((await cfdWorkerProxy(post(),endpoint,origin)).status,200);
  assert.equal((await cfdWorkerProxy(post({...headers,Origin:'https://other.example'}),endpoint,origin)).status,403);
  assert.equal((await cfdWorkerProxy(post({...headers,Authorization:''}),endpoint,origin)).status,401);
  assert.equal((await cfdWorkerProxy(new Request(url,{headers}),endpoint,origin)).status,403);
  assert.equal((await cfdWorkerProxy(post(),endpoint+'/anything',origin)).status,403);
  assert.equal(forwarded,1);
});
