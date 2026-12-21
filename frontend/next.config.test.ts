import { describe, expect, it, vi } from "vitest";

/**
 * VNT-031, residue: the API had a strict CSP and the web app had none.
 *
 * A Content-Security-Policy delivered by the API governs documents the *API*
 * serves. The pages a user actually reads are served by Next, from a different
 * origin, so the policy that was supposed to protect the application UI was on
 * the wrong host entirely.
 *
 * The policy now comes from `proxy.ts`, not from `next.config.mjs`: dropping
 * `'unsafe-inline'` from `script-src` requires a per-request nonce, and a static
 * header cannot carry one. `next.config.mjs` keeps the headers that do not vary
 * per request.
 *
 * These tests drive `proxy()` directly, because asserting against a running
 * server is a browser test and there is no browser here. The point being
 * guarded is that the policy exists, is derived from configuration rather than
 * hardcoded, does not block the app's own API, and — the regression this file
 * exists for — does not permit inline script.
 */

async function loadConfig(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) {
    // `process.env.X = undefined` stringifies to "undefined"; a real unset
    // needs a delete. Tests that exercise the no-IdP policy depend on that.
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const mod = await import("./next.config.mjs");
  return mod.default;
}

type Header = { key: string; value: string };

async function headersFor(env: Record<string, string | undefined> = {}): Promise<Header[]> {
  const config = await loadConfig(env);
  const routes = (await config.headers()) as Array<{ source: string; headers: Header[] }>;
  const route = routes.find((r) => r.source === "/:path*");
  if (!route) {
    throw new Error("next.config declares no headers for /:path* — the app would be unprotected");
  }
  return route.headers;
}

function headerValue(headers: Header[], key: string) {
  return headers.find((h) => h.key === key)?.value;
}

/** Run the proxy for one request and return the CSP it sets on the response. */
async function cspFor(env: Record<string, string | undefined> = {}): Promise<string> {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const { NextRequest } = await import("next/server");
  const mod = await import("./proxy");
  const res = mod.proxy(new NextRequest("http://localhost:3000/"));
  const csp = res.headers.get("Content-Security-Policy");
  if (!csp) throw new Error("proxy set no Content-Security-Policy on the response");
  return csp;
}

function directive(csp: string, name: string): string {
  return csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(name)) ?? "";
}

describe("next.config NEXT_PUBLIC_API_URL passthrough", () => {
  it("passes an explicitly empty value through as empty, not the dev fallback", async () => {
    // The single-container image sets NEXT_PUBLIC_API_URL="" so the browser
    // calls same-origin `/api/...`. `env.NEXT_PUBLIC_API_URL` used `||`, and ""
    // is falsy, so this field silently became "http://localhost:8000" — a host
    // unreachable from a browser outside the machine that built the image.
    // Every client-side fetch (lib/api.ts, lib/auth.ts) reads this exact field.
    const config = await loadConfig({ NEXT_PUBLIC_API_URL: "" });
    expect(config.env.NEXT_PUBLIC_API_URL).toBe("");
  });

  it("still falls back when the variable is genuinely unset", async () => {
    // `process.env.X = undefined` stringifies to "undefined", it does not
    // delete the key — a real "unset" needs an actual delete.
    delete process.env.NEXT_PUBLIC_API_URL;
    const config = await loadConfig();
    expect(config.env.NEXT_PUBLIC_API_URL).toBe("http://localhost:8000");
  });

  it("passes through an explicit non-empty value unchanged", async () => {
    const config = await loadConfig({ NEXT_PUBLIC_API_URL: "https://api.example.test" });
    expect(config.env.NEXT_PUBLIC_API_URL).toBe("https://api.example.test");
  });
});

