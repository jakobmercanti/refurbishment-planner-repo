import { plansTestPage, PLANS_TEST_VERSION } from './plans-test-page.mjs';
import { plansPage, PLANS_PAGE_VERSION } from './plans-page.mjs';
import { cfdWorkerProxy } from './cfd-worker-proxy.mjs';
import { authProxy } from './auth-proxy.mjs';
export { PasswordAttempts } from './password-attempts.mjs';

const BASE = '/planner';
// Reviewed 2026-12-11 for this non-identifying, service-improvement counter only.
// See docs/ANALYTICS_2026-12-11.md before expanding this list or the event data.
const AGGREGATE_COUNT_COUNTRIES = new Set(['GB', 'US', 'CA', 'AU', 'NZ']);
const headers = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; worker-src 'self' blob:; font-src 'self' data:; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
};
function respond(response) { const out = new Response(response.body, response); for (const [k, v] of Object.entries(headers)) out.headers.set(k, v); return out; }
export default {
  async fetch(request, env) {
    // Only explicit HTTPS provider origins may extend the browser policy.
    const providerOrigins = [env.SUPABASE_URL, env.R2_ORIGIN].flatMap(value => {
      if (!value) return [];
      try { const provider = new URL(value); return provider.protocol === 'https:' && !provider.username && !provider.password ? [provider.origin] : []; }
      catch { return []; }
    });
    const secureRespond = response => {
      const out = respond(response);
      if (providerOrigins.length) out.headers.set('Content-Security-Policy', headers['Content-Security-Policy'].replace("connect-src 'self' blob:", `connect-src 'self' blob: ${providerOrigins.join(' ')}`).replace("img-src 'self' data: blob:", `img-src 'self' data: blob: ${providerOrigins.join(' ')}`));
      return out;
    };
    const url = new URL(request.url);
    if (url.pathname === '/planner-test' || url.pathname.startsWith('/planner-test/')) {
      url.pathname = BASE + url.pathname.slice('/planner-test'.length);
      if (url.pathname === BASE) url.pathname += '/';
      return Response.redirect(url, 308);
    }
    if (url.pathname === BASE) { url.pathname += '/'; return Response.redirect(url, 308); }
    if (url.pathname === BASE + '/index.html') { url.pathname = BASE + '/'; return Response.redirect(url, 308); }
    if (!url.pathname.startsWith(`${BASE}/`)) return new Response('Not found', { status: 404 });
    let path;
    try { path = decodeURIComponent(url.pathname.slice(BASE.length)); }
    catch { return respond(new Response('Invalid path', { status: 400 })); }
    // Canonicalise once before forwarding to the asset or API router.
    if (/[%?#\\\x00-\x20\x7f]/.test(path) || path.includes('//') || path.split('/').some(part => part === '.' || part === '..'))
      return respond(new Response('Invalid path', { status: 400 }));
    if (path.startsWith('/auth-api/')) return secureRespond(await authProxy(request, path.slice('/auth-api'.length), env));
    if (['GET', 'HEAD'].includes(request.method) && ((path === '/account/' || path === '/account') && url.searchParams.get('tab') === 'plans' || path === '/billing/' || path === '/billing')) {
      url.pathname = BASE + '/plans/';
      url.searchParams.delete('tab');
      return secureRespond(new Response(null, { status: 302, headers: { Location: url.href, 'Cache-Control': 'no-store' } }));
    }
    if (['GET', 'HEAD'].includes(request.method) && (path === '/plans/' || path === '/plans')) {
      let catalogue = null;
      if (request.method === 'GET' && env.ENGINEERING_API_ORIGIN) {
        try {
          const origin = new URL(env.ENGINEERING_API_ORIGIN);
          if (origin.protocol !== 'https:') throw new Error('Invalid API origin');
          const response = await fetch(new URL('/commercial/catalogue', origin), { signal: AbortSignal.timeout(5000), redirect: 'manual' });
          if (response.ok) catalogue = await response.json();
        } catch { /* Plan navigation remains available even when catalogue loading fails. */ }
      }
      return secureRespond(new Response(request.method === 'HEAD' ? null : plansPage(catalogue, url.searchParams), { headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, max-age=0', 'X-Robots-Tag': 'noindex', 'X-Plans-Page-Version': PLANS_PAGE_VERSION,
      } }));
    }
    if (path.startsWith('/engineering-api/')) {
      const endpoint = path.slice('/engineering-api'.length);
      if (endpoint === '/analytics/policy') {
        if (request.method !== 'GET') return respond(new Response('Method not allowed', { status: 405 }));
        // Only Cloudflare's trusted edge signal selects a reviewed region.
        // Do not trust caller country headers, retain country, or forward it.
        const mode = AGGREGATE_COUNT_COUNTRIES.has(request.cf?.country) ? 'aggregate' : 'consent';
        return respond(Response.json({ mode }, { headers: { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' } }));
      }
      if (endpoint.startsWith('/climoptix/worker/')) return secureRespond(await cfdWorkerProxy(request, endpoint, env.CFD_WORKER_ORIGIN));
      if (endpoint.startsWith('/commercial/')) {
        const privateRespond = response => {
          const out = secureRespond(response);
          out.headers.set('Cache-Control', 'private, no-store');
          return out;
        };
        const resource = endpoint.slice('/commercial'.length);
        const id = '[A-Za-z0-9_-]+';
        const routes = {
          GET: new RegExp(`^/(catalogue|summary|resume|projects(?:/${id})?|assets|assets/${id}/download|assets/local/${id}/download|ai-3d/status|ai-3d/jobs(?:/${id})?|renders(?:/${id})?)$`),
          POST: new RegExp(`^/(assets/upload|assets/${id}/finalize|ai-3d/references/upload|ai-3d/jobs|render-references/upload|renders|billing/checkout|billing/portal|billing/sync|stripe/webhook)$`),
          PUT: new RegExp(`^/(resume(?:/preference)?|projects/${id})$`),
          DELETE: new RegExp(`^/(resume|(?:projects|assets)/${id})$`),
        };
        if (!routes[request.method]?.test(resource)) return privateRespond(new Response('Forbidden', { status: 403 }));
        const webhook = resource === '/stripe/webhook';
        const publicCatalogue = resource === '/catalogue';
        if (!['GET', 'HEAD'].includes(request.method) && !webhook && request.headers.get('Origin') !== url.origin)
          return privateRespond(new Response('Forbidden', { status: 403 }));
        const authorization = request.headers.get('Authorization');
        if (!webhook && !publicCatalogue && !/^Bearer\s+\S+$/i.test(authorization || ''))
          return privateRespond(new Response('Authentication required', { status: 401 }));
        if (webhook && !request.headers.get('Stripe-Signature')) return privateRespond(new Response('Signature required', { status: 400 }));
        try {
          const upstream = new URL(env.ENGINEERING_API_ORIGIN);
          if (upstream.protocol !== 'https:') throw new Error('Invalid API origin');
          const limit = webhook ? 1_000_000 : resource === '/resume/preference' ? 1024 : resource === '/resume' ? 9 * 1024 * 1024 : 34_000_000;
          if (Number(request.headers.get('Content-Length') || 0) > limit) return privateRespond(new Response('Request too large', { status: 413 }));
          let body;
          if (request.body) {
            const reader = request.body.getReader();
            const chunks = [];
            let length = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              length += value.byteLength;
              if (length > limit) { await reader.cancel(); return privateRespond(new Response('Request too large', { status: 413 })); }
              chunks.push(value);
            }
            body = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
          }
          const forwarded = { 'Content-Type': 'application/json' };
          if (webhook) forwarded['Stripe-Signature'] = request.headers.get('Stripe-Signature');
          else if (authorization) forwarded.Authorization = authorization;
          const idempotency = request.headers.get('Idempotency-Key');
          if (!webhook && idempotency) forwarded['Idempotency-Key'] = idempotency.slice(0, 200);
          const result = await fetch(new URL(endpoint + url.search, upstream), { method: request.method, headers: forwarded, body, redirect: 'manual', signal: AbortSignal.timeout(25000) });
          if (result.status >= 300 && result.status < 400) throw new Error('Unexpected redirect');
          return privateRespond(result);
        } catch { return privateRespond(Response.json({ detail: 'Account services are temporarily unavailable.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })); }
      }
      if (endpoint === '/analytics/event') {
        if (request.method !== 'POST') return respond(new Response('Method not allowed', { status: 405 }));
        if (request.headers.get('Origin') !== url.origin || url.hostname !== 'www.freefloorplan3d.com')
          return respond(new Response('Forbidden', { status: 403 }));
        if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json')
          return respond(new Response('JSON required', { status: 415 }));
        if (!env.ANALYTICS_RATE_LIMIT?.limit) return respond(new Response('Unavailable', { status: 503 }));
        const rate = await env.ANALYTICS_RATE_LIMIT.limit({ key: 'freefloorplan3d:analytics:' + (request.headers.get('CF-Connecting-IP') || 'unknown') });
        if (!rate.success) return respond(new Response('Too many requests', { status: 429 }));
        if (Number(request.headers.get('Content-Length') || 0) > 256)
          return respond(new Response('Request too large', { status: 413 }));
        const reader = request.body?.getReader();
        if (!reader) return respond(new Response('JSON required', { status: 400 }));
        const chunks = [];
        let length = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > 256) { await reader.cancel(); return respond(new Response('Request too large', { status: 413 })); }
          chunks.push(value);
        }
        const body = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
        if (!env.ENGINEERING_API_ORIGIN) return respond(new Response('Unavailable', { status: 503 }));
        const upstream = new URL(env.ENGINEERING_API_ORIGIN);
        if (upstream.protocol !== 'https:') return respond(new Response('Unavailable', { status: 503 }));
        try {
          const result = await fetch(new URL('/analytics/event', upstream), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Origin': 'https://www.freefloorplan3d.com' },
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(5000),
          });
          return respond(new Response(null, { status: result.status === 204 ? 204 : 502, headers: { 'Cache-Control': 'no-store' } }));
        } catch {
          return respond(new Response('Unavailable', { status: 502, headers: { 'Cache-Control': 'no-store' } }));
        }
      }
      const readable = request.method === 'GET' && (
        /^\/(health|demo|settings|products)(\/[^/]+)?$/.test(endpoint)
        || /^\/catalog\/(categories|items|materials)(\/[^/]+)?(\/images\/\d+)?$/.test(endpoint)
        || /^\/catalog\/items\/[^/]+\/cfd(?:\.stl)?$/.test(endpoint)
        || endpoint === '/climoptix/capabilities'
      );
      const calculable = request.method === 'POST' && ['/rooms/validate', '/layout-checks', '/fit-checks', '/placements', '/climoptix/geometry', '/climoptix/prepare', '/climoptix/optimisation/prepare', '/climoptix/default-setup', '/climoptix/openfoam-settings', '/climoptix/thermal-envelope', '/climoptix/thermal-preview', '/climoptix/thermal-epw'].includes(endpoint);
      if (!readable && !calculable) return respond(Response.json({ detail: 'This operation is unavailable publicly.' }, { status: 403 }));
      if (calculable && request.headers.get('Origin') !== url.origin) return respond(new Response('Forbidden', { status: 403 }));
      if (!env.ENGINEERING_API_ORIGIN) return respond(Response.json({ detail: 'Engineering service is not configured.' }, { status: 503 }));
      const origin = new URL(env.ENGINEERING_API_ORIGIN);
      if (origin.protocol !== 'https:') return respond(new Response('Invalid API configuration', { status: 503 }));
      const target = new URL(endpoint + url.search, origin);
      try {
        let body;
        if (calculable && request.body) {
          const reader=request.body.getReader(),chunks=[];
          let length=0;
          while(true){
            const part=await reader.read();if(part.done)break;
            length+=part.value.byteLength;
            if(length>4*1024*1024){await reader.cancel();return respond(new Response('Request too large',{status:413}));}
            chunks.push(part.value);
          }
          body=new Uint8Array(length);let offset=0;
          for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.byteLength;}
        }
        const result = await fetch(target, { method: request.method, headers: { 'Content-Type': 'application/json' }, body, redirect: 'manual', signal: AbortSignal.timeout(25000) });
        if (result.status >= 300 && result.status < 400) throw new Error('Unexpected upstream redirect');
        const out = respond(result); out.headers.set('Cache-Control', 'no-store'); return out;
      } catch (error) { console.error('Engineering proxy failure:', error instanceof Error ? error.message : 'Unknown upstream error'); return respond(Response.json({ detail: 'Engineering service is temporarily unavailable. Your local project is safe.' }, { status: 502 })); }
    }
    if (!['GET', 'HEAD'].includes(request.method) || path.toLowerCase().startsWith('/fixture-studio')) return respond(new Response('Not found', { status: 404 }));
    if (path === '/plans-test/' || path === '/plans-test') {
      return secureRespond(new Response(request.method === 'HEAD' ? null : plansTestPage(), { headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'X-Robots-Tag': 'noindex',
        'X-Plans-Test-Version': PLANS_TEST_VERSION,
      } }));
    }
    url.pathname = path.endsWith('/') ? path + 'index.html' : path;
    const result = await env.ASSETS.fetch(new Request(url, { method: request.method, headers: request.headers }));
    const out = secureRespond(result);
    if (url.hostname !== 'www.freefloorplan3d.com' || result.status >= 400 || path !== '/') out.headers.set('X-Robots-Tag', 'noindex');
    if (path === '/' || path.endsWith('.html') || path.endsWith('.txt')) out.headers.set('Cache-Control', 'no-cache');
    return out;
  },
};
