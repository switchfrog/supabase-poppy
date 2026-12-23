import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { poppy } from "supabase-poppy";

const suite = new URL("./", import.meta.resolve("poppy-conformance/package.json"));
const cli = fileURLToPath(new URL("dist/cli.js", suite));
const hosts = [
  "example.test",
  "www.example.test",
  "shop.example.test:8443",
  "port.example.test:80",
];

test("HTTP and trusted HTTPS, including explicit ports and all sign-in modes", async (t) => {
  // pnpm links the workspace sources; only the standalone npm tarball ships the compiled CLI.
  if (existsSync(new URL("src/cli.ts", suite)))
    execFileSync("npm", ["run", "build"], { cwd: suite, stdio: "inherit" });
  const dir = mkdtempSync(join(tmpdir(), "supabase-poppy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  for (const server of [
    http.createServer(),
    https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }),
  ]) {
    const scheme = server instanceof https.Server ? "https" : "http";
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const domain = `127.0.0.1:${address.port}`;
    const url = `${scheme}://${domain}`;
    const project = `https://${domain}`;
    const issuer = project + "/auth/v1";
    for (const mode of ["none", "configured", "disabled"]) {
      const auth =
        mode === "none"
          ? {}
          : {
              supabaseUrl: project,
              oauth:
                mode === "disabled"
                  ? { disabled: true }
                  : { scopes: { profile: "Read your profile" } },
            };
      const handle = poppy(
        {
          organization: { name: "Shop", domain },
          hosts: [domain, ...hosts],
          manageOAuthRoute: true,
          ...auth,
        },
        (request) =>
          new URL(request.url).pathname === "/.well-known/oauth-authorization-server/auth/v1"
            ? Response.json({
                issuer,
                protected_resources: [project],
                token_endpoint: issuer + "/oauth/token",
                revocation_endpoint: issuer + "/oauth/revoke",
                authorization_endpoint: issuer + "/oauth/authorize",
                grant_types_supported: ["authorization_code", "refresh_token"],
                response_types_supported: ["code"],
                scopes_supported: ["profile"],
              })
            : Response.json({}, { status: 404, headers: { "Cache-Control": "no-store" } }),
      );
      const serve = async (req: http.IncomingMessage, res: http.ServerResponse) => {
        const headers = new Headers(req.headers as Record<string, string>);
        // Fetch cannot represent every raw Host in a URL; keep the original header for the handler.
        const origin = URL.parse(`${scheme}://${req.headers.host}`) ?? url;
        const request = new Request(new URL(req.url!, origin), { method: req.method!, headers });
        const response = handle(request);
        res
          .writeHead(response.status, Object.fromEntries(response.headers))
          .end(await response.text());
      };
      server.on("request", serve);
      const run = async (...flags: string[]) => {
        const args = [cli, "--url", url, "--oauth", mode, "--json", ...flags];
        if (mode !== "none") args.push("--issuer", issuer);
        const { stdout } = await promisify(execFile)(process.execPath, args, {
          env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, POPPY_VALIDATOR_ALLOW_PRIVATE: "1" },
        }).catch((error) => {
          throw new Error(error.stderr || error.stdout || error.message);
        });
        const { ok, checks } = JSON.parse(stdout);
        assert.ok(ok);
        t.diagnostic(`${scheme} ${mode}: ${checks.length} passed. ${checks.at(-1).summary ?? ""}`);
      };
      await run("--host", hosts[0], ...hosts.slice(1).flatMap((h) => ["--allow-host", h]));
      if (process.env.POPPY_VALIDATOR && scheme === "https") await run("--run-official-validator");
      server.off("request", serve);
    }
  }
});
