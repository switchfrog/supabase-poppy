import assert from "node:assert/strict";
import { test } from "node:test";
import { createServerClient } from "@supabase/ssr";
import {
  browserSession,
  type BrowserSessionGrant,
  type BrowserSessionOptions,
} from "supabase-poppy";

const url = "https://shop.example/join";

async function open(grant: Omit<BrowserSessionGrant, "binding">, existing = "") {
  const authorized = new Map<string, BrowserSessionGrant>();
  const join = browserSession({
    async issue(code, binding) {
      authorized.set(code, { ...grant, binding });
    },
    async consume(code) {
      const entry = authorized.get(code);
      authorized.delete(code);
      return entry ?? null;
    },
  });
  const page = await join(new Request(url));
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(page.headers.get("cross-origin-opener-policy"), "same-origin");
  const cookie = page.headers.get("set-cookie")!;
  assert.match(
    cookie,
    /^__Host-poppy_join=[\w-]+; Max-Age=60; Path=\/; Secure; HttpOnly; SameSite=Strict$/,
  );
  const code = /name="code" value="([^"]+)"/.exec(await page.text())![1];
  return (binding = cookie.split(";")[0] + existing, body = `code=${code}`) =>
    join(
      new Request(url, {
        method: "POST",
        headers: { cookie: binding, "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
    );
}

test("exchanges an authorized grant through Supabase SSR without exposing its session", async () => {
  const project = "https://project.supabase.co";
  const saved = new Map<string, { name: string; value: string }[]>();
  const user = { id: "buyer", user_metadata: { info: "x".repeat(4000) } };
  const calls: string[] = [];
  const global = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const endpoint = String(input);
      calls.push(endpoint);
      if (endpoint === `${project}/auth/v1/verify`) {
        assert.equal(JSON.parse(String(init?.body)).token_hash, "browser-grant");
        return Response.json({
          user,
          access_token: "browser-access",
          refresh_token: "browser-refresh",
          token_type: "bearer",
          expires_in: 3600,
        });
      }
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer browser-access");
      return Response.json(user);
    },
  };
  const post = await open({
    expiresAt: Date.now() + 60000,
    exchange(cookies) {
      const client = createServerClient(project, "test-key", { cookies, global });
      return client.auth.verifyOtp({ token_hash: "browser-grant", type: "email" });
    },
    async save(handle, cookies) {
      saved.set(handle, [...cookies]);
    },
  });
  const result = await post();
  assert.equal(result.status, 303);
  assert.equal(result.headers.get("location"), "/");
  assert.equal(result.headers.get("cache-control"), "no-store");
  const cookies = result.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.match(cookies[0], /^__Host-poppy_join=; Max-Age=0;/);
  assert.match(
    cookies[1],
    /^__Host-poppy_session=[\w-]+; Max-Age=\d+; Path=\/; Secure; HttpOnly; SameSite=Lax$/,
  );
  const handle = cookies[1].split(";")[0].split("=")[1];
  const chunks = saved.get(handle)!;
  assert.ok(chunks.length > 1);
  const client = createServerClient(project, "test-key", {
    cookies: { getAll: () => chunks, setAll: () => {} },
    global,
  });
  assert.equal((await client.auth.getUser()).data.user?.id, user.id);
  assert.deepEqual(calls, [`${project}/auth/v1/verify`, `${project}/auth/v1/user`]);
  assert.equal((await post()).status, 400);
});

test("failed submissions burn the code and never set cookies", async () => {
  const grant = {
    expiresAt: Date.now() + 60000,
    async save() {
      assert.fail("unexpected save");
    },
  };
  for (const cookie of ["", "__Host-poppy_join=wrong"]) {
    const post = await open(grant);
    for (const result of [await post(cookie), await post()]) {
      assert.equal(result.status, 400);
      assert.equal(result.headers.has("set-cookie"), false);
    }
  }
  for (const overrides of [
    { expiresAt: 0 },
    { exchange: async () => ({ error: new Error("denied") }) },
    { exchange: async () => ({ error: null }) },
  ]) {
    const result = await (await open({ ...grant, ...overrides }))();
    assert.equal(result.status, 400);
    assert.equal(result.headers.has("set-cookie"), false);
  }
  const submit = await open(grant);
  assert.equal((await submit("", "code=" + "x".repeat(1024))).status, 413);
});

