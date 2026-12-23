import { createPoppy, type PoppyOptions } from "poppy-core";

export type { PoppyOptions, Api, Extension, Protocol, ScopeHint } from "poppy-core";
export type OAuth = NonNullable<PoppyOptions["oauth"]>;
export {
  browserSession,
  type BrowserSessionOptions,
  type BrowserSessionGrant,
  type Cookie,
} from "./browser";

/** Create a Fetch handler. Unmanaged routes go to the supplied application, or return JSON 404. */
export function poppy<
  R extends Request = Request,
  A extends unknown[] = [],
  T extends Response | Promise<Response> = Response,
>(options: PoppyOptions, next?: (request: R, ...args: A) => T) {
  const core = createPoppy(options);
  return (request: R, ...args: A): Response | T => {
    const { method, headers } = request;
    const { pathname, host } = new URL(request.url);
    const result = core.respond({
      path: pathname,
      method,
      // Self-hosted Next.js may rewrite the URL to localhost but preserve the public Host.
      host: headers.get("host") ?? host,
      ifMatch: headers.get("if-match"),
      ifNoneMatch: headers.get("if-none-match"),
    });
    if (result) return new Response(result.body, result);
    if (next) return next(request, ...args);
    return new Response(method === "HEAD" ? null : '{"error":"not_found"}', {
      status: 404,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        Vary: "Host",
      },
    });
  };
}
