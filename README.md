# supabase-poppy

Serve [Personal Agent Protocol (Poppy 1.0)](https://personalagentprotocol.org/docs/1.0/spec) discovery and [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728) OAuth metadata in a Supabase Auth app. You don’t need a Supabase key to serve `/.well-known/poppy.json`. For browser sign-in, `browserSession` keeps the `@supabase/ssr` cookies on the server.

```sh
npm install supabase-poppy
```

Works with Web Fetch handlers on Node.js 22.18+, Workers, Deno and Bun.

## Quick start

Wrap any Web `fetch` handler (Hono, Cloudflare Workers, Bun, Deno), or omit the second argument to mount `poppy(options)` on individual routes:

```ts
import { Hono } from "hono";
import { poppy, type PoppyOptions } from "supabase-poppy";

const app = new Hono();
app.get("/", (c) => c.text("ok"));

const options = {
  organization: { name: "Example", domain: "example.com" },
  manageOAuthRoute: true,
} satisfies PoppyOptions;

export default {
  fetch: poppy(options, app.fetch),
};
```

Use the hostname people visit, not your `*.supabase.co` project host. The wrapper answers discovery before the request reaches your login middleware. Everything else goes to `app.fetch` with the original arguments.

### Testing locally

Poppy requires a dotted hostname or canonical IPv4 address: `localhost` and `0.0.0.0` throw a `TypeError` in `organization.domain` or `hosts`, and requests with an unlisted `Host` header return `404 {"error":"not_found"}`.

Query a local dev server without changing config by passing your configured `Host` header to `curl`:

```sh
curl -i -H 'Host: example.com' http://127.0.0.1:3000/.well-known/poppy.json
curl -i -H 'Host: example.com' http://127.0.0.1:3000/.well-known/oauth-protected-resource
```

```json
{
  "protocol_version": "1.0",
  "organization": { "name": "Example", "domain": "example.com" },
  "web": {}
}
```

`hosts` replaces `[organization.domain]` with an exact allowlist (include non-default ports, omit `:443`). Each response sets `organization.domain` in `poppy.json` and `resource` (`https://<matched-host>`) in OAuth metadata to whichever host matched.

Check a running server with [`poppy-conformance`](https://github.com/switchfrog/poppy-conformance) (add `--oauth configured --issuer <issuer-url>` when an issuer is active, and `--allow-host <host>` for extra `hosts` entries):

```sh
npx poppy-conformance --url http://127.0.0.1:3000 --host example.com
```

## Connecting Supabase Auth, APIs, and MCP

The second `curl` above should return a JSON `404`. That’s intentional: `manageOAuthRoute: true` keeps a catch-all from returning your homepage as OAuth metadata. The default is to manage that route only when you set `supabaseUrl` or `oauth`. Set it to `false` if your app already serves RFC 9728.

**Using hosted Supabase Auth as-is? Leave `supabaseUrl` unset.** [Supabase's OAuth 2.1 server](https://supabase.com/docs/guides/auth/oauth-server/getting-started) is built into GoTrue, but stock GoTrue metadata currently lacks `protected_resources` and `revocation_endpoint`. Agents verify the issuer's link back to your site before trusting `poppy.json`—even with `oauth: { disabled: true }`—so an unverified issuer breaks signed-out discovery too.

If you front or extend GoTrue to meet [Poppy §3.2](https://personalagentprotocol.org/docs/1.0/spec#oauth-server) and [§4](https://personalagentprotocol.org/docs/1.0/spec#oauth), pass the project origin without `/auth/v1`:

```ts
import { poppy, type PoppyOptions } from "supabase-poppy";

const handle = poppy({
  organization: { name: "Example", domain: "example.com" },
  supabaseUrl: "https://auth.example.com",
  oauth: {
    scopes_supported: ["orders:read"],
    scopes: { "orders:read": "Read order history and delivery status" },
    scope_hints: { "orders:read": { changes: "none", personal_data: true } },
  },
  apis: [
    { type: "openapi", url: "https://api.example.com/openapi.json", description: "Order API" },
    { type: "mcp", url: "https://example.com/mcp", description: "Order tracking MCP server" },
  ],
} satisfies PoppyOptions);
```

`supabaseUrl` publishes `https://auth.example.com/auth/v1` as `auth.issuer` in `poppy.json` and serves RFC 9728 metadata at `/.well-known/oauth-protected-resource`:

```json
{
  "resource": "https://example.com",
  "authorization_servers": ["https://auth.example.com/auth/v1"],
  "scopes_supported": ["orders:read"]
}
```

With `manageOAuthRoute: true` (the default once an issuer is set), same-host `mcp` entries in `apis` also get path-scoped RFC 9728 metadata automatically—here `/.well-known/oauth-protected-resource/mcp` with `"resource": "https://example.com/mcp"`—alongside any explicit `oauth.resourcePaths` (such as `["/v1/orders"]`). Managed same-host MCP URLs must use a lowercase host, no query string, and no trailing slash at the root.

Check `https://auth.example.com/.well-known/oauth-authorization-server/auth/v1`: its `issuer` must match `https://auth.example.com/auth/v1` exactly, and `protected_resources` must include every protected resource URL you publish (here `https://example.com` and `https://example.com/mcp`, without trailing slashes). If a separate OAuth server issues agent tokens, pass `oauth: { issuer: "https://id.example.com", ... }` **instead of** `supabaseUrl`. `supabase-poppy` only publishes metadata; it does not register clients, mint tokens, or verify Poppy Sessions.

## Browser join and `@supabase/ssr` hydration

Only set `web.browser_session_endpoint` if your server verifies `Poppy-Session` proofs under [Poppy §6](https://personalagentprotocol.org/docs/1.0/spec#web-browsing). A Supabase login cookie alone does not tell you which agent controls the browser or which scopes the user approved.

For an endpoint at `https://example.com/join`, mount `browserSession` on `GET /join` and `POST /join`, and handle `POST /join/authorize` in your app:

1. `GET /join` (browser): `browserSession` issues a one-time UUID `code` and `__Host-poppy_join` cookie (`Max-Age=60; Secure; HttpOnly; SameSite=Strict`) and renders an HTML form with `frame-ancestors 'none'` and `Cross-Origin-Opener-Policy: same-origin`.
2. `POST /join/authorize` (agent, not browser): The Personal Agent posts JSON `{"code":"<uuid>"}` with `Poppy-Version: 1.0`, `Poppy-Session: <jwt>` (bound to `POST https://example.com/join/authorize`), and an optional `Authorization: Bearer <token>`. Verify the Session proof first. When `Authorization` is present, validate the user access token, return `403` if it lacks `poppy:browser-sign-in` (so the agent can retry without `Authorization` as a guest), and mint a **separate** one-time browser credential for that user (such as a Supabase magic-link `hashed_token`)—never send the agent's token to the browser. Mark the live code authorized once and return `204 No Content`.
3. `POST /join` (browser): `browserSession` calls `consume(code)` (which must atomically delete the code on first submit), runs `exchange(cookies)` into a server-only cookie jar, calls `save(handle, cookies)`, clears default host-only `sb-*-auth-token` and `.N` chunk cookies at `Path=/` on committed signed-in joins, and redirects (`303`) to `/` with an opaque `__Host-poppy_session` cookie capped to `expiresAt`.

### What to implement in `joins.ts`

The package handles the form and cookies. Your app supplies `store` and `verifyAgentAuthorize` below. The store can be as simple as two tables: pending codes and active sessions. Don’t keep pending codes in process memory if the next request can land on another worker.

| Hook | Contract |
| --- | --- |
| `BrowserSessionOptions.issue(code, binding)` | Store the pair for at most 60 seconds. |
| `verifyAgentAuthorize(request)` | Validate step 2. Return `{ ok: true, code, grant }` or `{ ok: false, error, status }`. The grant includes `sid`, `scopes`, `expiresAt` (Unix **milliseconds**) and, only for signed-in users, `otpHash`. |
| `store.authorizeOnce(code, grant)` | Attach the grant only if the code is still live and unused. Do this in one conditional write, **after** verification. |
| `BrowserSessionOptions.consume(code)` | Delete and return the pending row atomically. Return `null` for missing, expired or unauthorized codes. The adapter below turns a live row into a `BrowserSessionGrant`. |
| `BrowserSessionGrant.save(handle, cookies)` | Recheck the Session by `sid` and persist the grant and `Cookie[]` under the handle. Discard the spent OTP. |

### Mount the three routes in Hono

```ts
import { createServerClient } from "@supabase/ssr";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { browserSession, type BrowserSessionGrant, type Cookie } from "supabase-poppy";
import { store, verifyAgentAuthorize } from "./joins.js";

const app = new Hono();
const url = process.env.SUPABASE_URL!;
const key = process.env.SUPABASE_PUBLISHABLE_KEY!;
const join = browserSession({
  issue: (code, binding) => store.issue(code, binding, 60),
  async consume(code): Promise<BrowserSessionGrant | null> {
    const row = await store.consume(code);
    if (!row) return null;
    const { otpHash } = row;
    return {
      binding: row.binding,
      expiresAt: row.expiresAt,
      ...(otpHash !== undefined && {
        exchange: (cookies) => createServerClient(url, key, { cookies }).auth.verifyOtp({
          token_hash: otpHash, type: "email",
        }),
      }),
      save: (handle, cookies) => store.save(handle, row, cookies),
    };
  },
});

app.on(["GET", "POST"], "/join", (c) => join(c.req.raw));
app.post("/join/authorize", async (c) => {
  const verified = await verifyAgentAuthorize(c.req.raw);
  if (!verified.ok) return c.json({ error: verified.error }, verified.status);
  if (!(await store.authorizeOnce(verified.code, verified.grant))) {
    return c.json({ error: "invalid_request" }, 400);
  }
  return c.body(null, 204, { "Cache-Control": "no-store" });
});
```

### Read the session on the server

On the next request, look up the opaque handle, not the browser’s ordinary Supabase cookies. Here `loadActive` checks expiry and revocation. `mergeCookies` applies updates by name (empty values delete chunks) without extending the grant.

```ts
app.get("/orders", async (c) => {
  const handle = getCookie(c, "__Host-poppy_session");
  if (!handle) return c.json({ error: "unauthenticated" }, 401);
  const session = await store.loadActive(handle);
  if (!session) return c.json({ error: "unauthenticated" }, 401);
  if (!session.cookies.length || !session.scopes.includes("orders:read")) {
    return c.json({ error: "insufficient_scope" }, 403);
  }
  const supabase = createServerClient(url, key, {
    cookies: {
      getAll: (): Cookie[] => session.cookies,
      setAll: (changes) => store.mergeCookies(handle, changes),
    },
  });
  const { data, error } = await supabase.from("orders").select("id, status");
  if (error) return c.json({ error: "upstream_error" }, 502);
  return c.json({ orders: data });
});
```

Add `web: { browser_session_endpoint: "https://example.com/join" }` to the discovery options and wrap `app.fetch` as above. Don’t fall back to a normal login if a signed-in join lacks a scope. If the join grants full account access, disclose that in the scope description and set `web.unscoped: true`.

If your Supabase cookies have a custom name, `Domain` or `Path`, expire those yourself on signed-in joins. Guest and failed joins leave existing browser logins alone.

## Other discovery options

The exported `PoppyOptions` type describes the public document. Keep secrets out of it. Invalid settings throw at startup.

| Option | Use it to |
| --- | --- |
| `organization.logo_uri` | Supply an HTTPS logo URL. |
| `enabled: false` | Return JSON `404` on managed discovery and metadata routes. |
| `web.disabled: true` | Advertise API-only access. List an API or agent and omit the browser join endpoint. |
| `oauth.disabled: true` | Keep the issuer published while pausing agent sign-in. Omit scope lists, descriptions and hints. |
| `agent.protocols` | List `{ type, endpoint, description }` entries. UCP Ask needs `extensions.ucp: [{ version: "1" }]` and the single serving host’s `/.well-known/ucp`. |
| `tasks.endpoint` | Advertise an HTTPS task endpoint. |
| `extensions` | Map extension names to versioned entries, e.g. `{ "example.com/search": [{ version: "1" }] }`. |
| `supported_versions` | Link another version to a distinct document on the same host, e.g. `{ "0.4": "https://example.com/poppy-0.4.json" }`. |

Serve `/.well-known/*` at the origin root before auth redirects and session-cookie middleware so discovery responses stay cookie-free. `poppy()` reads the `Host` header first (so internal URL rewrites such as self-hosted Next.js `http://localhost:3000` still match the public `Host`), falls back to `request.url`'s host only when `Host` is absent, and ignores `X-Forwarded-Host` and `Forwarded`.

- Next.js, SvelteKit, and Astro: use [`next-poppy`](https://github.com/switchfrog/next-poppy), [`sveltekit-poppy`](https://github.com/switchfrog/sveltekit-poppy), or [`astro-poppy`](https://github.com/switchfrog/astro-poppy) for native discovery integration, or export `const GET = poppy(options); export const HEAD = GET;` in Next.js App Router route files / pass `event.request` in SvelteKit.
- Supabase Edge Functions live under `/functions/v1/<name>`. Proxy the exact well-known paths from the site root and preserve `Host`. Serve the join page from your app or a custom domain: standard Edge Function URLs [rewrite HTML to plain text](https://supabase.com/docs/guides/functions/limits).

[MIT](https://github.com/switchfrog/supabase-poppy/blob/main/LICENSE)
