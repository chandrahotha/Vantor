/** @type {import('next').NextConfig} */

/**
 * Static security headers for the *web app's own* responses.
 *
 * The Content-Security-Policy is NOT here: it needs a per-request nonce so that
 * `script-src` can drop `'unsafe-inline'`, and a static header cannot carry a
 * fresh nonce. It is built and set in `proxy.ts` (the Next 16 name for the
 * middleware convention), which mints one nonce per request and hands it to
 * Next through the request's CSP header. `next.config.test.ts` asserts the
 * policy that comes out of `proxy.ts` — including that `script-src` has no
 * `'unsafe-inline'` — so the two cannot drift.
 *
 * The frame, referrer and content-type policies are the parts that do most of
 * the work in practice: this app never needs to be framed, and it never sends a
 * referrer to a third party.
 */
/** The in-container API address, used only by the server-side proxy.
 *
 *  Empty is meaningful and is what the single-container image uses: the web app
 *  then calls `/api/...` on its own origin and Next proxies it to the API in
 *  the same container (see `rewrites` below). That keeps the image free of any
 *  build-time knowledge of the host it will be deployed to — baking
 *  `http://localhost:8000` into the bundle is what makes an image that works
 *  only on the machine that built it.
 */
const INTERNAL_API = process.env.INTERNAL_API_URL || "";
const APP_ORIGIN = new URL(
  process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
).origin;
const IS_HTTPS = APP_ORIGIN.startsWith("https://");

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  ...(IS_HTTPS
    ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }]
    : []),
];

const nextConfig = {
  reactStrictMode: true,
  output: "standalone",
  // Next advertises itself with `X-Powered-By: Next.js` by default. That is a
  // free fingerprint for a scanner and buys nothing, so it is turned off.
  poweredByHeader: false,
  env: {
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
    // `??`, not `||`: an explicitly empty NEXT_PUBLIC_API_URL means same-origin
    // (see the note on `INTERNAL_API` above) and must reach the client bundle as "", not as the
    // hardcoded dev fallback. `||` treats "" as unset because it is falsy, so
    // this used to rewrite the single-container image's deliberate same-origin
    // setting back into `http://localhost:8000` — a host unreachable from the
    // browser outside the machine that built the image, which made every API
    // call from the UI fail on an otherwise-healthy deployment.
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000",
  },
  /** Same-origin API proxy for the single-container image.
   *
   *  Only active when `INTERNAL_API_URL` is set, so the Compose stack — where
   *  the browser talks to the API directly on its own host — is untouched.
   */
  async rewrites() {
    if (!INTERNAL_API) return [];
    return [{ source: "/api/:path*", destination: `${INTERNAL_API}/api/:path*` }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};
export default nextConfig;
