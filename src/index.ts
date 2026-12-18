// Cloudflare Worker entry. Stateless: every MCP request gets a fresh server,
// answers from data bundled at build time, and leaves nothing behind.
//
//   POST /mcp              the MCP endpoint (Streamable HTTP)
//   GET  /mcp/server-card  machine-readable description of this server (SEP-2127)
//   GET  /health           liveness and what is being served
//   GET  /                 a short pointer to the documentation
import { createMcpHandler, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { counts, createServer, serverInfo } from './server.ts';
import { corsHeaders, rateLimited, rejectedOrigin, withHeaders, type Env } from './security.ts';
import data from './generated/profile.json' with { type: 'json' };

// Requests are a few hundred bytes of JSON; the largest allowed input is a
// 6,000 character role description. Anything bigger is not a real request.
const MAX_BODY_BYTES = 64 * 1024;

// The revision the handler serves natively. Earlier revisions are served by
// the SDK's stateless fallback, listed in SUPPORTED_PROTOCOL_VERSIONS.
const MODERN_PROTOCOL_VERSION = '2026-07-28';
const protocolVersions = [MODERN_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS.filter((v) => v !== MODERN_PROTOCOL_VERSION)];

const handler = createMcpHandler(createServer, {
  legacy: 'stateless',
  maxRequestBodySize: MAX_BODY_BYTES,
  // The data only changes when the Worker is redeployed, so nobody needs many
  // long-lived change subscriptions.
  maxSubscriptions: 16,
  onerror: (error) => console.error('mcp:', error.message),
});

const PUBLIC_GET = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'X-Content-Type-Options': 'nosniff' };

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body, null, 2) + '\n', {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...init.headers },
  });
}

function serverCard(endpoint: string): Response {
  return json(
    {
      $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
      name: serverInfo.name,
      version: serverInfo.version,
      title: serverInfo.title,
      description: serverInfo.description,
      websiteUrl: serverInfo.websiteUrl,
      remotes: [{ type: 'streamable-http', url: endpoint, supportedProtocolVersions: protocolVersions }],
    },
    { headers: { ...PUBLIC_GET, 'Content-Type': 'application/mcp-server-card+json', 'Cache-Control': 'public, max-age=3600' } }
  );
}

async function serveMcp(request: Request, env: Env): Promise<Response> {
  const badOrigin = rejectedOrigin(request, env);
  if (badOrigin) return withHeaders(badOrigin, {});

  const cors = corsHeaders(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  // A stateless server has no stream to open and no session to delete.
  if (request.method !== 'POST') {
    return withHeaders(Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. Send MCP requests as POST.' }, id: null }, { status: 405, headers: { Allow: 'POST, OPTIONS' } }), cors);
  }

  const limited = await rateLimited(request, env);
  if (limited) return withHeaders(limited, cors);

  return withHeaders(await handler.fetch(request), cors);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/mcp') return serveMcp(request, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: PUBLIC_GET });
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Method not allowed' }, { status: 405, headers: { ...PUBLIC_GET, Allow: 'GET, HEAD, OPTIONS' } });

    if (path === '/mcp/server-card') return serverCard(`${url.origin}/mcp`);

    if (path === '/health') {
      return json(
        { status: 'ok', server: serverInfo.name, version: serverInfo.version, protocolVersions, ...counts, dataUpdated: data.meta.lastUpdated },
        { headers: { ...PUBLIC_GET, 'Cache-Control': 'no-store' } }
      );
    }

    if (path === '/') {
      return json(
        {
          name: serverInfo.title,
          description: serverInfo.description,
          endpoint: `${url.origin}/mcp`,
          transport: 'Streamable HTTP',
          documentation: serverInfo.websiteUrl,
          serverCard: `${url.origin}/mcp/server-card`,
          health: `${url.origin}/health`,
        },
        { headers: PUBLIC_GET }
      );
    }

    return json({ error: 'Not found', documentation: serverInfo.websiteUrl }, { status: 404, headers: PUBLIC_GET });
  },
};
