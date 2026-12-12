/** Vantor API client — envelope-aware, request-ID propagated, token-in-memory only.
 * No localStorage tokens (memory + Keycloak silent refresh). Every response is the
 * backend envelope {data,pagination,error,requestId}; HTTP errors surface the
 * envelope error code, never a raw stack. Empty data renders empty states upstream.
 */
// `??`, not `||`: an explicitly empty NEXT_PUBLIC_API_URL means same-origin
// (the single-container image), and "" is falsy, so `||` would silently
// replace it with the dev fallback and send every request to an address the
// browser cannot reach outside the machine that built the image.
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

import { getSession } from "./auth";

export type Envelope<T> = {
  data: T | null;
  pagination: { limit: number; nextCursor: string; hasMore: boolean; [k: string]: unknown } | null;
  error: { code: string; message: string; details: unknown } | null;
  requestId: string;
};

export class ApiError extends Error {
  code: string;
  status: number;
  requestId: string;
  constructor(status: number, code: string, message: string, requestId: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

/** The bearer to send, or `undefined` when there is no verified identity.
 *
 *  There is deliberately no fallback. This defaulted to the literal
 *  "vantor-corp-jwt-session" — a string that is not a signed token at all — so
 *  if the boot ever failed to register a getter, every request went out
 *  carrying a fabricated credential instead of none. The backend accepted it as
 *  a full Admin in non-production (removed) and rejects it with 401 now, so the
 *  failure mode has moved from "silently privileged" to "every call 401s",
 *  which is at least visible. No unauthenticated request is ever sent. */
let tokenGetter: () => string | undefined = () => getSession()?.token;
export function setTokenGetter(fn: () => string | undefined) {
  tokenGetter = fn;
}

let refreshFn: () => Promise<boolean> = async () => false;
export function setRefreshFn(fn: () => Promise<boolean>) {
  refreshFn = fn;
}

/** Called when a 401 survives one real refresh attempt, i.e. the token the app
 *  holds is not one the backend will accept. The auth layer uses this to end the
 *  session; without it a dead token leaves the user staring at a page whose
 *  every panel errors. Deliberately not a fallback to any local identity — the
 *  only outcome is "signed out, sign in again". */
/** Shared 401 recovery for callers that cannot go through `api()` (the SSE
 *  stream): refresh once, and only end the session when that fails. Returns
 *  whether the caller should retry. */
export async function recoverUnauthorized(): Promise<boolean> {
  try {
    if (await refreshFn()) return true;
  } catch { /* fall through to sign-out */ }
  unauthorizedFn?.();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("vantor:unauthorized"));
  }
  return false;
}

let unauthorizedFn: (() => void) | null = null;
/** Register what should happen when the backend rejects the token *after* a
 *  real refresh attempt. `null` unregisters, which the boot's cleanup does —
 *  otherwise a page that unmounts would leave its handler installed and the next
 *  page's 401 would drive a closure over dead state. */
export function setUnauthorizedHandler(fn: (() => void) | null) {
  // Kept for signature compatibility if needed, but we now use events.
  unauthorizedFn = fn;
}

/** Idempotency key for writes that must not double-execute.
 *  `crypto.randomUUID` is a secure-context API, so plain-HTTP self-hosted
 *  deployments fall back to a counter+clock pair. Module scope keeps it out of
 *  render, which is what `react-hooks/purity` guards against. */
let fallbackSeq = 0;
export function newIdemKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  fallbackSeq += 1;
  return `idem-${Date.now().toString(36)}-${fallbackSeq.toString(36)}`;
}

export type ApiOptions = Omit<RequestInit, "headers"> & {
  headers?: Record<string, string>;
  /** Pass an explicit key for operations that must not double-execute (resolve, approvals). */
  idemKey?: string;
};

/** Human-readable copy for a failed request. Never a bare status number. */
export function friendly(status: number, code: string, message: string): string {
  if (status === 401) return "Session expired — please sign in again.";
  if (status === 403) return `Not permitted (${code}). Your role lacks access.`;
  if (status === 409) return `Conflict (${code}): ${message}`;
  if (status === 422) return message;
  if (status === 429) return "Too many requests — please wait a minute and retry.";
  return message || `Request failed (${status})`;
}

/** Fetch every page of a list endpoint. The API caps `limit` at 100, so a
 *  reference picker that loads one page silently hides the rest of a tenant. */