describe("next.config static security headers", () => {
  it("denies framing, content sniffing and referrer leakage", async () => {
    const headers = await headersFor();
    expect(headerValue(headers, "X-Frame-Options")).toBe("DENY");
    expect(headerValue(headers, "X-Content-Type-Options")).toBe("nosniff");
    expect(headerValue(headers, "Referrer-Policy")).toBe("no-referrer");
    expect(headerValue(headers, "Permissions-Policy")).toContain("camera=()");
  });

  it("does not claim HSTS while the app is served over http", async () => {
    // Sent over http it is ignored by browsers, so emitting it would be a false
    // claim in the configuration rather than a protection.
    const headers = await headersFor({ NEXT_PUBLIC_APP_URL: "http://localhost:3000" });
    expect(headerValue(headers, "Strict-Transport-Security")).toBeUndefined();
  });

  it("does claim HSTS once the app is served over https", async () => {
    const headers = await headersFor({ NEXT_PUBLIC_APP_URL: "https://vantor.example" });
    expect(headerValue(headers, "Strict-Transport-Security")).toContain("max-age=");
  });

  it("turns off the X-Powered-By fingerprint", async () => {
    const config = await loadConfig();
    expect(config.poweredByHeader).toBe(false);
  });
});

describe("proxy.ts content security policy", () => {
  it("puts a content security policy on the app's own responses", async () => {
    expect(await cspFor()).toBeTruthy();
  });

  it("does not permit inline script — the regression this policy exists for", async () => {
    // `unsafe-inline` in script-src is the thing that makes a CSP decorative.
    // The API's own test forbids it on the API side; the pages a user actually
    // reads are served by Next, so the same rule has to hold here.
    const script = directive(await cspFor(), "script-src");
    expect(script).toBeTruthy();
    expect(script).not.toContain("'unsafe-inline'");
    // A nonce is what lets Next's own bootstrap scripts run without it.
    expect(script).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
    expect(script).toContain("'strict-dynamic'");
  });

  it("mints a fresh nonce per request", async () => {
    const first = directive(await cspFor(), "script-src");
    const second = directive(await cspFor(), "script-src");
    const nonceOf = (s: string) => s.split("'nonce-")[1]?.split("'")[0] ?? "";
    expect(nonceOf(first)).not.toBe(nonceOf(second));
    expect(nonceOf(first).length).toBeGreaterThanOrEqual(16);
  });

  it("denies framing, object embedding and base-tag hijacking", async () => {
    const csp = await cspFor();
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-src 'none'");
  });

  it("derives the allowed origins from configuration rather than hardcoding them", async () => {
    // A hardcoded `http://localhost:8000` makes the policy a lie in every
    // deployment that is not on localhost: the browser blocks the API call and
    // the app looks broken with no indication why.
    const csp = await cspFor({ NEXT_PUBLIC_API_URL: "https://api.example.test" });
    expect(csp).toContain("https://api.example.test");
    expect(csp).not.toContain("localhost:8000");
  });

  it("allows the browser-reachable identity provider in connect-src", async () => {
    // The OIDC code exchanges the code and refreshes tokens from the browser,
    // so the IdP origin must be reachable under CSP. The API's own issuer may
    // be an in-network name the browser cannot resolve; this value is the
    // public one.
    const csp = await cspFor({
      NEXT_PUBLIC_API_URL: "https://api.example.test",
      OIDC_PUBLIC_ISSUER: "https://id.example.test/realms/vantor",
    });
    expect(csp).toContain("https://id.example.test");
  });

  it("names no identity provider when none is configured", async () => {
    const csp = await cspFor({ NEXT_PUBLIC_API_URL: "https://api.example.test", OIDC_PUBLIC_ISSUER: undefined });
    expect(csp).not.toContain("id.example.test");
  });

  it("emits a same-origin connect policy when the API shares the app's origin", async () => {
    // The single-container image builds with an empty NEXT_PUBLIC_API_URL so
    // the browser calls `/api` on its own origin. An empty value must not
    // produce a dangling `connect-src 'self' ` with a trailing origin-less
    // space, and must never throw on `new URL("")`.
    const csp = await cspFor({ NEXT_PUBLIC_API_URL: "", OIDC_PUBLIC_ISSUER: undefined });
    expect(csp).toContain("connect-src 'self';");
    expect(csp).not.toContain("localhost:8000");
  });

  it("allows the app's own origin so it can load at all", async () => {
    const csp = await cspFor();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toMatch(/connect-src[^;]*'self'/);
  });

  it("does not claim upgrade-insecure-requests over http, and does over https", async () => {
    expect(await cspFor({ NEXT_PUBLIC_APP_URL: "http://localhost:3000" })).not.toContain("upgrade-insecure-requests");
    expect(await cspFor({ NEXT_PUBLIC_APP_URL: "https://vantor.example" })).toContain("upgrade-insecure-requests");
  });
});
