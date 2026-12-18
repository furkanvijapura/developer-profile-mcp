// End-to-end check of a running server, local or deployed:
//
//   node test/smoke.mjs                                  -> http://localhost:8787/mcp
//   node test/smoke.mjs https://<name>.workers.dev/mcp
//   node test/smoke.mjs <url> --rate-limit               also proves the 429 (uses up a minute's budget)
//
// It talks to the server the way real clients do: once with the official MCP
// client (which negotiates the newest revision both sides share), and once
// with a hand-written 2025-era handshake, so both generations are covered.
// Exits non-zero on the first failure.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';

const args = process.argv.slice(2);
const endpoint = args.find((a) => a.startsWith('http')) ?? 'http://localhost:8787/mcp';
const origin = new URL(endpoint).origin;
const testRateLimit = args.includes('--rate-limit');

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    const note = await fn();
    passed += 1;
    console.log(`  ok    ${name}${note ? `  (${note})` : ''}`);
  } catch (error) {
    failures.push(name);
    console.log(`  FAIL  ${name}\n        ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const post = (body, headers = {}) =>
  fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

/** Reads a JSON-RPC reply whether the server answered as JSON or as an SSE stream. */
async function rpc(response) {
  const text = await response.text();
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const line = text.split('\n').filter((l) => l.startsWith('data:')).pop();
    return JSON.parse(line.slice(5));
  }
  return JSON.parse(text);
}

console.log(`\nServer: ${endpoint}\n`);

// ----------------------------- plain HTTP faces -----------------------------
console.log('HTTP');

let health;
await check('GET /health reports what is served', async () => {
  const res = await fetch(`${origin}/health`);
  assert(res.status === 200, `status ${res.status}`);
  health = await res.json();
  assert(health.status === 'ok', 'status is not ok');
  return `${health.tools} tools, ${health.documents} documents, ${health.prompts} prompts, ${health.skills} skills`;
});

await check('GET /mcp/server-card returns a valid server card', async () => {
  const res = await fetch(`${endpoint}/server-card`);
  assert(res.status === 200, `status ${res.status}`);
  assert(res.headers.get('content-type')?.includes('application/mcp-server-card+json'), 'wrong media type');
  assert(res.headers.get('access-control-allow-origin') === '*', 'card must be readable cross-origin');
  const card = await res.json();
  assert(/^[a-z0-9.-]+\/[a-z0-9._-]+$/i.test(card.name), `name "${card.name}" is not reverse-DNS with one slash`);
  assert(card.description.length <= 100, 'description is over 100 characters');
  assert(card.remotes?.[0]?.type === 'streamable-http' && card.remotes[0].url === endpoint, 'remote does not point at this endpoint');
  return card.name;
});

// ------------------------------ modern client -------------------------------
/** The whole client-facing surface, run once per protocol generation. */
async function clientSuite(label, mode, expectedEra, thorough) {
// Answers from the first pass, reused so the suite stays inside the rate limit.
const answers = {};
console.log(`\nMCP, official client, ${label}`);

const client = new Client({ name: 'furkan-vijapura-mcp-smoke-test', version: '1.0.0' }, { versionNegotiation: { mode } });
await check('connects and negotiates a protocol version', async () => {
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint)));
  const info = client.getServerVersion();
  assert(info?.name, 'no server info');
  assert(client.getInstructions(), 'no server instructions');
  assert(client.getProtocolEra() === expectedEra, `expected the ${expectedEra} era, got ${client.getProtocolEra()}`);
  return `${info.name} ${info.version}, protocol ${client.getNegotiatedProtocolVersion()}`;
});

let tools = [];
await check('lists the tools, each read-only and titled', async () => {
  tools = (await client.listTools()).tools;
  assert(tools.length === health.tools, `expected ${health.tools} tools, got ${tools.length}`);
  for (const t of tools) {
    assert(t.name.length <= 64, `${t.name}: name over 64 characters`);
    assert(t.title && t.description, `${t.name}: missing title or description`);
    assert(t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false, `${t.name}: missing read-only annotations`);
    assert(t.outputSchema, `${t.name}: no output schema`);
  }
  return tools.map((t) => t.name).join(', ');
});

const toolCalls = {
  get_developer_profile: [{}],
  get_engineering_experience: [{}, { current_only: true }],
  get_education_and_certifications: [{}],
  get_technical_skills: [{}, { tier: 'core' }, { tier: 'tools' }],
  get_mobile_engineering_expertise: [{}, { platform: 'ios' }, { platform: 'flutter' }, { platform: 'android' }],
  get_ai_engineering_expertise: [{}],
  get_project_portfolio: [{}, { platform: 'android' }, { case_studies_only: true }, { search: 'camera' }, { search: 'no such words here' }],
  get_project_details: [{ project: 'noize' }, { project: 'Avenu: The Real Estate Camera' }, { project: 'cardwhale' }],
  get_development_capabilities: [{}],
  get_contact_information: [{}],
};

for (const [name, calls] of Object.entries(toolCalls)) {
  await check(`${name} answers with structured content`, async () => {
    for (const input of thorough ? calls : calls.slice(0, 1)) {
      const result = await client.callTool({ name, arguments: input });
      answers[name] ??= result.structuredContent;
      assert(!result.isError, `${JSON.stringify(input)} returned an error: ${result.content?.[0]?.text}`);
      assert(result.structuredContent?.source && result.structuredContent?.lastUpdated, `${JSON.stringify(input)}: no provenance`);
      assert(result.content?.[0]?.type === 'text', `${JSON.stringify(input)}: no text fallback`);
    }
    return thorough ? `${calls.length} call${calls.length > 1 ? 's' : ''}` : undefined;
  });
}

await check('every tool the server lists was exercised', async () => {
  const untested = tools.map((t) => t.name).filter((n) => !toolCalls[n]);
  assert(untested.length === 0, `not covered: ${untested.join(', ')}`);
});

if (thorough) await check('filters do what they say', async () => {
  const current = (await client.callTool({ name: 'get_engineering_experience', arguments: { current_only: true } })).structuredContent;
  assert(current.roles.length === 1 && current.roles[0].current, 'current_only did not return exactly the current role');
  const android = (await client.callTool({ name: 'get_project_portfolio', arguments: { platform: 'android' } })).structuredContent;
  assert(android.projects.every((p) => p.googlePlayUrl), 'android filter returned an app without a Google Play link');
  assert(android.matched === android.liveApps.googlePlay, 'android count disagrees with the published count');
  const studies = (await client.callTool({ name: 'get_project_portfolio', arguments: { case_studies_only: true } })).structuredContent;
  assert(studies.matched === studies.liveApps.withCaseStudy, 'case study count disagrees with the published count');
  const camera = (await client.callTool({ name: 'get_project_portfolio', arguments: { search: 'camera' } })).structuredContent;
  assert(camera.matched > 0 && camera.projects.some((p) => p.id === 'avenu'), 'search "camera" did not find Avenu');
  const none = (await client.callTool({ name: 'get_project_portfolio', arguments: { search: 'no such words here' } })).structuredContent;
  assert(none.matched === 0 && none.projects.length === 0, 'a search with no matches should return an empty list');
  const quals = (await client.callTool({ name: 'get_education_and_certifications', arguments: {} })).structuredContent;
  assert(quals.education.length > 0 && quals.certifications.some((c) => c.url), 'education or certificate links missing');
  return `${android.matched} on Google Play, ${studies.matched} case studies, search finds ${camera.matched} for camera`;
});

await check('an unknown project is a helpful tool error, not a crash', async () => {
  const result = await client.callTool({ name: 'get_project_details', arguments: { project: 'no-such-app' } });
  assert(result.isError === true, 'expected isError');
  assert(/Valid ids:/.test(result.content[0].text), 'error does not list the valid ids');
});

await check('invalid input is rejected by the schema', async () => {
  let rejected = false;
  try {
    const result = await client.callTool({ name: 'get_technical_skills', arguments: { tier: 'everything' } });
    rejected = result.isError === true;
  } catch {
    rejected = true;
  }
  assert(rejected, 'an out-of-range tier was accepted');
});

await check('no answer leaks the phone number or an internal source note', async () => {
  for (const name of Object.keys(toolCalls)) {
    assert(answers[name], `${name} was never answered`);
    const text = JSON.stringify(answers[name]);
    assert(!/9727|\+91/.test(text), `${name} contains a phone number`);
    assert(!/sourceNote/.test(text), `${name} contains a source note`);
  }
});

let resources = [];
await check('lists and reads every resource', async () => {
  resources = (await client.listResources()).resources;
  // The skills extension lists its SKILL.md files as resources too, under skill://.
  const documents = resources.filter((r) => r.uri.startsWith('https://'));
  assert(documents.length === health.documents, `expected ${health.documents} documents, got ${documents.length}`);
  for (const r of thorough ? resources : [documents[0], resources.find((x) => x.uri.startsWith('skill://'))]) {
    const read = await client.readResource({ uri: r.uri });
    assert(read.contents?.[0]?.text?.length > 200, `${r.uri}: empty`);
  }
  return `${documents.length} documents, ${resources.length - documents.length} skill files`;
});

await check('offers the case study resource template', async () => {
  const { resourceTemplates } = await client.listResourceTemplates();
  assert(resourceTemplates.some((t) => t.uriTemplate.endsWith('/work/{project}.md')), 'no case study template');
});

await check('lists and renders every prompt', async () => {
  const { prompts } = await client.listPrompts();
  assert(prompts.length === health.prompts, `expected ${health.prompts} prompts, got ${prompts.length}`);
  const inputs = { summarize_developer: { audience: 'founder' }, assess_role_fit: { role_description: 'Senior iOS engineer to own a camera app end to end, SwiftUI and AVFoundation.' }, explain_project: { project: 'famewurk' } };
  for (const p of prompts) {
    const rendered = await client.getPrompt({ name: p.name, arguments: inputs[p.name] });
    assert(rendered.messages?.[0]?.content?.text?.length > 80, `${p.name}: empty prompt`);
  }
  return prompts.map((p) => p.name).join(', ');
});

await check('serves the Agent Skills through the skills extension', async () => {
  const skills = new SkillsClient(client);
  assert(skills.supported, 'server does not declare the skills extension');
  const listing = await skills.list();
  assert(listing.invalid.length === 0, `invalid skill entries: ${JSON.stringify(listing.invalid)}`);
  assert(listing.skills.length === health.skills, `expected ${health.skills} skills, got ${listing.skills.length}`);
  for (const skill of listing.skills) {
    const file = await skills.read(skill);
    assert(file.verified, `${skill.uri}: digest did not verify`);
    assert(file.frontmatter?.name && file.frontmatter?.description, `${skill.uri}: frontmatter incomplete`);
  }
  return listing.skills.map((s) => s.frontmatter.name).join(', ');
});

await client.close();
}

await clientSuite('2026-07-28 revision', 'auto', 'modern', true);
await clientSuite('2025 revisions', 'legacy', 'legacy', false);

// ------------------------- a 2025-era client, by hand ------------------------
console.log('\nMCP, 2025-era handshake');

await check('initialize, then list and call without a session', async () => {
  const init = await rpc(await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy-smoke-test', version: '1.0.0' } } }));
  assert(init.result?.protocolVersion, `no protocol version: ${JSON.stringify(init).slice(0, 200)}`);
  const version = init.result.protocolVersion;
  const headers = { 'MCP-Protocol-Version': version };
  const list = await rpc(await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, headers));
  assert(list.result?.tools?.length === health.tools, 'tools/list did not return the tools');
  const call = await rpc(await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_contact_information', arguments: {} } }, headers));
  assert(call.result?.structuredContent?.email, 'tools/call returned no contact details');
  return `protocol ${version}`;
});

// --------------------------------- security ---------------------------------
console.log('\nSecurity');

await check('a browser request from an unknown site is refused', async () => {
  const res = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Origin: 'https://evil.example' });
  assert(res.status === 403, `expected 403, got ${res.status}`);
  assert(!res.headers.get('access-control-allow-origin'), 'CORS header sent to a refused origin');
});

await check('the portfolio origin is allowed, with CORS headers', async () => {
  const preflight = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: 'https://furkanvijapura.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, mcp-protocol-version' } });
  assert(preflight.status === 204, `preflight status ${preflight.status}`);
  assert(preflight.headers.get('access-control-allow-origin') === 'https://furkanvijapura.com', 'origin not echoed');
});

await check('GET and DELETE on /mcp are refused', async () => {
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(endpoint, { method });
    assert(res.status === 405, `${method} returned ${res.status}`);
  }
});

await check('an oversized body is refused before it is parsed', async () => {
  const res = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(80_000) } }));
  assert(res.status === 413, `expected 413, got ${res.status}`);
});

await check('malformed JSON gets a JSON-RPC error, not a stack trace', async () => {
  const res = await post('{not json');
  const text = await res.text();
  assert(res.status >= 400 && res.status < 500, `status ${res.status}`);
  assert(!/at .*\(.*:\d+:\d+\)/.test(text), 'response contains a stack trace');
});

await check('unknown paths return 404', async () => {
  const res = await fetch(`${origin}/admin`);
  assert(res.status === 404, `status ${res.status}`);
});

if (testRateLimit) {
  await check('requests past 120 a minute are rate limited', async () => {
    let limited = null;
    for (let i = 0; i < 140 && !limited; i += 1) {
      const res = await post({ jsonrpc: '2.0', id: i, method: 'ping' }, { 'MCP-Protocol-Version': '2025-06-18' });
      if (res.status === 429) limited = { after: i, retryAfter: res.headers.get('retry-after') };
      else await res.arrayBuffer();
    }
    assert(limited, 'no 429 after 140 more requests');
    assert(limited.retryAfter, '429 without a Retry-After header');
    return `429 after ${limited.after} more requests`;
  });
}

console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join('; ')}` : ''}\n`);
process.exit(failures.length ? 1 : 0);