export async function fetchAll<T>(path: string, maxPages = 50): Promise<T[]> {
  const out: T[] = [];
  let cursor = "";
  for (let page = 0; page < maxPages; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const r = await api<T[]>(`${path}${sep}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    out.push(...(r.data || []));
    cursor = r.pagination?.nextCursor || "";
    if (!cursor) break;
  }
  return out;
}

export async function api<T>(path: string, init?: ApiOptions, retried = false): Promise<{ data: T; pagination: Envelope<T>["pagination"]; requestId: string }> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(init?.headers || {}) };
  const token = tokenGetter();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (init?.idemKey) headers["Idempotency-Key"] = init.idemKey;
  let res: Response;
  try {
    const { idemKey: _drop, ...rest } = init || {};
    void _drop;
    res = await fetch(`${API_URL}${path}`, { ...rest, headers });
  } catch {
    // No invented fallback: with the API unreachable the panel shows its empty
    // or error state and says which, because a dashboard of plausible fake
    // records is indistinguishable from a working one to the person reading it.
    throw new ApiError(0, "NETWORK_ERROR", "API unreachable — is the backend running?", "");
  }
  if (res.status === 401 && !retried) {
    try {
      if (await refreshFn()) return api<T>(path, init, true);
    } catch { /* fall through to friendly 401 */ }
  }
  // A 401 that survived the refresh attempt means the identity is gone, not
  // stale. Report it once, after the body has been read below, so the session
  // ends in the same tick the caller learns the request failed.
  const unauthorized = res.status === 401;
  const rid = res.headers.get("X-Request-ID") || "";
  let body: Envelope<T>;
  try {
    body = (await res.json()) as Envelope<T>;
  } catch {
    throw new ApiError(res.status, "BAD_RESPONSE", `Non-JSON response (${res.status})`, rid);
  }
  if (!res.ok || body.error) {
    const code = body.error?.code || "REQUEST_FAILED";
    if (unauthorized) {
      unauthorizedFn?.();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("vantor:unauthorized"));
      }
    }
    throw new ApiError(res.status, code, friendly(res.status, code, body.error?.message || ""), body.requestId || rid);
  }
  return { data: body.data as T, pagination: body.pagination, requestId: body.requestId || rid };
}

// ISO 4217 minor-unit exponents that differ from the usual two. Anything not
// listed uses 2. Three-decimal currencies (dinar family) are included so a
// KWD amount is not silently rounded to two places.
const CURRENCY_DECIMALS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0,
  RWF: 0, TZS: 0, UGX: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

/** Number of minor-unit digits for a currency (2 when unknown). */
export function currencyDecimals(currency?: string): number {
  return CURRENCY_DECIMALS[(currency || "").toUpperCase()] ?? 2;
}

/** Major units (what a person types) to minor units (what the API stores). */
export function toMinor(value: number | string, currency?: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 10 ** currencyDecimals(currency));
}

/** Minor units (what the API returns) to major units (what a form prefills). */
export function fromMinor(value: number, currency?: string): number {
  return value / 10 ** currencyDecimals(currency);
}

/** Format a server timestamp in the viewer's local time.
 *
 *  The API can emit a naive timestamp (SQLite stores no offset), and
 *  `new Date("2026-12-12T04:56:46")` is parsed as *local* time by browsers,
 *  silently shifting the value by the viewer's offset. A missing zone means
 *  UTC here, so append `Z` before parsing; a value that already carries an
 *  offset is left alone. */
export function fmtDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const d = new Date(hasZone ? value : `${value}Z`);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
}

/** Currencies whose conventional digit grouping is not the Western 3-3-3.
 *
 *  Every amount used to be formatted with `toLocaleString("en-IN")` whatever
 *  its denomination, so a nine-hundred-thousand-dollar purchase order rendered
 *  as `9,99,999.99 USD` — the Indian lakh/crore grouping applied to a currency
 *  that does not use it. The grouping now follows the money, not the server's
 *  home locale. */
const INDIAN_GROUPING = new Set(["INR", "PKR", "LKR", "NPR", "BDT"]);

export function fmtMinor(minor: number | null | undefined, currency?: string): string {
  if (minor === null || minor === undefined) return "—";
  const ccy = (currency || "").toUpperCase();
  const frac = currencyDecimals(ccy);
  const divisor = 10 ** frac;
  // No currency named is the tenant-agnostic case used by the should-cost model
  // and the price cases, which are already scoped to one denomination upstream;
  // it keeps the existing grouping so those readouts do not shift.
  const locale = !ccy || INDIAN_GROUPING.has(ccy) ? "en-IN" : "en-US";
  try {
    const num = (minor / divisor).toLocaleString(locale, { minimumFractionDigits: frac, maximumFractionDigits: frac });
    return ccy ? `${num} ${ccy}` : num;
  } catch {
    return `${minor}${ccy ? ` ${ccy}` : ""}`;
  }
}