const previous =
  "; sb-shop-auth-token=old; sb-project-auth-token.0=a; sb-project-auth-token.12=b; sb-other-auth-token-code-verifier=x; theme=light";

test("guest joins do not replace Supabase login cookies", async () => {
  const post = await open(
    {
      expiresAt: Date.now() + 60000,
      async save(_, cookies) {
        assert.deepEqual(cookies, []);
      },
    },
    previous,
  );
  const result = await post();
  assert.equal(result.status, 303);
  assert.ok(result.headers.getSetCookie().every((c) => c.startsWith("__Host-poppy_")));
});

test("only a committed signed-in join retires Supabase auth cookies and chunks", async () => {
  const grant = {
    expiresAt: Date.now() + 60000,
    async exchange(cookies) {
      cookies.setAll([{ name: "sb-shop-auth-token", value: "new" }]);
      return { error: null };
    },
    async save() {},
  } satisfies Omit<BrowserSessionGrant, "binding">;
  const post = await open(grant, previous);
  const result = await post();
  assert.equal(result.status, 303);
  assert.deepEqual(
    result.headers.getSetCookie().filter((c) => !c.startsWith("__Host-")),
    ["sb-shop-auth-token", "sb-project-auth-token.0", "sb-project-auth-token.12"].map(
      (name) => `${name}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
    ),
  );
  const fail = await open(
    {
      ...grant,
      async save() {
        throw new Error("revoked");
      },
    },
    previous,
  );
  const rejected = await fail();
  assert.equal(rejected.status, 500);
  assert.equal(rejected.headers.has("set-cookie"), false);
});

test("rejects missing callbacks at setup", () => {
  for (const store of [{}, { issue: async () => {}, consume: true }, { consume: async () => null }])
    assert.throws(() => browserSession(store as BrowserSessionOptions), TypeError);
});

test("ambiguous forms burn each distinct valid code without exchanging a grant", async () => {
  const consumed: string[] = [];
  const handle = browserSession({
    async issue() {},
    async consume(code) {
      consumed.push(code);
      return {
        binding: "test",
        expiresAt: Date.now() + 60000,
        async save() {
          assert.fail("unexpected save");
        },
      };
    },
  });
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  for (const fields of [
    ["bad"],
    [a, "bad", b, a],
    [a, a],
    ["bad", b],
    [a + "\n"],
    [a.slice(0, 14) + "1" + a.slice(15)],
  ]) {
    const response = await handle(
      new Request(url, {
        method: "POST",
        body: new URLSearchParams(fields.map((code) => ["code", code])),
        headers: { cookie: "__Host-poppy_join=test" },
      }),
    );
    assert.equal(response.status, 400);
    assert.equal(response.headers.has("set-cookie"), false);
  }
  assert.deepEqual(consumed, [a, b, a, b]);
});

test("does not save a session with less than a second remaining", async () => {
  let saved = false;
  const post = await open({
    expiresAt: Date.now() + 900,
    async save() {
      saved = true;
    },
  });
  assert.equal((await post()).status, 400);
  assert.equal(saved, false);
});

test("a slow SSR exchange cannot commit a session after expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let saved = false;
  const post = await open(
    {
      expiresAt: Date.now() + 2000,
      async exchange(cookies) {
        cookies.setAll([{ name: "sb-shop-auth-token", value: "new" }]);
        t.mock.timers.tick(2000);
        return { error: null };
      },
      async save() {
        saved = true;
      },
    },
    previous,
  );
  const result = await post();
  assert.equal(result.status, 400);
  assert.equal(result.headers.has("set-cookie"), false);
  assert.equal(saved, false);
});
