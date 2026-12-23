import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { get } from "node:http";
import { test } from "node:test";
import { Miniflare } from "miniflare";

test("workerd serves discovery and passes the Worker context to the host app", async (t) => {
  const worker = new Miniflare({
    host: "127.0.0.1",
    telemetry: { enabled: false },
    cf: false,
    workers: [
      {
        config: {
          name: "shop",
          compatibilityDate: "2026-12-10",
          compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
          manifest: {
            mainModule: "app.js",
            modules: {
              "poppy-core": {
                type: "esm",
                contents: readFileSync(new URL(import.meta.resolve("poppy-core")), "utf8"),
              },
              "poppy.js": { type: "esm", contents: readFileSync("dist/index.mjs", "utf8") },
              "app.js": {
                type: "esm",
                contents: `import { poppy } from "./poppy.js";
                const config = { organization: {name: "Shop", domain: "shop.example"}, supabaseUrl: "https://project.supabase.co" };
                export default { fetch: poppy(config, (request, env, ctx) => new Response(typeof ctx.waitUntil)) };`,
              },
            },
          },
        },
      },
    ],
  });
  t.after(() => worker.dispose());
  const origin = await worker.ready;
  // dispatchFetch substitutes the local listener's Host, even for a public request URL.
  function request(path: string) {
    return new Promise<Response>((resolve, reject) => {
      get(new URL(path, origin), { headers: { host: "shop.example" } }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve(new Response(body, { status: res.statusCode! })));
      }).on("error", reject);
    });
  }
  const discovery = await request("/.well-known/poppy.json");
  assert.equal(discovery.status, 200);
  assert.match(await discovery.text(), /project\.supabase\.co\/auth\/v1/);
  const metadata = await request("/.well-known/oauth-protected-resource");
  assert.deepEqual(await metadata.json(), {
    resource: "https://shop.example",
    authorization_servers: ["https://project.supabase.co/auth/v1"],
  });
  assert.equal(await (await request("/account")).text(), "function");
});
