const WEB_HOSTS = new Set(['heygrabit.com', 'www.heygrabit.com']);
const API_HOST = 'api.heygrabit.com';
const LOCAL_STAGING_HOSTS = new Set(['localhost', '127.0.0.1']);
// The API trusts EDGE_CLIENT_IP_HEADER only when EDGE_SECRET_HEADER matches its
// EDGE_PROXY_SHARED_SECRET (apps/api/src/common/request-ip.ts).
export const EDGE_SECRET_HEADER = 'x-grabit-edge-secret';
export const EDGE_CLIENT_IP_HEADER = 'x-grabit-client-ip';
const ORIGIN_ROUTE_HEADER = 'x-grabit-origin-secret';
const CLOUD_RUN_AFFINITY_COOKIE = 'GAESA';

const AX_READ_PATH = '/api/v1/internal/ax';

/**
 * The AX read route (apps/api/src/modules/ax-read) exports business tables to
 * the company's internal platform. Besides its bearer secret, it is reachable
 * only from the addresses in AX_READ_ALLOWED_IPS (comma-separated, exact
 * match on the visitor IP Cloudflare observed). Express matches routes
 * case-insensitively, so the path is compared after decoding, lowercasing and
 * collapsing repeated slashes.
 */
export function isAxReadPath(pathname: string): boolean {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Malformed escapes never match an Express route; compare the raw path.
  }
  const normalized = decoded.toLowerCase().replace(/\/+/g, '/');
  return normalized === AX_READ_PATH || normalized.startsWith(`${AX_READ_PATH}/`);
}

export function isAllowedAxReader(request: Request, allowed: string | undefined): boolean {
  const clientIp = request.headers.get('cf-connecting-ip')?.trim().toLowerCase();
  if (!clientIp) return false;
  return (allowed ?? '')
    .split(',')
    .map(ip => ip.trim().toLowerCase())
    .some(ip => ip.length > 0 && ip === clientIp);
}

function isSocketPath(pathname: string): boolean {
  return pathname === '/socket.io' || pathname.startsWith('/socket.io/');
}

function isAffinityCookie(cookie: string): boolean {
  return cookie.slice(0, cookie.indexOf('=')).trim() === CLOUD_RUN_AFFINITY_COOKIE;
}

function removeApiAffinity(request: Request): void {
  const cookie = request.headers.get('cookie');
  if (!cookie) return;
  const retained = cookie.split(';').map(part => part.trim()).filter(part => !isAffinityCookie(part));
  if (retained.length > 0) request.headers.set('cookie', retained.join('; '));
  else request.headers.delete('cookie');
}

