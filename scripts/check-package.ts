import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const archive = resolve(
  execFileSync("npm", ["pack", "--ignore-scripts", "--silent"], { encoding: "utf8" }).trim(),
);
execFileSync("publint", ["--strict", archive], { stdio: "inherit" });
execFileSync("attw", [archive], { stdio: "inherit" });

const cwd = mkdtempSync(resolve(tmpdir(), "supabase-consumer-"));
try {
  writeFileSync(resolve(cwd, "package.json"), '{"type":"module","private":true}');
  copyFileSync("scripts/smoke.ts", resolve(cwd, "smoke.ts"));
  const core = execFileSync(
    "npm",
    [
      "pack",
      "./node_modules/poppy-core",
      "--ignore-scripts",
      "--silent",
      "--pack-destination",
      cwd,
    ],
    { encoding: "utf8" },
  ).trim();
  const options = { cwd, stdio: "inherit" } as const;
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--prefix", cwd, archive, resolve(cwd, core)],
    options,
  );
  execFileSync(
    "tsc",
    [
      "--noEmit",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--strict",
      "--exactOptionalPropertyTypes",
      "smoke.ts",
    ],
    options,
  );
  execFileSync(process.execPath, ["smoke.ts"], options);
  const load = createRequire(resolve(cwd, "package.json"));
  const { poppy }: typeof import("supabase-poppy") = load("supabase-poppy");
  const route = poppy({ organization: { name: "Shop", domain: "shop.example" } });
  const request = new Request("https://shop.example/.well-known/poppy.json");
  if (route(request).status !== 200) throw new Error("Invalid CommonJS route");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
