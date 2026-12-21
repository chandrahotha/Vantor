import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Per-request CSP nonce for the web app's own documents.
 *
 * The API has shipped a strict, nonce-based CSP since VNT-031, and
 * `backend/tests/test_security_headers.py` asserts that `script-src` carries no
 * `'unsafe-inline'` because "`unsafe-inline` in script-src is the thing that
 * makes a CSP decorative". The web app — the host that actually serves the
 * pages a user reads — was still sending `script-src 'self' 'unsafe-inline'`
 * from `next.config.mjs`, so the policy protecting the application UI was
 * decorative in exactly the way that test forbids on the API side.
 *
 * A static header cannot fix that: Next inlines its bootstrap and flight data
 * into the document, so the only way to drop `'unsafe-inline'` is to allow
 * those specific scripts by nonce. This file mints one nonce per request and
 * puts it on the request's `Content-Security-Policy` header, which is how Next
 * picks it up (`getScriptNonceFromHeaders` in
 * `next/dist/server/app-render/get-script-nonce-from-header.js`) and applies it
 * to every script it emits, including the inline theme-init script in
 * `app/layout.tsx`.
 *
 * Consequences, stated rather than discovered later:
 *  - Pages that read request headers render dynamically. That is the documented
 *    requirement for nonces and is correct for an app where every route is
 *    behind a session anyway.
 *  - The policy is built here, not in `next.config.mjs`, so there is one place
 *    that knows the directives. `next.config.mjs` keeps the headers that do
 *    not vary per request (frame, referrer, content-type, permissions, HSTS).
 */

/** Origins the browser is allowed to talk to, derived from the same env the
 *  app already uses so a deployment that moves its API moves its CSP with it. */
const RAW_API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";
const API_ORIGIN = RAW_API.trim() === "" ? "" : new URL(RAW_API).origin;
const RAW_OIDC = (process.env.OIDC_PUBLIC_ISSUER || "").trim();
const OIDC_ORIGIN = RAW_OIDC ? new URL(RAW_OIDC).origin : "";
const APP_ORIGIN = new URL(
  process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
).origin;
const IS_HTTPS = APP_ORIGIN.startsWith("https://");
const IS_DEV = process.env.NODE_ENV !== "production";

function buildCsp(nonce: string): string {
  return [
    "default-src 'self'",
    // The nonce is the only way an inline script runs. `strict-dynamic` lets
    // the nonced Next bootstrap load its own chunks without listing every
    // chunk URL here; `'unsafe-eval'` is development-only (React devtools and
    // Turbopack need it) and is absent from the production policy.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${IS_DEV ? " 'unsafe-eval'" : ""}`,
    // Styles stay inline: React's `style={{}}` and Next's inlined first-paint
    // CSS are both inline by construction, and style injection is not the
    // script-execution surface this policy exists to close.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${API_ORIGIN ? ` ${API_ORIGIN}` : ""}${OIDC_ORIGIN ? ` ${OIDC_ORIGIN}` : ""}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(IS_HTTPS ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

export function proxy(request: NextRequest) {
  // 128 bits of CSPRNG output, base64 for header use — the same shape the API
  // mints in `core/secheaders.py::new_nonce`.
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = buildCsp(nonce);

  // Next reads the nonce from the *request* CSP header and applies it to every
  // script it emits; `x-nonce` is how a server component can read it by hand.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    /*
     * Every page request, but not static assets or the API proxy: those do not
     * render a document and a nonce on them would be noise. Prefetches are
     * skipped for the same reason — a prefetch does not paint.
     */
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico|icons|manifest.webmanifest).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
