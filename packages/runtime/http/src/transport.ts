import { CapacitorHttp, type HttpOptions, type HttpResponseType } from "@capacitor/core"
import {
  bytesToBase64,
  extractSetCookies,
  followRedirects,
  isCapacitor,
  isRequestScopedCookie,
  MAX_COOKIE_REDIRECTS,
  mergeScopedCookies,
  SimpleCookieJar,
  splitSetCookie,
  withCookieHeader,
  type HttpRequest,
  type HttpResponse,
} from "@orahako/sdk"

export const DEFAULT_TIMEOUT_MS = 30_000
export const MAX_REDIRECTS = MAX_COOKIE_REDIRECTS
export const DEFAULT_PROXY_PATH = "/api/proxy"

const DEFAULT_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8"
const DEFAULT_ACCEPT_LANGUAGE = "zh-CN,zh;q=0.9,en;q=0.8"

export interface TransportOptions {
  readonly proxyPath?: string
  readonly isNative?: () => boolean
}

function defaultUserAgent(): string {
  return typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
    ? navigator.userAgent
    : ""
}

function stripUrlFragment(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ""
    return parsed.toString()
  } catch {
    const hashIndex = url.indexOf("#")
    return hashIndex === -1 ? url : url.slice(0, hashIndex)
  }
}

function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  const lower = name.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === lower)
}

function extractHeaderCookie(headers: Readonly<Record<string, string>> | undefined): string {
  if (!headers) return ""
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "cookie") return value
  }
  return ""
}

function resolveCapacitorResponseType(raw: string | undefined): HttpResponseType {
  switch (raw) {
    case "arraybuffer":
    case "blob":
    case "json":
    case "text":
    case "document":
      return raw
    case "base64":
      return "arraybuffer"
    default:
      return "text"
  }
}

const PROXY_RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "accept-encoding",
  "x-proxy-target",
  "x-proxy-cookie",
  "x-proxy-manual-redirect",
  "x-proxy-ua",
  "x-proxy-referer",
  "x-proxy-origin",
])

async function proxyHttpSend(req: HttpRequest, proxyPath: string): Promise<HttpResponse> {
  const allowsBody = req.method !== "GET" && req.method !== "HEAD"
  const requestBody = allowsBody ? req.body : undefined
  const isFormData = typeof FormData !== "undefined" && requestBody instanceof FormData
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    const lower = key.toLowerCase()
    if (lower === "cookie") continue
    if (isFormData && lower === "content-type") continue
    if (lower === "user-agent") {
      headers.set("x-proxy-ua", value)
    } else if (lower === "referer") {
      headers.set("x-proxy-referer", value)
    } else if (lower === "origin") {
      headers.set("x-proxy-origin", value)
    } else if (
      lower === "accept-encoding" ||
      lower === "host" ||
      lower === "content-length" ||
      lower === "connection"
    ) {
      continue
    } else {
      headers.set(key, value)
    }
  }

  if (!headers.has("x-proxy-ua")) {
    const ua = defaultUserAgent()
    if (ua) headers.set("x-proxy-ua", ua)
  }
  if (!headers.has("accept")) {
    headers.set("accept", DEFAULT_ACCEPT)
  }
  if (!headers.has("accept-language")) {
    headers.set("accept-language", DEFAULT_ACCEPT_LANGUAGE)
  }

  const cookieHeader = mergeScopedCookies(extractHeaderCookie(req.headers), req.url, req.cookies)
  if (cookieHeader) {
    headers.set("x-proxy-cookie", cookieHeader)
  }
  headers.set("x-proxy-manual-redirect", "1")

  const targetUrl = stripUrlFragment(req.url)
  let proxyUrl = proxyPath
  if (req.proxyTargetInHeader) {
    headers.set("x-proxy-target", targetUrl)
  } else {
    const separator = proxyPath.includes("?") ? "&" : "?"
    proxyUrl = `${proxyPath}${separator}url=${encodeURIComponent(targetUrl)}`
  }

  for (const [key, value] of Object.entries(req.proxyHeaders ?? {})) {
    const lower = key.toLowerCase()
    if (PROXY_RESERVED_HEADERS.has(lower)) continue
    headers.set(key, value)
  }

  const timeoutSignal = AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const response = await fetch(proxyUrl, {
    method: req.method,
    headers,
    body: requestBody,
    cache: "no-store",
    redirect: "follow",
    signal: req.signal ? AbortSignal.any([timeoutSignal, req.signal]) : timeoutSignal,
  })

  let parsedSetCookies: string[] = []
  const encodedSetCookie = response.headers.get("x-proxy-set-cookie")
  if (encodedSetCookie) {
    try {
      const b64 = encodedSetCookie.split(", ").join("")
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const setCookies: unknown = JSON.parse(new TextDecoder().decode(bytes))
      if (Array.isArray(setCookies)) {
        parsedSetCookies = setCookies.filter((item): item is string => typeof item === "string")
      }
    } catch {
      // Malformed proxy Set-Cookie chunk is ignored safely.
    }
  }

  const respHeaders: Record<string, string | string[]> = {}
  for (const [key, value] of response.headers.entries()) {
    const lower = key.toLowerCase()
    if (lower === "x-proxy-set-cookie" || lower === "x-proxy-status") continue
    if (lower.startsWith("access-control-")) continue
    respHeaders[lower] = value
  }
  if (parsedSetCookies.length > 0) {
    respHeaders["set-cookie"] = parsedSetCookies
  }

  const rawUpstreamStatus = response.headers.get("x-proxy-status")
  const parsedUpstreamStatus = rawUpstreamStatus ? Number(rawUpstreamStatus) : NaN
  const hasUpstreamStatus =
    Number.isInteger(parsedUpstreamStatus) &&
    parsedUpstreamStatus >= 100 &&
    parsedUpstreamStatus <= 599
  const realStatus = hasUpstreamStatus ? parsedUpstreamStatus : response.status
  const proxyError = !hasUpstreamStatus && response.status >= 400

  return {
    status: realStatus,
    headers: respHeaders,
    url: req.url,
    ...(proxyError ? { proxyError: true } : {}),
    text: () => response.clone().text(),
    arrayBuffer: () => response.clone().arrayBuffer(),
  }
}

