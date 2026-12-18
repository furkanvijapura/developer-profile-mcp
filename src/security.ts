// The checks that sit in front of the MCP handler. The SDK's HTTP entry is
// deliberately validation-free, so Origin validation, CORS and rate limiting
// all live here.
import { originValidationResponse } from '@modelcontextprotocol/server';

export interface Env {
  EXTRA_ALLOWED_ORIGINS?: string;
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

// Browser origins allowed to call the server, as hostnames. A request with no
// Origin header (every non-browser MCP client) always passes: Origin checks
// defend against a web page driving the server from someone's browser, and
// that is the only kind of caller that sends the header.
const ALLOWED_ORIGIN_HOSTS = ['furkanvijapura.com', 'www.furkanvijapura.com', 'furkanvijapura.github.io', 'claude.ai', 'claude.com', 'localhost', '127.0.0.1', '[::1]'];

export function allowedOriginHosts(env: Env): string[] {
  const extra = (env.EXTRA_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return [...ALLOWED_ORIGIN_HOSTS, ...extra];
}

/** A 403 when the request names an Origin that is not allowed, otherwise undefined. */
export function rejectedOrigin(request: Request, env: Env): Response | undefined {
  return originValidationResponse(request, allowedOriginHosts(env));
}

/** CORS headers for a request whose Origin has already passed validation. */
export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    // Echoed rather than listed: the 2026-07-28 revision mirrors request
    // fields into Mcp-* headers, and a fixed list would go stale with the spec.
    'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') ?? 'Content-Type, Accept, MCP-Protocol-Version',
    'Access-Control-Expose-Headers': 'MCP-Protocol-Version, Retry-After',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

// Used only when the Cloudflare rate limit binding is missing (local runs on
// another runtime). It counts per isolate, so it is a floor, not a guarantee.
const WINDOW_MS = 60_000;
const WINDOW_LIMIT = 120;
const windows = new Map<string, { start: number; count: number }>();

function allowedInMemory(key: string, now: number): boolean {
  const current = windows.get(key);
  if (!current || now - current.start >= WINDOW_MS) {
    if (windows.size > 5_000) windows.clear();
    windows.set(key, { start: now, count: 1 });
    return true;
  }
  current.count += 1;
  return current.count <= WINDOW_LIMIT;
}

/** A 429 when the caller is over the limit, otherwise undefined. */
export async function rateLimited(request: Request, env: Env): Promise<Response | undefined> {
  const key = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const allowed = env.RATE_LIMITER ? (await env.RATE_LIMITER.limit({ key })).success : allowedInMemory(key, Date.now());
  if (allowed) return undefined;
  return Response.json(
    { jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit reached: 120 requests a minute. Wait a minute and try again.' }, id: null },
    { status: 429, headers: { 'Retry-After': '60' } }
  );
}

/** Adds headers to a response without disturbing a streamed body. */
export function withHeaders(response: Response, headers: Record<string, string>): Response {
  const merged = new Headers(response.headers);
  for (const [name, value] of Object.entries(headers)) merged.set(name, value);
  merged.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: merged });
}
