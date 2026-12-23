import { poppy, type PoppyOptions } from "supabase-poppy";

const options = {
  organization: { name: "Shop", domain: "shop.example" },
  supabaseUrl: "https://project.supabase.co",
} satisfies PoppyOptions;
const fetch: (request: Request) => Response = poppy(options);
const response = fetch(new Request("https://shop.example/.well-known/oauth-protected-resource"));
if (
  response.status !== 200 ||
  (await response.json()).authorization_servers[0] !== `${options.supabaseUrl}/auth/v1`
)
  throw new Error("Unexpected OAuth metadata");

interface AppRequest extends Request {
  readonly nextUrl: URL;
}
const next = (request: AppRequest, env: { name: string }) =>
  new Response(env.name + request.nextUrl.pathname);
const wrapped: typeof next = poppy(options, next);
const request = Object.assign(new Request("https://shop.example/app"), {
  nextUrl: new URL("https://shop.example/app"),
});
if ((await wrapped(request, { name: "shop" }).text()) !== "shop/app")
  throw new Error("Lost the application's Request subtype or runtime arguments");