function preserveSocketAffinityCookie(response: Response): Response {
  const cookies = response.headers.getSetCookie();
  const retained = cookies.filter(cookie => !isAffinityCookie(cookie));
  if (cookies.length === retained.length) return response;
  const headers = new Headers(response.headers);
  headers.delete('set-cookie');
  for (const cookie of retained) headers.append('set-cookie', cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isApiPath(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/socket.io' ||
    pathname.startsWith('/socket.io/')
  );
}

export function resolveOrigin(
  hostname: string,
  pathname: string,
  env: Env,
): string | null {
  const normalizedHostname = hostname.toLowerCase();
  if (WEB_HOSTS.has(normalizedHostname)) {
    return env.WEB_ORIGIN;
  }
  if (normalizedHostname === API_HOST) {
    return env.API_ORIGIN;
  }
  if (
    env.ALLOW_STAGING_HOSTS === 'true' &&
    (
      LOCAL_STAGING_HOSTS.has(normalizedHostname) ||
      normalizedHostname.endsWith('.workers.dev')
    )
  ) {
    return isApiPath(pathname) ? env.API_ORIGIN : env.WEB_ORIGIN;
  }
  return null;
}

export function buildOriginRequest(
  request: Request,
  origin: string,
  edgeSecret?: string,
  routeKey?: string,
): Request {
  const incomingUrl = new URL(request.url);
  const targetUrl = new URL(origin);
  targetUrl.pathname = incomingUrl.pathname;
  targetUrl.search = incomingUrl.search;

  const originRequest = new Request(new Request(targetUrl, request), { redirect: 'manual' });
  originRequest.headers.delete(ORIGIN_ROUTE_HEADER);
  if (routeKey) originRequest.headers.set(ORIGIN_ROUTE_HEADER, routeKey);
  originRequest.headers.delete('host');
  originRequest.headers.set('x-forwarded-host', incomingUrl.host);
  originRequest.headers.set('x-forwarded-proto', 'https');
  originRequest.headers.set('x-forwarded-port', '443');

  // Never relay a visitor-supplied value for the edge identity headers.
  originRequest.headers.delete(EDGE_SECRET_HEADER);
  originRequest.headers.delete(EDGE_CLIENT_IP_HEADER);
  const secret = edgeSecret?.trim();
  if (secret) {
    originRequest.headers.set(EDGE_SECRET_HEADER, secret);
    // Cloudflare sets cf-connecting-ip on the inbound request to the visitor IP.
    const clientIp = request.headers.get('cf-connecting-ip')?.trim();
    if (clientIp) {
      originRequest.headers.set(EDGE_CLIENT_IP_HEADER, clientIp);
    }
  }
  return originRequest;
}

export function rewriteOriginRedirect(
  response: Response,
  origin: string,
  publicOrigin: string,
): Response {
  const location = response.headers.get('location');
  if (!location) {
    return response;
  }

  const originUrl = new URL(origin);
  const redirectUrl = new URL(location, originUrl);
  if (redirectUrl.origin !== originUrl.origin) {
    return response;
  }

  const publicUrl = new URL(publicOrigin);
  redirectUrl.protocol = publicUrl.protocol;
  redirectUrl.host = publicUrl.host;

  const headers = new Headers(response.headers);
  headers.set('location', redirectUrl.toString());
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function proxy(request: Request, env: Env): Promise<Response> {
  const incomingUrl = new URL(request.url);
  const origin = resolveOrigin(incomingUrl.hostname, incomingUrl.pathname, env);
  if (!origin) {
    return new Response('Unsupported host', {
      status: 421,
      headers: { 'cache-control': 'no-store' },
    });
  }

  // Unset AX_READ_ALLOWED_IPS keeps the route closed. 404 hides it from everyone else.
  if (origin === env.API_ORIGIN && isAxReadPath(incomingUrl.pathname) && !isAllowedAxReader(request, env.AX_READ_ALLOWED_IPS)) {
    return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } });
  }

  // Only the API consumes the edge identity headers; keep the secret off the Web origin.
  const edgeSecret = origin === env.API_ORIGIN ? env.EDGE_PROXY_SHARED_SECRET : undefined;
  const protectedOrigin = ['web.origin.heygrabit.com', 'api.origin.heygrabit.com'].includes(new URL(origin).hostname);
  if (protectedOrigin && !env.ORIGIN_ROUTE_KEY) {
    return new Response('Origin authentication unavailable', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  const originRequest = buildOriginRequest(request, origin, edgeSecret, protectedOrigin ? env.ORIGIN_ROUTE_KEY : undefined);
  // Stateless API calls may use any instance. Only Socket.IO polling/upgrade
  // needs Cloud Run affinity; API responses must not replace that socket cookie.
  const isolateApi = origin === env.API_ORIGIN && !isSocketPath(incomingUrl.pathname);
  if (isolateApi) removeApiAffinity(originRequest);
  const response = await fetch(originRequest);
  const routedResponse = isolateApi ? preserveSocketAffinityCookie(response) : response;
  return rewriteOriginRedirect(routedResponse, origin, incomingUrl.origin);
}

export default {
  fetch(request, env) {
    return proxy(request, env);
  },
} satisfies ExportedHandler<Env>;
