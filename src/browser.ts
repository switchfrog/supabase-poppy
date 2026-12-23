export interface Cookie {
  name: string;
  value: string;
}

export interface BrowserSessionGrant {
  /** Binding saved at issue time. */
  binding: string;
  /** Absolute Session expiry, in Unix milliseconds. */
  expiresAt: number;
  /** Use a fresh Supabase server client with separate browser credentials. Omit for guests. */
  exchange?: (cookies: {
    getAll(): Cookie[];
    setAll(values: Cookie[]): void;
  }) => Promise<{ error: unknown }>;
  /** Recheck authorization and persist the Session and SSR cookies under this opaque handle. */
  save(handle: string, cookies: readonly Cookie[]): Promise<void>;
}

export interface BrowserSessionOptions {
  /** Save the pending code and binding for at most 60 seconds. */
  issue(code: string, binding: string): Promise<void>;
  /** Atomically retire the code on first submission. Return only live, authorized grants. */
  consume(code: string): Promise<BrowserSessionGrant | null>;
}

const attributes = "Path=/; Secure; HttpOnly; SameSite=Lax";
const bindingAttributes = "Path=/; Secure; HttpOnly; SameSite=Strict";
const joinCookie = "__Host-poppy_join=";
const issuedCode = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

/** Mount on the browser endpoint. The app handles /authorize and verifies the Poppy Session. */
export function browserSession(store: BrowserSessionOptions) {
  if (typeof store?.issue !== "function" || typeof store.consume !== "function")
    throw new TypeError("[supabase-poppy] browserSession requires issue and consume functions");
  return async (request: Request): Promise<Response> => {
    const headers = new Headers({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Content-Type": "text/html; charset=utf-8",
    });
    const fail = (status: number) => new Response("Browser join failed", { status, headers });
    try {
      if (request.method === "GET") {
        const code = crypto.randomUUID();
        const binding = crypto.randomUUID();
        await store.issue(code, binding);
        headers.set("Set-Cookie", `${joinCookie}${binding}; Max-Age=60; ${bindingAttributes}`);
        return new Response(
          `<!doctype html><title>Connect</title><form method="post"><input type="hidden" name="code" value="${code}"><button>Continue</button></form>`,
          { headers },
        );
      }
      if (request.method !== "POST") {
        headers.set("Allow", "GET, POST");
        return fail(405);
      }
      if (
        request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
        "application/x-www-form-urlencoded"
      )
        return fail(400);
      // formData() buffers an unbounded body; this form carries just one UUID.
      if (!request.body) return fail(400);
      const bytes = new Uint8Array(1024);
      let size = 0;
      for await (const chunk of request.body) {
        if (chunk.length + size > bytes.length) return fail(413);
        bytes.set(chunk, size);
        size += chunk.length;
      }
      const codes = new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, size))).getAll(
        "code",
      );
      if (codes.length > 1) {
        const valid = new Set(codes.filter((code) => issuedCode.test(code)));
        await Promise.allSettled(Array.from(valid, async (code) => store.consume(code)));
        return fail(400);
      }
      if (!codes.length || !issuedCode.test(codes[0])) return fail(400);
      const grant = await store.consume(codes[0]);
      const cookies = (request.headers.get("cookie") ?? "").split(/;\s*/);
      const bindings = cookies.filter((c) => c.startsWith(joinCookie));
      if (
        !grant ||
        !grant.binding ||
        bindings.length !== 1 ||
        bindings[0] !== joinCookie + grant.binding
      )
        return fail(400);

      const { expiresAt } = grant;
      const remaining = () => Math.floor((expiresAt - Date.now()) / 1000);
      if (!Number.isFinite(expiresAt) || remaining() <= 0) return fail(400);
      // Keep SSR tokens on the server so a browser cannot bypass Session expiry or scope checks.
      const jar = new Map<string, string>();
      const getAll = () => Array.from(jar, ([name, value]) => ({ name, value }));
      if (grant.exchange) {
        const { error } = await grant.exchange({
          getAll,
          setAll(values) {
            for (const { name, value } of values) {
              if (value) jar.set(name, value);
              else jar.delete(name);
            }
          },
        });
        if (error !== null || !jar.size || remaining() <= 0) return fail(400);
      }
      const handle = crypto.randomUUID();
      await grant.save(handle, getAll());
      const maxAge = remaining();
      if (maxAge <= 0) return fail(400);
      headers.append("Set-Cookie", `${joinCookie}; Max-Age=0; ${bindingAttributes}`);
      if (jar.size) {
        for (const cookie of cookies) {
          const name = cookie.split("=", 1)[0];
          if (/^sb-[\w-]+-auth-token(?:\.\d+)?$/.test(name))
            headers.append("Set-Cookie", `${name}=; Max-Age=0; ${attributes}`);
        }
      }
      headers.append(
        "Set-Cookie",
        `__Host-poppy_session=${handle}; Max-Age=${maxAge}; ${attributes}`,
      );
      headers.set("Location", "/");
      return new Response(null, { status: 303, headers });
    } catch {
      return fail(500);
    }
  };
}