const DIRECT_FORBIDDEN_HEADERS = new Set([
  "cookie",
  "user-agent",
  "referer",
  "origin",
  "host",
  "accept-encoding",
  "content-length",
  "connection",
])

async function directHttpSend(req: HttpRequest): Promise<HttpResponse> {
  const allowsBody = req.method !== "GET" && req.method !== "HEAD"
  const requestBody = allowsBody ? req.body : undefined
  const isFormData = typeof FormData !== "undefined" && requestBody instanceof FormData
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    const lower = key.toLowerCase()
    if (DIRECT_FORBIDDEN_HEADERS.has(lower) || lower.startsWith("x-proxy-")) continue
    if (isFormData && lower === "content-type") continue
    headers.set(key, value)
  }

  const targetUrl = stripUrlFragment(req.url)
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const response = await fetch(targetUrl, {
    method: req.method,
    headers,
    body: requestBody,
    cache: "no-store",
    redirect: req.redirect,
    signal: req.signal ? AbortSignal.any([timeoutSignal, req.signal]) : timeoutSignal,
  })

  const respHeaders: Record<string, string | string[]> = {}
  for (const [key, value] of response.headers.entries()) {
    respHeaders[key.toLowerCase()] = value
  }

  return {
    status: response.status,
    headers: respHeaders,
    url: response.url || req.url,
    text: () => response.clone().text(),
    arrayBuffer: () => response.clone().arrayBuffer(),
  }
}

type CapacitorFormDataEntry =
  | { readonly type: "string"; readonly key: string; readonly value: string }
  | {
      readonly type: "base64File"
      readonly key: string
      readonly value: string
      readonly fileName: string
      readonly contentType: string
    }

async function serializeCapacitorFormData(form: FormData): Promise<CapacitorFormDataEntry[]> {
  const entries: CapacitorFormDataEntry[] = []
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      entries.push({ type: "string", key, value })
    } else {
      const bytes = new Uint8Array(await value.arrayBuffer())
      const fileName =
        "name" in value && typeof value.name === "string" && value.name.length > 0
          ? value.name
          : "file"
      entries.push({
        type: "base64File",
        key,
        value: bytesToBase64(bytes),
        fileName,
        contentType: value.type || "application/octet-stream",
      })
    }
  }
  return entries
}

