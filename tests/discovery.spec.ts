import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import suite from "poppy-conformance/vectors/config-vectors.json" with { type: "json" };
import { poppy, type PoppyOptions } from "supabase-poppy";

const organization = { name: "Shop", domain: "shop.example" };
const supabaseUrl = "https://project.supabase.co";
const issuer = supabaseUrl + "/auth/v1";
const discovery = "https://shop.example/.well-known/poppy.json";
const metadata = "https://shop.example/.well-known/oauth-protected-resource";

assert.equal(suite.vectors.length, 50);
for (const { id, valid, config } of suite.vectors) {
  test(`config: ${id}`, () => {
    const create = () => poppy(config as PoppyOptions);
    if (valid) assert.doesNotThrow(create);
    else assert.throws(create, TypeError);
  });
}

test("derives the GoTrue issuer and snapshots only public declarations", async () => {
  const oauth = {
    scopes_supported: ["orders", "orders"],
    scopes: { orders: "Read orders" },
    scope_hints: { orders: { changes: "none", personal_data: true } },
  } as const;
  const agent = {
    protocols: [
      {
        type: "poppy",
        access: "signed_in",
        endpoint: "https://shop.example/chat",
        description: "Orders",
      },
    ],
  } as const;
  const extensions = { "shop.example/search": [{ version: "1", data: [{ visible: true }] }] };
  const tasks = { endpoint: "https://shop.example/tasks" };
  const web = { browser_session_endpoint: "https://shop.example/join" };
  const handle = poppy({
    organization,
    supabaseUrl: supabaseUrl + "/",
    oauth,
    web,
    agent,
    extensions,
    tasks,
  });
  const expected = structuredClone(extensions);
  extensions["shop.example/search"][0].data[0].visible = false;
  assert.deepEqual(await handle(new Request(discovery)).json(), {
    protocol_version: "1.0",
    organization,
    web,
    agent,
    extensions: expected,
    tasks,
    auth: { issuer, scopes: oauth.scopes, scope_hints: oauth.scope_hints },
  });
  assert.deepEqual(await handle(new Request(metadata)).json(), {
    resource: "https://shop.example",
    authorization_servers: [issuer],
    scopes_supported: ["orders"],
  });
  const empty = poppy({ organization, supabaseUrl, oauth: { scopes_supported: [] } });
  assert.equal("scopes_supported" in (await empty(new Request(metadata)).json()), false);
});

test("does not silently normalize bad origins, IPs, ports, fragments or caller objects", () => {
  for (const bad of [
    ...[
      "http://project.supabase.co",
      "https://u@a.test",
      "https://a.test/auth/v1",
      "https://a.test?",
      "https://a.test#",
    ].map((url) => ({ supabaseUrl: url })),
    { hosts: [] },
    ...["1.2.3", "1.2.3.256", "012.1.1.1", "999.999.999.999", "0x7f.0.0.1"].map((host) => ({
      hosts: [host],
    })),
    { oauth: { issuer: "https://auth.example:443/oauth" } },
    { oauth: { issuer }, supabaseUrl },
    { supabaseUrl, oauth: { disabled: true, scopes: { profile: "Read your profile" } } },
    { apis: [{ type: "mcp", url: "https://api.example/mcp#part", description: "Catalog" }] },
    { tasks: { endpoint: issuer, secret: "private" } },
    {
      agent: {
        protocols: [
          { type: "ucp", endpoint: "https://shop.example/.well-known/ucp", description: "Orders" },
        ],
      },
    },
    { hosts: Array(1) },
    {
      extensions: { "shop.example/test": [{ version: "1", nested: { toJSON: () => "private" } }] },
    },
  ])
    assert.throws(() => poppy({ organization, ...bad } as PoppyOptions), TypeError);
});

