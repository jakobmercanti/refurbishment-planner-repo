import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './planner-worker.mjs';
import { PLANS_PAGE_VERSION } from './plans-page.mjs';

const origin = 'https://www.freefloorplan3d.com';
test('aggregate policy allows reviewed countries only, ignores forged headers, and is never cached', async () => {
  const cases = [
    ['GB', 'aggregate'], ['US', 'aggregate'], ['CA', 'aggregate'],
    ['AU', 'aggregate'], ['NZ', 'aggregate'],
    ['FR', 'consent'], ['DE', 'consent'], ['IE', 'consent'],
    ['NO', 'consent'], ['CH', 'consent'], ['BR', 'consent'],
    ['IN', 'consent'], ['XX', 'consent'], ['T1', 'consent'],
    ['us', 'consent'], ['', 'consent'], [null, 'consent'], [undefined, 'consent'],
  ];
  for (const [country, mode] of cases) {
    const request = new Request(origin + '/planner/engineering-api/analytics/policy', { headers: { 'CF-IPCountry': 'GB' } });
    if (country !== undefined) Object.defineProperty(request, 'cf', { value: { country } });
    const response = await worker.fetch(request, {});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual(await response.json(), { mode }, String(country));
  }
});
test('action relay strips visitor credentials and headers before forwarding the fixed payload', async () => {
  const previous = globalThis.fetch;
  const body = JSON.stringify({ event: 'floorplan_downloaded', format: 'pdf' });
  let forwarded = 0;
  try {
    globalThis.fetch = async (target, options) => {
      forwarded++;
      assert.equal(String(target), 'https://example.up.railway.app/analytics/event');
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json', Origin: origin });
      assert.equal(new TextDecoder().decode(options.body), body);
      return new Response(null, { status: 204 });
    };
    const response = await worker.fetch(new Request(origin + '/planner/engineering-api/analytics/event', {
      method: 'POST', body, headers: { Origin: origin, 'Content-Type': 'application/json',
        Cookie: 'private=value', Authorization: 'Bearer private-token', Referer: origin + '/private-plan',
        'User-Agent': 'private-browser', 'CF-Connecting-IP': '192.0.2.1' },
    }), { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app', ANALYTICS_RATE_LIMIT: { limit: async () => ({ success: true }) } });
    assert.equal(response.status, 204);
    assert.equal(forwarded, 1);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  } finally { globalThis.fetch = previous; }
});
test('fixture admin pages are blocked before any asset lookup, including encoded paths', async () => {
  const env = { ASSETS: { fetch: async () => assert.fail('Admin routes must never reach the asset store') } };
  for (const path of ['fixture-studio/', '%66ixture-studio/', 'FIXTURE-STUDIO/', '%2566ixture-studio/']) {
    const response = await worker.fetch(new Request(origin + '/planner/' + path), env);
    assert.ok([400, 404].includes(response.status), path);
  }
});
test('normal Plans uses the proven plain navigation without app assets or framework scripts', async () => {
  const response = await worker.fetch(new Request(origin + '/planner/plans/?plan=studio'), { ASSETS: { fetch: async () => { throw new Error('Must bypass planner assets'); } } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store, max-age=0');
  assert.equal(response.headers.get('X-Plans-Page-Version'), PLANS_PAGE_VERSION);
  assert.match(PLANS_PAGE_VERSION, /^plans-\d{8}-v\d+$/);
  const html = await response.text();
  assert.ok(!html.includes('/_next/'));
  assert.ok(html.includes('Continue with Pro'));
  assert.ok(html.includes('Compare plans'));
  assert.ok(html.match(/data-plan="free"[\s\S]*?<li>Electrical Layout module<\/li>/));
  assert.ok(html.includes('No account is required for these local tools.'));
  assert.ok(html.includes('<li>Heating Layout module</li>'));
  assert.ok(html.includes('<li>Energy &amp; Insulation / EPC retrofit planning</li>'));
  assert.ok(html.includes('do not produce an official EPC'));
  assert.doesNotMatch(html, /AI render|Medium renders|High renders|render packs|rendering allowance/i);
  assert.equal((html.match(/<article class="card/g) ?? []).length, 3);
  for (const tier of ['studio']) {
    assert.ok(html.includes(`name="plan" value="${tier}"`));
  }
  assert.ok(!html.includes('checkout directly'));
  assert.ok(html.includes('Cancel monthly subscriptions anytime'));
  assert.ok(html.includes('/commercial/billing/sync'));
  assert.ok(html.includes("input.form.action='/planner/account/'"));
});

test('checkout success and billing return include an immediate way back to the planner', async () => {
  for (const query of ['checkout=success', 'checkout=cancelled', 'billing=updated']) {
    const html = await (await worker.fetch(new Request(origin + '/planner/plans/?' + query), {})).text();
    assert.ok(html.includes('id="billing-notice"'));
    assert.ok(html.includes('<a class="button" href="/planner/">Back to planner</a>'));
    assert.ok(html.includes('Cancellation confirmed. Your subscription will not renew.'));
  }
});

test('old Plans bookmarks and Stripe billing returns preserve checkout state', async () => {
  for (const path of ['/account/?tab=plans&plan=pro', '/billing/?checkout=cancelled', '/billing/?checkout=success']) {
    const response = await worker.fetch(new Request(origin + '/planner' + path), {});
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const destination = new URL(response.headers.get('Location'));
    assert.equal(destination.pathname, '/planner/plans/');
    assert.equal(destination.searchParams.has('tab'), false);
    const original = new URL(origin + '/planner' + path);
    for (const key of ['plan', 'checkout']) assert.equal(destination.searchParams.get(key), original.searchParams.get(key));
  }
});

test('plain normal plans use live catalogue data safely and fall back on service failure', async () => {
  const previous = globalThis.fetch;
  const env = { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app' };
  try {
    globalThis.fetch = async url => {
      assert.equal(String(url), env.ENGINEERING_API_ORIGIN + '/commercial/catalogue');
      return Response.json({ plans: [{ plan_key: 'studio', name:'<script>unsafe</script>', monthly_price_pence:3099, storage_limit_bytes:1024**3, asset_limit:1, project_limit:2, included_medium:3, included_high:0 }], packs:[], billing_enabled:true });
    };
    const html = await (await worker.fetch(new Request(origin + '/planner/plans/'), env)).text();
    assert.ok(html.includes('£30.99'));
    assert.ok(!html.includes('unsafe')); // Public product labels are fixed, even on stale/malicious catalogue responses.
    assert.ok(!html.includes('<script>unsafe</script>'));
    globalThis.fetch = async () => { throw new Error('Offline'); };
    const fallback = await (await worker.fetch(new Request(origin + '/planner/plans/'), env)).text();
    assert.ok(fallback.includes('£29.99'));
    assert.ok(fallback.includes('name="plan" value="studio"'));
  } finally { globalThis.fetch = previous; }
});
test('plain plans test bypasses app assets, disables caching and wires every tier', async () => {
  const env = { ASSETS: { fetch: async () => { throw new Error('Diagnostic page must not depend on app assets'); } } };
  const response = await worker.fetch(new Request(origin + '/planner/plans-test/'), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store, max-age=0');
  assert.equal(response.headers.get('X-Plans-Test-Version'), 'plans-test-20261002-v1');
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex');
  const html = await response.text();
  assert.ok(!html.includes('/_next/'));
  assert.ok(html.includes('plans-test-20261002-v1'));
  for (const tier of ['studio']) {
    assert.ok(html.includes(`href="/planner/checkout/?plan=${tier}"`));
    assert.ok(html.includes(`name="plan" value="${tier}"`));
  }
  assert.equal((html.match(/action="\/planner\/checkout\/" method="get"/g) ?? []).length, 1);
  const head = await worker.fetch(new Request(origin + '/planner/plans-test/', { method: 'HEAD' }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});
test('exported account pages and explicit provider CSP origins work', async () => {
  const env = { SUPABASE_URL: 'https://project.supabase.co', R2_ORIGIN: 'https://account.r2.cloudflarestorage.com', ASSETS: { fetch: async request => new Response(new URL(request.url).pathname) } };
  const response = await worker.fetch(new Request(origin + '/planner/account/'), env);
  assert.equal(await response.text(), '/account/index.html');
  assert(response.headers.get('Content-Security-Policy').includes(env.SUPABASE_URL));
  assert(response.headers.get('Content-Security-Policy').includes(env.R2_ORIGIN));
  env.SUPABASE_URL = 'http://unsafe.example';
  assert(!(await worker.fetch(new Request(origin + '/planner/'), env)).headers.get('Content-Security-Policy').includes('unsafe.example'));
});
test('commercial proxy forwards only bearer credentials and exact webhook bytes', async () => {
  const env = { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app' };
  const base = origin + '/planner/engineering-api/commercial';
  assert.equal((await worker.fetch(new Request(base + '/summary'), env)).status, 401);
  assert.equal((await worker.fetch(new Request(base + '/admin', { headers: { Authorization: 'Bearer jwt' } }), env)).status, 403);
  assert.equal((await worker.fetch(new Request(base + '/billing/portal', { method: 'POST', headers: { Authorization: 'Bearer jwt', Origin: 'https://foreign.example' }, body: '{}' }), env)).status, 403);
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = async (target, options) => {
      assert.equal(String(target), env.ENGINEERING_API_ORIGIN + '/commercial/summary');
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer jwt' });
      return Response.json({ plan: 'free' });
    };
    const response = await worker.fetch(new Request(base + '/summary', { headers: { Authorization: 'Bearer jwt', Cookie: 'private=value' } }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    globalThis.fetch = async (target, options) => {
      assert.equal(String(target), env.ENGINEERING_API_ORIGIN + '/commercial/stripe/webhook');
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json', 'Stripe-Signature': 'signed' });
      assert.equal(new TextDecoder().decode(options.body), '{ "raw": true }');
      return Response.json({ status: 'processed' });
    };
    assert.equal((await worker.fetch(new Request(base + '/stripe/webhook', { method: 'POST', headers: { 'Stripe-Signature': 'signed' }, body: '{ "raw": true }' }), env)).status, 200);
    assert.equal((await worker.fetch(new Request(base + '/stripe/webhook', { method: 'POST', headers: { 'Stripe-Signature': 'signed', 'Content-Length': '1000001' }, body: '{}' }), env)).status, 413);
  } finally { globalThis.fetch = previous; }
});
test('the canonical planner path serves assets, legacy paths redirect, and admin routes stay blocked', async () => {
  const requested = [];
  const env = { ASSETS: { fetch: async request => { requested.push(new URL(request.url).pathname); return new Response('planner'); } } };
  assert.equal((await worker.fetch(new Request(origin + '/'), env)).status, 404);
  const legacy = await worker.fetch(new Request(origin + '/planner-test/'), env);
  assert.equal(legacy.status, 308);
  assert.equal(legacy.headers.get('location'), origin + '/planner/');
  const response = await worker.fetch(new Request(origin + '/planner/'), env);
  assert.equal(await response.text(), 'planner');
  const csp = response.headers.get('Content-Security-Policy');
  for (const host of ['www.googletagmanager.com', 'www.googleadservices.com', 'googleads.g.doubleclick.net', 'pagead2.googlesyndication.com', 'www.google.co.uk']) assert(!csp.includes(host), host);
  assert.deepEqual(requested, ['/index.html']);
  assert.equal((await worker.fetch(new Request(origin + '/planner/fixture-studio/'), env)).status, 404);
  for (const path of ['/catalog/items', '/settings', '/projects']) {
    assert.equal((await worker.fetch(new Request(origin + '/planner/engineering-api' + path, { method: 'POST', body: '{}' }), env)).status, 403);
  }
});
test('catalogue CFD mesh and STL reads pass through without opening catalogue writes', async () => {
  const previous = globalThis.fetch, forwarded = [];
  const env = { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app' };
  try {
    globalThis.fetch = async (url, options) => {
      forwarded.push({ url: String(url), options });
      return String(url).endsWith('.stl')
        ? new Response('solid catalogue_cfd_mm', { headers: { 'Content-Type': 'model/stl', 'Content-Disposition': 'attachment; filename="catalogue-cfd-mm.stl"' } })
        : Response.json({ units: 'mm', profile: 'table' });
    };
    const base = origin + '/planner/engineering-api/catalog/items/example/cfd';
    const json = await worker.fetch(new Request(base), env);
    assert.equal(json.status, 200);
    assert.deepEqual(await json.json(), { units: 'mm', profile: 'table' });
    const stl = await worker.fetch(new Request(base + '.stl'), env);
    assert.equal(stl.status, 200);
    assert.match(stl.headers.get('Content-Type'), /model\/stl/);
    assert.match(stl.headers.get('Content-Disposition'), /attachment/);
    assert.equal(forwarded[0].url, 'https://example.up.railway.app/catalog/items/example/cfd');
    for (const method of ['POST', 'PUT', 'DELETE'])
      assert.equal((await worker.fetch(new Request(base, { method }), env)).status, 403);
    assert.equal((await worker.fetch(new Request(base + '/delete'), env)).status, 403);
    assert.equal(forwarded.length, 2);
  } finally { globalThis.fetch = previous; }
});

test('engineering proxy rejects foreign origins and strips credentials', async () => {
  const env = { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app' };
  const endpoint = origin + '/planner/engineering-api/rooms/validate';
  assert.equal((await worker.fetch(new Request(endpoint, { method: 'POST', headers: { Origin: 'https://foreign.example' }, body: '{}' }), env)).status, 403);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(String(url), 'https://example.up.railway.app/rooms/validate');
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
      return Response.json({ valid: true });
    };
    const response = await worker.fetch(new Request(endpoint, { method: 'POST', headers: { Origin: origin, Cookie: 'private=value', Authorization: 'Bearer private' }, body: '{}' }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  } finally { globalThis.fetch = originalFetch; }
});

test('Climoptix proxy exposes only preparation and capabilities, never run/job operations', async () => {
  const env = { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app' };
  const base = origin + '/planner/engineering-api/climoptix';
  const originalFetch = globalThis.fetch, forwarded = [];
  try {
    globalThis.fetch = async (url, options) => {
      forwarded.push(String(url));
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
      return Response.json({ preparationOnly: true });
    };
    assert.equal((await worker.fetch(new Request(base + '/capabilities'), env)).status, 200);
    for (const unsafe of ['/run', '/jobs', '/prepare/run', '/optimize', '/capabilities/delete']) {
      for (const method of ['GET', 'POST', 'DELETE'])
        assert.equal((await worker.fetch(new Request(base + unsafe, { method }), env)).status, 403);
    }
    assert.equal((await worker.fetch(new Request(base + '/prepare', { method: 'POST', body: '{}' }), env)).status, 403);
    assert.equal((await worker.fetch(new Request(base + '/prepare', {
      method: 'POST', body: '{}', headers: { Origin: 'https://foreign.example' },
    }), env)).status, 403);
    const response = await worker.fetch(new Request(base + '/prepare', {
      method: 'POST', body: '{}', headers: { Origin: origin, Cookie: 'private=x', Authorization: 'Bearer private' },
    }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(forwarded, [env.ENGINEERING_API_ORIGIN + '/climoptix/capabilities', env.ENGINEERING_API_ORIGIN + '/climoptix/prepare']);
  } finally { globalThis.fetch = originalFetch; }
});

for (const operation of ['geometry', 'default-setup', 'thermal-envelope', 'thermal-preview', 'thermal-epw', 'optimisation/prepare']) test('Climoptix ' + operation + ' is same-origin POST-only, strips credentials and bypasses caching', async () => {
  const env = { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app' };
  const endpoint = origin + '/planner/engineering-api/climoptix/' + operation;
  for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await worker.fetch(new Request(endpoint, { method }), env)).status, 403);
  for (const source of [undefined, 'https://foreign.example']) assert.equal((await worker.fetch(new Request(endpoint, { method: 'POST', headers: source ? { Origin: source } : {}, body: '{}' }), env)).status, 403);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (target, options) => {
      assert.equal(String(target), env.ENGINEERING_API_ORIGIN + '/climoptix/' + operation);
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
      assert.equal(new TextDecoder().decode(options.body), '{"project":{}}');
      return Response.json({ kind: 'ClimoptixBuildingView' });
    };
    const response = await worker.fetch(new Request(endpoint, { method: 'POST', headers: { Origin: origin, Cookie: 'private=x', Authorization: 'Bearer private' }, body: '{"project":{}}' }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), { kind: 'ClimoptixBuildingView' });
  } finally { globalThis.fetch = originalFetch; }
});

for (const operation of ['prepare', 'geometry', 'optimisation/prepare']) test('Climoptix ' + operation + ' streamed bodies are bounded without relying on Content-Length', async () => {
  const env = { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app' };
  const endpoint = origin + '/planner/engineering-api/climoptix/' + operation;
  const originalFetch = globalThis.fetch;
  let cancelled = false, reads = 0;
  try {
    globalThis.fetch = async () => { throw new Error('Oversized body must not reach the backend'); };
    const stream = new ReadableStream({
      pull(controller) { reads++; controller.enqueue(new Uint8Array(1024 * 1024)); },
      cancel() { cancelled = true; },
    });
    const response = await worker.fetch(new Request(endpoint, {
      method: 'POST', headers: { Origin: origin }, body: stream, duplex: 'half',
    }), env);
    assert.equal(response.status, 413);
    assert.equal(cancelled, true);
    assert.ok(reads <= 7, 'Abort the stream as soon as it exceeds 4 MiB');
  } finally { globalThis.fetch = originalFetch; }
});

test('Foamlib settings export is same-origin POST-only, strips credentials and preserves ZIP data', async () => {
  const env = { ENGINEERING_API_ORIGIN: 'https://example.up.railway.app' };
  const endpoint = origin + '/planner/engineering-api/climoptix/openfoam-settings';
  for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await worker.fetch(new Request(endpoint, { method }), env)).status, 403);
  assert.equal((await worker.fetch(new Request(endpoint, { method: 'POST', body: '{}' }), env)).status, 403);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (target, options) => {
      assert.equal(String(target), env.ENGINEERING_API_ORIGIN + '/climoptix/openfoam-settings');
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
      return new Response(new Uint8Array([80,75,3,4]), {headers:{'Content-Type':'application/zip'}});
    };
    const response = await worker.fetch(new Request(endpoint, { method:'POST', headers:{Origin:origin,Authorization:'Bearer private',Cookie:'private=value'}, body:'{}' }), env);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('Content-Type'),'application/zip');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())],[80,75,3,4]);
    assert.equal(response.headers.get('Cache-Control'),'no-store');
  } finally { globalThis.fetch = originalFetch; }
});


test('quoted Climoptix plan never appears free or submits a zero-price checkout',async()=>{
 const html=await (await worker.fetch(new Request(origin+'/planner/plans/'),{})).text();
 const card=html.match(/<article[^>]*data-plan="climoptix_unlimited"[\s\S]*?<\/article>/)?.[0];assert.ok(card);
 assert.match(card,/Price on request/);assert.match(card,/Request a quote/);assert.doesNotMatch(card,/£0|Free forever|<form|name="plan"/);
 assert.match(html,/10 completed simulations per week/);assert.match(html,/1,000,000 cells per simulation/);
 assert.match(html,/free and unlimited for everyone/);assert.doesNotMatch(html,/up to 5 activities|Studio includes unlimited PlannerBuild/);
});