/**
 * Races an in-flight native promise against an AbortSignal. CapacitorHttp does
 * not expose a native cancel handle, so the underlying call still runs to
 * completion in the background while JS rejects immediately and suppresses any
 * late settlement errors.
 */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DOMException("The operation was aborted.", "AbortError"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

async function capacitorHttpSend(req: HttpRequest): Promise<HttpResponse> {
  if (typeof CapacitorHttp?.request !== "function") {
    throw new Error("CapacitorHttp not available")
  }
  if (req.signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError")
  }

  const allowsBody = req.method !== "GET" && req.method !== "HEAD"
  const requestBody = allowsBody ? req.body : undefined
  const isFormData = typeof FormData !== "undefined" && requestBody instanceof FormData
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    const lower = key.toLowerCase()
    if (lower === "cookie") continue
    if (isFormData && lower === "content-type") continue
    headers[key] = value
  }
  if (isFormData) {
    headers["Content-Type"] = "multipart/form-data"
  }

  const cookieHeader = mergeScopedCookies(extractHeaderCookie(req.headers), req.url, req.cookies)
  if (cookieHeader) {
    headers["Cookie"] = cookieHeader
  }
  if (!hasHeader(headers, "User-Agent")) {
    const ua = defaultUserAgent()
    if (ua) headers["User-Agent"] = ua
  }
  if (!hasHeader(headers, "Accept")) {
    headers["Accept"] = DEFAULT_ACCEPT
  }
  if (!hasHeader(headers, "Accept-Language")) {
    headers["Accept-Language"] = DEFAULT_ACCEPT_LANGUAGE
  }

  const options: HttpOptions = {
    method: req.method,
    url: req.url,
    headers,
    connectTimeout: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    readTimeout: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    disableRedirects: true,
    responseType: resolveCapacitorResponseType(req.responseType),
    ...(isFormData
      ? {
          dataType: "formData",
          data: await serializeCapacitorFormData(requestBody as FormData),
        }
      : requestBody !== undefined
        ? { data: requestBody instanceof URLSearchParams ? requestBody.toString() : requestBody }
        : {}),
  }

  if (req.signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError")
  }

  const response = await raceWithAbort(CapacitorHttp.request(options), req.signal)

  // CapacitorHttp preserves upstream header casing; normalize all keys to lowercase.
  const rawHeaders: Readonly<Record<string, unknown>> = response.headers ?? {}
  const normalizedHeaders: Record<string, string | string[]> = {}
  for (const [key, rawVal] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase()
    if (lower === "set-cookie") {
      const parsed = Array.isArray(rawVal)
        ? rawVal.flatMap((item) => (typeof item === "string" ? splitSetCookie(item) : []))
        : typeof rawVal === "string"
          ? splitSetCookie(rawVal)
          : []
      if (parsed.length > 0) {
        normalizedHeaders["set-cookie"] = parsed
      }
    } else if (Array.isArray(rawVal)) {
      normalizedHeaders[lower] = rawVal.filter((item): item is string => typeof item === "string")
    } else if (typeof rawVal === "string") {
      normalizedHeaders[lower] = rawVal
    }
  }

  const isBase64 =
    req.responseType === "arraybuffer" ||
    req.responseType === "blob" ||
    req.responseType === "base64"

  return {
    status: response.status,
    headers: normalizedHeaders,
    url: response.url || req.url,
    text: async () => {
      const data: unknown = response.data
      if (data === null || data === undefined) return ""
      if (typeof data === "string") return data
      if (typeof data === "object") return JSON.stringify(data)
      return String(data)
    },
    arrayBuffer: async () => {
      const data: unknown = response.data
      if (isBase64) {
        const binary = atob(String(data ?? ""))
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        return bytes.buffer
      }
      const encoder = new TextEncoder()
      return encoder.encode(String(data ?? "")).buffer
    },
  }
}

export async function executeTransportHop(
  req: HttpRequest,
  options?: TransportOptions
): Promise<HttpResponse> {
  const native = (options?.isNative ?? isCapacitor)()
  if (native) {
    return capacitorHttpSend(req)
  }
  if (req.transport === "direct") {
    return directHttpSend(req)
  }
  const proxyPath = options?.proxyPath ?? DEFAULT_PROXY_PATH
  return proxyHttpSend(req, proxyPath)
}

export async function executeStatelessTransport(
  req: HttpRequest,
  options?: TransportOptions
): Promise<HttpResponse> {
  const native = (options?.isNative ?? isCapacitor)()
  if (req.redirect === "manual" || (!native && req.transport === "direct")) {
    return executeTransportHop(req, options)
  }

  const ephemeralJar = new SimpleCookieJar()
  const initialCookie = extractHeaderCookie(req.headers)
  if (initialCookie) {
    for (const pair of initialCookie.split(";")) {
      const trimmed = pair.trim()
      if (trimmed) {
        await ephemeralJar.setCookie(trimmed, req.url, { ignoreError: true })
      }
    }
  }

  return followRedirects(req, async (hopRequest) => {
    const jarCookie = await ephemeralJar.getCookieString(hopRequest.url)
    const cookieHeader = mergeScopedCookies(jarCookie, hopRequest.url, req.cookies)
    const headers = withCookieHeader(hopRequest.headers, cookieHeader)

    const response = await executeTransportHop({ ...hopRequest, headers }, options)

    for (const setCookie of extractSetCookies(response.headers)) {
      if (!isRequestScopedCookie(req, setCookie)) {
        await ephemeralJar.setCookie(setCookie, hopRequest.url, { ignoreError: true })
      }
    }

    return response
  })
}