test("publishes version links, UCP Ask, mediated sign-in and the browser join extension", async () => {
  const capabilities = {
    supported_versions: { "0.4": "https://shop.example/poppy/0.4.json" },
    agent: {
      protocols: [
        { type: "ucp", endpoint: "https://shop.example/.well-known/ucp", description: "Orders" },
      ],
    },
    web: { browser_session_endpoint: "https://shop.example/join", unscoped: true },
    extensions: {
      ucp: [{ version: "1" }],
      "browser-control": [{ version: "1" }],
      "mediated-sign-in": [
        {
          version: "1",
          scopes: ["profile"],
          fields: [{ name: "pin", label: "PIN", secret: true }],
        },
      ],
    },
  };
  const handle = poppy({ organization, ...capabilities, oauth: { issuer } });
  assert.deepEqual(await handle(new Request(discovery)).json(), {
    protocol_version: "1.0",
    organization,
    ...capabilities,
    auth: { issuer },
  });
  assert.throws(
    () => poppy({ organization, ...capabilities, oauth: { issuer, disabled: true } }),
    TypeError,
  );
});

test("Host survives an internal Next.js URL rewrite and cannot be overridden by forwarding headers", async () => {
  const handle = poppy({ organization, supabaseUrl });
  for (const url of [discovery, metadata]) {
    const rewritten = `http://localhost:3000${new URL(url).pathname}`;
    const request = new Request(rewritten, {
      headers: { host: "SHOP.EXAMPLE:443", "x-forwarded-host": "preview.example" },
    });
    const expected = await handle(new Request(url)).json();
    assert.deepEqual(await handle(request).json(), expected);
    assert.equal(handle(new Request(rewritten)).status, 404);
    assert.equal(
      handle(
        new Request(url, {
          headers: { host: "preview.example", "x-forwarded-host": "shop.example" },
        }),
      ).status,
      404,
    );
  }
});

test("both documents respect host, method and precondition ordering", async () => {
  const handle = poppy({ organization, supabaseUrl });
  for (const url of [metadata, discovery]) {
    const get = (headers: Record<string, string>, method = "GET") =>
      handle(new Request(url, { method, headers }));
    for (const host of ["shop.example:443:443", "shop.example:80", "preview.example", ""]) {
      const res = get({ host, "if-none-match": "*" });
      assert.equal(res.status, 404);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.deepEqual(await res.json(), { error: "not_found" });
    }
    const ok = get({ host: "SHOP.EXAMPLE:443", "if-match": "*" });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
    assert.equal(ok.headers.get("vary"), "Host");
    assert.equal(get({ "if-none-match": "*" }).status, 304);
    assert.equal(get({ "if-none-match": '"unknown"' }).status, 200);
    const mismatch = get({ "if-match": '"bad"', "if-none-match": "*" }, "HEAD");
    assert.equal(mismatch.status, 412);
    assert.equal(mismatch.body, null);
    const post = get({ "if-none-match": "*" }, "POST");
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
  }
});

test("coexists with Hono auth, app-owned metadata and a session cookie middleware", async () => {
  const app = new Hono();
  app.get("/.well-known/oauth-protected-resource", (c) => c.json({ owner: "app" }));
  app.post("/auth/callback", async (c) => c.text(await c.req.text()));
  const next = (request: Request) => app.fetch(request);
  for (const config of [{}, { supabaseUrl, manageOAuthRoute: false }]) {
    const handle = poppy({ organization, ...config }, next);
    assert.deepEqual(await (await handle(new Request(metadata))).json(), { owner: "app" });
    const callback = await handle(
      new Request("https://shop.example/auth/callback", { method: "POST", body: "code" }),
    );
    assert.equal(await callback.text(), "code");
  }
  const handle = poppy({ organization, manageOAuthRoute: true }, next);
  const mounted = new Hono();
  mounted.use(async (c, run) => {
    await run();
    c.header("Set-Cookie", "sid=test; HttpOnly");
  });
  mounted.all("*", (c) => handle(c.req.raw));
  const res = await mounted.request(discovery);
  assert.equal(res.status, 200);
  assert.ok(res.headers.has("set-cookie"));
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal((await mounted.request(metadata)).status, 404);
});
