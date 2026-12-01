import { DurableObject } from 'cloudflare:workers';
import { ApiRouter } from './apiRouter.js';
import { SqlStore, createDurableObjectDriver } from './store/Store.js';

const STATIC_CSP =
  "default-src 'self'; script-src 'self' https://secure.nmi.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://secure.nmi.com; frame-src https://secure.nmi.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://checkout.stripe.com https://connect.stripe.com";

function parseGeoEnforce(env) {
  const rawGeo = String(env?.GEO_ENFORCE ?? '').trim();
  return rawGeo !== '' ? rawGeo.toLowerCase() === 'true' : true;
}

function buildWorkerResponse(response) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(response.headers || {})) {
    if (Array.isArray(v)) {
      v.forEach((item) => headers.append(k, String(item)));
    } else if (v !== undefined && v !== null) {
      headers.set(k, String(v));
    }
  }
  return new Response(response.body !== null ? JSON.stringify(response.body) : null, {
    status: response.status,
    headers,
  });
}

/**
 * BlinkoCore Durable Object
 * Hosts single-writer SQLite state for accounts, SHA-256 ledger, per-user provably fair seeds,
 * deposits, orders, KYC submissions, and prize redemptions on Cloudflare Workers.
 */
export class BlinkoCore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = new SqlStore(createDurableObjectDriver(ctx.storage));
    const geoEnforce = parseGeoEnforce(env);
    this.router = new ApiRouter({ store: this.store, env: env || {}, geoEnforce });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const headers = Object.fromEntries(request.headers.entries());
    const body =
      request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS'
        ? await request.text()
        : '';

    const geo = {
      country: headers['x-cf-country'] || '',
      region: headers['x-cf-region'] || '',
    };
    const ip = headers['x-cf-ip'] || 'unknown';
    const isSecure = headers['x-cf-proto'] === 'https:';

    const response = await this.router.handleRequest(request.method, url.pathname, headers, body, {
      query: url.searchParams,
      geo,
      ip,
      isSecure,
    });

    return buildWorkerResponse(response);
  }
}

let fallbackRouter = null;
function getFallbackRouter(env) {
  if (!fallbackRouter) {
    const geoEnforce = parseGeoEnforce(env);
    fallbackRouter = new ApiRouter({ env: env || {}, geoEnforce });
  }
  return fallbackRouter;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      if (env && env.BLINKO_CORE) {
        const id = env.BLINKO_CORE.idFromName('global');
        const stub = env.BLINKO_CORE.get(id);
        const headers = new Headers(request.headers);
        // Strip client-spoofable internal headers before overwriting from trusted Cloudflare context
        headers.delete('x-cf-country');
        headers.delete('x-cf-region');
        headers.delete('x-cf-ip');
        headers.delete('x-cf-proto');
        headers.set('x-cf-country', String(request.cf?.country || ''));
        headers.set('x-cf-region', String(request.cf?.regionCode || ''));
        headers.set('x-cf-ip', request.headers.get('cf-connecting-ip') || 'unknown');
        headers.set('x-cf-proto', url.protocol);
        return stub.fetch(new Request(request, { headers }));
      }

      const router = getFallbackRouter(env);
      const headers = Object.fromEntries(request.headers.entries());
      const body =
        request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS'
          ? await request.text()
          : '';
      const response = await router.handleRequest(request.method, url.pathname, headers, body, {
        query: url.searchParams,
        geo: { country: request.cf?.country || '', region: request.cf?.regionCode || '' },
        ip: request.headers.get('cf-connecting-ip') || 'unknown',
        isSecure: url.protocol === 'https:',
      });
      return buildWorkerResponse(response);
    }

    if (env && env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      const newHeaders = new Headers(assetRes.headers);
      newHeaders.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
      newHeaders.set('X-Content-Type-Options', 'nosniff');
      newHeaders.set('X-Frame-Options', 'DENY');
      newHeaders.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      newHeaders.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
      newHeaders.set('Cross-Origin-Opener-Policy', 'same-origin');
      newHeaders.set('X-Permitted-Cross-Domain-Policies', 'none');
      newHeaders.set('Content-Security-Policy', STATIC_CSP);
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers: newHeaders,
      });
    }

    return new Response('Not Found', { status: 404 });
  },
};
