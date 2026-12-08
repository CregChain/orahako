import type { CookieJar, HttpRequest, HttpResponse } from "@orahako/sdk"
import { ProviderError, ProviderErrorCode } from "./errors"
import type { SessionService } from "./services"
import type { CasSlice } from "./slices"

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const DEFAULT_MAX_REDIRECTS = 5

/**
 * Target URL allowlist for CAS service ticket handoff and guarded redirects.
 * Prevents open-redirect leaks of one-time CAS service tickets.
 */
export interface CasTargetAllowlist {
  /** Allowed exact URL origins (e.g. `["https://ecard.example.edu.cn"]`). */
  readonly origins: readonly string[]
  /** Optional allowed pathname prefixes (each matched by exact path or prefix). */
  readonly pathPrefixes?: readonly string[]
}

export interface CasGuardedRequestOptions {
  /** Allowed target origins/path prefixes for initial and redirected URLs. */
  readonly allowlist: CasTargetAllowlist
  /** Maximum redirect hops to follow manually. Defaults to 5. */
  readonly maxRedirects?: number
}

export interface CasTicketHandoffOptions extends CasGuardedRequestOptions {
  /** Target service URL passed to `cas.acquireServiceTicket(serviceUrl)`. */
  readonly serviceUrl: string
  /** Optional headers sent on the ticket handoff GET request. */
  readonly headers?: Readonly<Record<string, string>>
  /** Optional request timeout in milliseconds. */
  readonly timeoutMs?: number
}

export interface CasTicketHandoffResult {
  readonly ticket: string
  readonly redirectUrl: string
  readonly finalUrl: string
  readonly response: HttpResponse
}

function normalizeOrigins(origins: readonly string[]): Set<string> {
  const allowed = new Set<string>()
  for (const raw of origins) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        allowed.add(parsed.origin)
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return allowed
}

function matchesPathPrefix(pathname: string, prefix: string): boolean {
  if (prefix === "" || prefix === "/") return true
  if (pathname === prefix) return true
  const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`
  return pathname.startsWith(normalized)
}

/**
 * Validates that `rawUrl` uses `http:`/`https:`, matches one of the allowed
 * origins, and (when specified) matches one of the allowed pathname prefixes.
 */
export function isAllowedCasTargetUrl(rawUrl: string, allowlist: CasTargetAllowlist): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
  const allowedOrigins = normalizeOrigins(allowlist.origins)
  if (!allowedOrigins.has(parsed.origin)) return false
  if (allowlist.pathPrefixes && allowlist.pathPrefixes.length > 0) {
    return allowlist.pathPrefixes.some((prefix) => matchesPathPrefix(parsed.pathname, prefix))
  }
  return true
}

function readLocationHeader(headers: Readonly<Record<string, string | string[]>>): string | null {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "location") continue
    const first = Array.isArray(value) ? value[0] : value
    if (typeof first === "string" && first.trim().length > 0) {
      return first.trim()
    }
  }
  return null
}

export type CasGuardedHttpRequest = Omit<HttpRequest, "redirect"> & {
  readonly redirect?: "manual" | "follow"
}

/**
 * Executes an HTTP request through `session.fetchWithJar` with `redirect: "manual"`,
 * validating both the initial URL and every `Location` redirect hop against `allowlist`.
 */
export async function fetchWithCasRedirectGuard(
  session: Pick<SessionService, "fetchWithJar">,
  jar: CookieJar,
  request: CasGuardedHttpRequest,
  options: CasGuardedRequestOptions
): Promise<{ readonly response: HttpResponse; readonly finalUrl: string }> {
  const maxRedirects = Math.max(0, options.maxRedirects ?? DEFAULT_MAX_REDIRECTS)
  if (!isAllowedCasTargetUrl(request.url, options.allowlist)) {
    throw new ProviderError(
      ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
      `Blocked disallowed CAS target URL: ${request.url}`
    )
  }

  let currentRequest: HttpRequest = { ...request, redirect: "manual" }
  let currentUrl = request.url

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await session.fetchWithJar(jar, currentRequest)
    const finalUrl = response.url || currentUrl

    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl }
    }

    const location = readLocationHeader(response.headers)
    if (!location) {
      return { response, finalUrl }
    }

    if (hop === maxRedirects) {
      throw new ProviderError(
        ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
        `Exceeded maximum CAS redirect hops (${maxRedirects})`
      )
    }

    let nextUrl: string
    try {
      nextUrl = new URL(location, finalUrl).toString()
    } catch {
      throw new ProviderError(
        ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
        `Invalid CAS redirect Location header: ${location}`
      )
    }

    if (!isAllowedCasTargetUrl(nextUrl, options.allowlist)) {
      throw new ProviderError(
        ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
        `Blocked disallowed CAS redirect target: ${nextUrl}`
      )
    }

    const nextMethod =
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && currentRequest.method === "POST")
        ? "GET"
        : currentRequest.method
    const nextBody = nextMethod === "GET" ? undefined : currentRequest.body

    currentUrl = nextUrl
    currentRequest = {
      ...currentRequest,
      url: nextUrl,
      method: nextMethod,
      body: nextBody,
      redirect: "manual",
    }
  }

  throw new ProviderError(
    ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
    `Exceeded maximum CAS redirect hops (${maxRedirects})`
  )
}

/**
 * Acquires a one-time CAS service ticket via `cas.acquireServiceTicket`, verifies
 * the returned `redirectUrl` against `allowlist`, and follows bounded manual
 * redirects into the target service's CookieJar.
 */
export async function handoffCasServiceTicket(
  cas: CasSlice,
  session: Pick<SessionService, "fetchWithJar">,
  jar: CookieJar,
  options: CasTicketHandoffOptions
): Promise<CasTicketHandoffResult> {
  if (!isAllowedCasTargetUrl(options.serviceUrl, options.allowlist)) {
    throw new ProviderError(
      ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
      `Blocked disallowed CAS service URL: ${options.serviceUrl}`
    )
  }

  const { ticket, redirectUrl } = await cas.acquireServiceTicket(options.serviceUrl)
  if (!isAllowedCasTargetUrl(redirectUrl, options.allowlist)) {
    throw new ProviderError(
      ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
      `Blocked disallowed CAS ticket redirect URL: ${redirectUrl}`
    )
  }

  const { response, finalUrl } = await fetchWithCasRedirectGuard(
    session,
    jar,
    {
      url: redirectUrl,
      method: "GET",
      headers: options.headers,
      timeoutMs: options.timeoutMs,
      redirect: "manual",
    },
    {
      allowlist: options.allowlist,
      maxRedirects: options.maxRedirects,
    }
  )

  return {
    ticket,
    redirectUrl,
    finalUrl,
    response,
  }
}
