import OAuthProvider, { AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider';
import type { OAuthHelpers, ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { HcpClient } from './hcp';
import { buildServer } from './tools';
import { parseGroups } from './groups';

export interface Env {
  OAUTH_KV: KVNamespace;
  /** Housecall Pro company API key (Worker secret). */
  HCP_API_KEY: string;
  /** Password you type on the sign-in page when connecting Claude (Worker secret). */
  OWNER_PASSWORD: string;
  /** Comma-separated hostnames allowed as OAuth redirect targets. */
  ALLOWED_REDIRECT_HOSTS?: string;
  /** Comma-separated tool groups this connector serves (see src/groups.ts). Unset = all tools. */
  TOOL_GROUPS?: string;
}

const OWNER_ID = 'owner';
const MAX_FAILS_PER_IP = 8;
const MAX_FAILS_GLOBAL = 30;
const FAIL_WINDOW_SECONDS = 15 * 60;

// ---------------- MCP endpoint (only reached with a valid OAuth access token) ----------------

const mcpHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.HCP_API_KEY) {
      return Response.json({ error: 'HCP_API_KEY secret is not set on this Worker' }, { status: 500 });
    }
    if (request.method !== 'POST') {
      // Stateless server: no standalone SSE stream / sessions.
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }
    const server = buildServer(new HcpClient(env.HCP_API_KEY), parseGroups(env.TOOL_GROUPS));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

// ---------------- Sign-in / consent page ----------------

const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'");
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#1d2433;--muted:#5b6478;--accent:#1f5eff;--border:#d9dde6;--warn:#9a3412}
@media (prefers-color-scheme:dark){:root{--bg:#12151c;--card:#1b1f29;--fg:#e8ebf2;--muted:#9aa3b5;--accent:#6d97ff;--border:#2d3342;--warn:#fdba74}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:28px;max-width:420px;width:100%}
h1{font-size:1.25rem;margin:0 0 12px}p{margin:8px 0;color:var(--muted)}strong{color:var(--fg)}
label{display:block;margin:18px 0 6px;font-weight:600}
input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--fg);font-size:1rem}
.row{display:flex;gap:10px;margin-top:20px}
button{flex:1;padding:10px 14px;border-radius:8px;border:1px solid var(--border);font-size:1rem;cursor:pointer;background:var(--card);color:var(--fg)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.err{color:var(--warn);font-weight:600}
</style></head><body><main class="card">${body}</main></body></html>`,
    { status, headers },
  );
}

function consentPage(d: ConsentDescription, handle: string, error?: string, headers?: Headers): Response {
  return page(
    'Connect Housecall Pro',
    `<h1>Connect ${escape(d.clientName || 'this app')} to Housecall Pro</h1>
<p>This grants <strong>${escape(d.clientName || 'the app')}</strong> access to create and look up customers, estimates and jobs in your Housecall Pro account.</p>
<p>Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>
${error ? `<p class="err">${escape(error)}</p>` : ''}
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escape(handle)}">
<label for="pw">Owner password</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
<div class="row"><button name="decision" value="deny" formnovalidate>Deny</button><button class="primary" name="decision" value="approve">Allow</button></div>
</form>`,
    error ? 401 : 200,
    headers,
  );
}

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
}

async function passwordMatches(given: string, expected: string): Promise<boolean> {
  if (!expected || expected.length < 12) return false; // refuse weak/missing configuration
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function bumpCounter(kv: KVNamespace, key: string): Promise<number> {
  const n = Number((await kv.get(key)) ?? '0') + 1;
  await kv.put(key, String(n), { expirationTtl: FAIL_WINDOW_SECONDS });
  return n;
}

async function isLockedOut(kv: KVNamespace, ip: string): Promise<boolean> {
  const [perIp, global] = await Promise.all([kv.get(`pwfail:ip:${ip}`), kv.get('pwfail:global')]);
  return Number(perIp ?? 0) >= MAX_FAILS_PER_IP || Number(global ?? 0) >= MAX_FAILS_GLOBAL;
}

function redirectAllowed(env: Env, host: string): boolean {
  const allowed = (env.ALLOWED_REDIRECT_HOSTS ?? 'claude.ai,claude.com')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const h = host.toLowerCase();
  return allowed.some((a) => h === a || h.endsWith(`.${a}`));
}

const defaultHandler = {
  async fetch(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/' && request.method === 'GET') {
      return page(
        'Housecall Pro MCP',
        `<h1>Housecall Pro MCP connector</h1><p>This server is private. Add <strong>${escape(url.origin)}/mcp</strong> as a custom connector in Claude.</p>`,
      );
    }

    if (url.pathname !== '/authorize') return new Response('Not found', { status: 404 });

    const oauth = env.OAUTH_PROVIDER;
    try {
      if (request.method === 'GET') {
        const authReq = await oauth.parseAuthRequest(request);
        const details = await oauth.describeConsent(authReq);
        if (!redirectAllowed(env, details.redirectHost)) {
          return page('Not allowed', `<h1>Not allowed</h1><p>Redirects to ${escape(details.redirectHost)} are not permitted on this server.</p>`, 403);
        }
        const consent = await oauth.beginConsent(authReq);
        return consentPage(details, consent.handle, undefined, consent.headers);
      }

      if (request.method === 'POST') {
        const form = await request.formData();
        const handle = String(form.get('handle') ?? '');
        if (form.get('decision') !== 'approve') {
          const denied = await oauth.denyConsent(request, handle);
          return new Response(null, { status: 302, headers: denied.headers });
        }

        const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
        if (await isLockedOut(env.OAUTH_KV, ip)) {
          return page('Locked', '<h1>Too many attempts</h1><p>Sign-in is locked for 15 minutes. Try again later.</p>', 429);
        }
        if (!(await passwordMatches(String(form.get('password') ?? ''), env.OWNER_PASSWORD))) {
          await Promise.all([bumpCounter(env.OAUTH_KV, `pwfail:ip:${ip}`), bumpCounter(env.OAUTH_KV, 'pwfail:global')]);
          // The consent handle is single-use only once approved/denied, so the same page can be retried.
          return page(
            'Wrong password',
            '<h1>Wrong password</h1><p class="err">That password is not correct.</p><p>Go back in your browser and try again, or restart the connection from Claude.</p>',
            401,
          );
        }

        const approved = await oauth.approveConsent(request, handle);
        if (!redirectAllowed(env, new URL(approved.request.redirectUri).host)) {
          return page('Not allowed', '<h1>Not allowed</h1>', 403);
        }
        const { redirectTo } = await oauth.completeAuthorization({
          request: approved.request,
          userId: OWNER_ID,
          metadata: { label: 'Housecall Pro owner' },
          scope: approved.request.scope,
          props: { userId: OWNER_ID },
        });
        approved.headers.set('Location', redirectTo);
        return new Response(null, { status: 302, headers: approved.headers });
      }

      return new Response('Method Not Allowed', { status: 405 });
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) {
        return Response.redirect(error.redirectTo, 302);
      }
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const message = error instanceof AuthorizationError ? error.description : 'This app could not be verified.';
        return page('Error', `<h1>Could not continue</h1><p>${escape(message ?? 'Authorization failed.')}</p><p>Start the connection again from Claude.</p>`, 400);
      }
      throw error;
    }
  },
};

// ---------------- Wiring ----------------
// The OAuth provider needs this Worker's public URL; build it once per origin on first request.

const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcpHandler,
      defaultHandler: defaultHandler as unknown as ExportedHandler<Env>,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: ['mcp', 'offline_access'],
      accessTokenTTL: 60 * 60,
      refreshTokenTTL: 90 * 24 * 60 * 60,
      refreshTokenIdleTTL: 30 * 24 * 60 * 60,
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: 'Housecall Pro' },
    });
    providers.set(origin, p);
  }
  return p;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = new URL(request.url).origin;
    return providerFor(origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
