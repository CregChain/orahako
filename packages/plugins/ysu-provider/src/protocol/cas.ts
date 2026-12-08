/**
 * CAS 认证模块 —— 燕山大学统一身份认证网关。
 */
import type {
  CasServiceTicket,
  CookieJar,
  MfaMethodDescriptor,
  MfaMethodKind,
  QrMfaContext,
  QrMfaPollResult,
} from "@orahako/academic-sdk"
import {
  bytesToBase64,
  collectCookies,
  cookieEntryFromJSON,
  headerSingle,
  installCookies,
  type CookieEntry,
  type HttpRequest,
  type HttpResponse,
} from "@orahako/sdk"
import type { YSUContext } from "../context"
import { errorMessage, isPlainRecord } from "../http-utils"
import { YSU_SECURE_KEY_CAS_TGC, YSU_STORAGE_KEY_MFA_FINGERPRINT } from "../ysu-config"

const MFA_FINGERPRINT_COOKIE = "MULTIFACTOR_BROWSER_FINGERPRINT"

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

function desktopUserAgent(appVersion: string): string {
  return `Mozilla/5.0 (X11; Linux x86_64) orahako/${appVersion}`
}

export type MFAMethod = string

export interface MFAChallenge {
  readonly method: MFAMethod
  readonly methodCode: string
  readonly mobileHint: string
  readonly username: string
  readonly raw: Readonly<Record<string, unknown>>
}

export interface Step1Result {
  readonly authenticated: boolean
  readonly needsMfa: boolean
  readonly username: string
  readonly mfaMethods?: readonly MfaMethodDescriptor[]
}

interface CasReauthProtocolSpec {
  readonly kind: MfaMethodKind
  readonly requiresSend?: boolean
  readonly authCodeType?: string
  readonly cooldownSeconds?: number
  readonly defaultLabels: { readonly zh: string; readonly en: string }
  readonly sentTargetFallback?: { readonly zh: string; readonly en: string }
}

const CAS_REAUTH_PROTOCOLS: Readonly<Record<string, CasReauthProtocolSpec>> = {
  "3": {
    kind: "code",
    requiresSend: true,
    authCodeType: "reAuthDynamicCodeType",
    cooldownSeconds: 120,
    defaultLabels: { zh: "短信", en: "SMS" },
  },
  "5": {
    kind: "code",
    requiresSend: true,
    authCodeType: "reAuthCpdailyDynamicCodeType",
    cooldownSeconds: 120,
    defaultLabels: { zh: "今日校园", en: "Cpdaily" },
    sentTargetFallback: { zh: "今日校园 App", en: "Cpdaily App" },
  },
  "8": {
    kind: "qr",
    defaultLabels: { zh: "微信扫码", en: "WeChat QR" },
  },
  "10": {
    kind: "code",
    requiresSend: false,
    defaultLabels: { zh: "动态口令", en: "OTP Code" },
  },
}

const FALLBACK_PROBE_ORDER = ["3", "5", "8"] as const

export function isSupportedCasMfaMethod(method: string): boolean {
  return Object.prototype.hasOwnProperty.call(CAS_REAUTH_PROTOCOLS, method)
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim()
}

function parseReauthParamsBlock(html: string): Record<string, unknown> | null {
  const match = /var\s+reAuthParams\s*=\s*(\{[\s\S]*?\})\s*;/.exec(html)
  if (!match) return null
  try {
    const parsed: unknown = JSON.parse(match[1]!)
    return isPlainRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function buildCasMethodDescriptor(
  typeCode: string,
  locale: "zh" | "en",
  options: {
    readonly label?: string
    readonly description?: string
    readonly defaultSelected?: boolean
  } = {}
): MfaMethodDescriptor | null {
  const spec = CAS_REAUTH_PROTOCOLS[typeCode]
  if (!spec) return null
  const label = options.label?.trim() || spec.defaultLabels[locale]
  return {
    id: typeCode,
    kind: spec.kind,
    label,
    ...(options.description ? { description: options.description } : {}),
    ...(spec.kind === "code" ? { requiresSend: spec.requiresSend !== false } : {}),
    ...(spec.cooldownSeconds !== undefined ? { cooldownSeconds: spec.cooldownSeconds } : {}),
    ...(spec.sentTargetFallback ? { sentTargetFallback: spec.sentTargetFallback[locale] } : {}),
    ...(options.defaultSelected ? { defaultSelected: true } : {}),
  }
}

export function parseReauthPageMethods(
  html: string,
  locale: "zh" | "en" = "zh"
): { readonly parsedFromPage: boolean; readonly methods: MfaMethodDescriptor[] } {
  const params = parseReauthParamsBlock(html)
  const noneAuthType = params?.["noneAuthType"]
  if (noneAuthType === true || noneAuthType === "true") {
    return { parsedFromPage: true, methods: [] }
  }

  const activeType = typeof params?.["reAuthType"] === "string" ? params["reAuthType"] : ""
  const rawTabs: Array<{
    readonly typeCode: string
    readonly label?: string
    readonly isActive: boolean
  }> = []

  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(html, "text/html")
    for (const el of doc.querySelectorAll(".reauth-tab-item")) {
      const typeCode = el.getAttribute("data-type")?.trim() ?? ""
      if (!typeCode) continue
      const label = el.getAttribute("data-name")?.trim() || el.textContent?.trim() || undefined
      rawTabs.push({
        typeCode,
        label,
        isActive: el.classList.contains("reauth-tab-active"),
      })
    }
    for (const el of doc.querySelectorAll(".reauth-tab-more-item")) {
      const typeCode = (el.getAttribute("data-type") || el.getAttribute("id") || "").trim()
      if (!typeCode) continue
      const label =
        el.getAttribute("data-name")?.trim() ||
        el.getAttribute("title")?.trim() ||
        el.textContent?.trim() ||
        undefined
      rawTabs.push({ typeCode, label, isActive: false })
    }
  } else {
    for (const match of html.matchAll(/<div\b([^>]*\breauth-tab-item\b[^>]*)>/gi)) {
      const attrs = parseAttributes(match[1]!)
      const typeCode = attrs["data-type"]?.trim() ?? ""
      if (!typeCode) continue
      const label = attrs["data-name"] ? decodeHtmlEntities(attrs["data-name"]).trim() : undefined
      const className = attrs["class"] ?? ""
      rawTabs.push({
        typeCode,
        label,
        isActive: /\breauth-tab-active\b/.test(className),
      })
    }
    for (const match of html.matchAll(
      /<a\b([^>]*\breauth-tab-more-item\b[^>]*)>([\s\S]*?)<\/a>/gi
    )) {
      const attrs = parseAttributes(match[1]!)
      const typeCode = (attrs["data-type"] || attrs["id"] || "").trim()
      if (!typeCode) continue
      const rawLabel = attrs["data-name"] || attrs["title"] || stripHtmlTags(match[2]!)
      const label = rawLabel ? decodeHtmlEntities(rawLabel).trim() : undefined
      rawTabs.push({ typeCode, label, isActive: false })
    }
  }

  const seen = new Set<string>()
  const methods: MfaMethodDescriptor[] = []
  for (const tab of rawTabs) {
    if (seen.has(tab.typeCode)) continue
    seen.add(tab.typeCode)
    const rawDesc = params?.[`reAuthDec${tab.typeCode}`]
    const description =
      typeof rawDesc === "string" && rawDesc.trim() ? stripHtmlTags(rawDesc) : undefined
    const descriptor = buildCasMethodDescriptor(tab.typeCode, locale, {
      label: tab.label,
      description,
      defaultSelected: tab.isActive || activeType === tab.typeCode,
    })
    if (descriptor) methods.push(descriptor)
  }

  if (rawTabs.length > 0) {
    return { parsedFromPage: true, methods }
  }

  if (activeType) {
    const rawDesc = params?.[`reAuthDec${activeType}`]
    const description =
      typeof rawDesc === "string" && rawDesc.trim() ? stripHtmlTags(rawDesc) : undefined
    const descriptor = buildCasMethodDescriptor(activeType, locale, {
      description,
      defaultSelected: true,
    })
    if (descriptor) {
      return { parsedFromPage: true, methods: [descriptor] }
    }
  }

  return { parsedFromPage: false, methods: [] }
}

export class CASError extends Error {
  constructor(message?: string) {
    super(message)
    this.name = "CASError"
  }
}

export class NeedCaptchaError extends CASError {
  constructor(message?: string) {
    super(message)
    this.name = "NeedCaptchaError"
  }
}

export class IPBlockedError extends CASError {
  constructor(message?: string) {
    super(message)
    this.name = "IPBlockedError"
  }
}

export class LoginFailedError extends CASError {
  constructor(message?: string) {
    super(message)
    this.name = "LoginFailedError"
  }
}

export class MFARequiredError extends CASError {
  constructor(message?: string) {
    super(message)
    this.name = "MFARequiredError"
  }
}

export class MFAFailedError extends CASError {
  constructor(message?: string) {
    super(message)
    this.name = "MFAFailedError"
  }
}

export class NotAuthenticatedError extends CASError {
  constructor(message?: string) {
    super(message)
    this.name = "NotAuthenticatedError"
  }
}

export class CASSessionChangedError extends CASError {
  constructor(message?: string) {
    super(message)
    this.name = "CASSessionChangedError"
  }
}

export class CASProtocolError extends CASError {
  constructor(message?: string) {
    super(message)
    this.name = "CASProtocolError"
  }
}

const ALLOWED_PATH_PREFIX = "/authserver"

function isCasPath(p: string): boolean {
  if (!p) return true
  return p === "/" || p.startsWith(ALLOWED_PATH_PREFIX)
}

function isCasCookie(e: CookieEntry, cookieDomain: string): boolean {
  const domain = e.domain.startsWith(".") ? e.domain.slice(1) : e.domain
  return domain === cookieDomain && isCasPath(e.path)
}

export class CASCredential {
  constructor(public readonly cookies: readonly CookieEntry[]) {}

  static async fromJar(jar: CookieJar, cookieDomain: string): Promise<CASCredential> {
    return new CASCredential(await collectCookies(jar, (e) => isCasCookie(e, cookieDomain)))
  }

  async apply(jar: CookieJar): Promise<void> {
    await installCookies(jar, this.cookies)
  }

  toJSON(): string {
    return JSON.stringify({ cookies: this.cookies.map((c) => ({ ...c })) }, null, 2)
  }

  static fromJSON(s: string, cookieDomain: string): CASCredential {
    const data: unknown = JSON.parse(s)
    if (!isPlainRecord(data) || !("cookies" in data)) {
      throw new Error("invalid CASCredential JSON: missing 'cookies'")
    }
    const rawCookies = data.cookies
    if (!Array.isArray(rawCookies)) {
      throw new Error("invalid CASCredential JSON: 'cookies' must be a list")
    }
    const entries: CookieEntry[] = rawCookies.map((item) => {
      if (!isPlainRecord(item)) {
        throw new TypeError(`invalid cookie entry: ${JSON.stringify(item)}`)
      }
      const e = cookieEntryFromJSON(item)
      if (!e.domain) {
        return { ...e, domain: cookieDomain }
      }
      return e
    })
    return new CASCredential(entries)
  }
}

const VALID_AES_KEY_BYTES: ReadonlySet<number> = new Set([16, 24, 32])

export function _randomString(length: number, aesChars: string): string {
  const alphabetLen = aesChars.length
  const rejectionThreshold = Math.floor(256 / alphabetLen) * alphabetLen
  const out: string[] = []
  const buf = new Uint8Array(length * 2)
  while (out.length < length) {
    crypto.getRandomValues(buf)
    for (let i = 0; i < buf.length && out.length < length; i++) {
      const b = buf[i]!
      if (b < rejectionThreshold) {
        out.push(aesChars[b % alphabetLen]!)
      }
    }
  }
  return out.join("")
}

export async function encryptPassword(
  password: string,
  salt: string,
  aesChars: string
): Promise<string> {
  const encoder = new TextEncoder()
  const keyBytes = encoder.encode(salt)
  if (!VALID_AES_KEY_BYTES.has(keyBytes.length)) {
    throw new CASProtocolError(
      `unexpected pwdEncryptSalt length: ${keyBytes.length} bytes` +
        ` (expected one of ${[...VALID_AES_KEY_BYTES].sort((a, b) => a - b).join(", ")})`
    )
  }

  const data = encoder.encode(_randomString(64, aesChars) + password)
  const iv = encoder.encode(_randomString(16, aesChars))

  const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, [
    "encrypt",
  ])
  const cipherBuffer = await crypto.subtle.encrypt({ name: "AES-CBC", iv }, cryptoKey, data)
  return bytesToBase64(new Uint8Array(cipherBuffer))
}

const REAUTH_KEYWORDS: readonly string[] = ["reAuthCheck", "Multifactor", "reAuthType", "二次认证"]
const IP_FROZEN_KEYWORDS: readonly string[] = ["IP freeze", "has been blocked", "IP被冻结"]
const ERROR_SELECTORS: readonly string[] = [
  "#showErrorTip",
  ".form-errorTip",
  ".help-block",
  ".reauth_error_submit",
]

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(tag)) !== null) {
    const key = m[1]!.toLowerCase()
    const val = m[2] ?? m[3] ?? m[4] ?? ""
    attrs[key] = val
  }
  return attrs
}

function extractHiddenFieldsFallback(
  html: string,
  options: { readonly cllt?: string } = {}
): Record<string, string> {
  const formRe = /<form\b[^>]*>[\s\S]*?<\/form>/gi
  const allForms = Array.from(html.matchAll(formRe), (m) => m[0])
  let scopes: string[]
  if (allForms.length === 0) {
    scopes = [html]
  } else if (options.cllt !== undefined) {
    scopes = allForms.filter((formHtml) => {
      for (const inpMatch of formHtml.matchAll(/<input\b[^>]*>/gi)) {
        const attrs = parseAttributes(inpMatch[0])
        if (attrs["name"] === "cllt" && attrs["value"] === options.cllt) {
          return true
        }
      }
      return false
    })
  } else {
    scopes = allForms
  }

  const fields: Record<string, string> = {}
  for (const scope of scopes) {
    for (const inpMatch of scope.matchAll(/<input\b[^>]*>/gi)) {
      const attrs = parseAttributes(inpMatch[0])
      if (attrs["type"]?.toLowerCase() !== "hidden") continue
      const key = attrs["name"] || attrs["id"]
      if (!key) continue
      fields[key] = attrs["value"] ?? ""
    }
  }
  return fields
}

export function extractHiddenFields(
  html: string,
  options: { readonly cllt?: string } = {}
): Record<string, string> {
  if (typeof DOMParser === "undefined") {
    return extractHiddenFieldsFallback(html, options)
  }
  const document = new DOMParser().parseFromString(html, "text/html")

  let containers: Element[]
  const allForms = Array.from(document.querySelectorAll("form"))
  if (allForms.length === 0) {
    containers = [document.documentElement]
  } else if (options.cllt !== undefined) {
    containers = allForms.filter((f) => {
      const cllt = f.querySelector('input[name="cllt"]')
      return cllt !== null && cllt.getAttribute("value") === options.cllt
    })
  } else {
    containers = allForms
  }

  const fields: Record<string, string> = {}
  for (const container of containers) {
    for (const inp of container.querySelectorAll("input")) {
      const type = inp.getAttribute("type")?.toLowerCase()
      if (type !== "hidden") continue
      const key = inp.getAttribute("name") ?? inp.getAttribute("id")
      if (!key) continue
      fields[key] = inp.getAttribute("value") ?? ""
    }
  }
  return fields
}

export function isReauthPage(html: string): boolean {
  return REAUTH_KEYWORDS.some((k) => html.includes(k))
}

export function isIpFrozen(html: string): boolean {
  return IP_FROZEN_KEYWORDS.some((k) => html.includes(k))
}

function extractErrorMessageFallback(html: string): string | null {
  const patterns = [
    /<([a-z0-9]+)\b[^>]*\bid=["']showErrorTip["'][^>]*>([\s\S]*?)<\/\1>/i,
    /<([a-z0-9]+)\b[^>]*\bclass=["'][^"']*\bform-errorTip\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/i,
    /<([a-z0-9]+)\b[^>]*\bclass=["'][^"']*\bhelp-block\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/i,
    /<([a-z0-9]+)\b[^>]*\bclass=["'][^"']*\breauth_error_submit\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(html)
    if (!match) continue
    const text = match[2]!.replace(/<[^>]*>/g, "").trim()
    if (text) return text
  }
  return null
}

export function extractErrorMessage(html: string): string | null {
  if (typeof DOMParser === "undefined") {
    return extractErrorMessageFallback(html)
  }
  const document = new DOMParser().parseFromString(html, "text/html")
  for (const selector of ERROR_SELECTORS) {
    const el = document.querySelector(selector)
    if (el === null) continue
    const text = el.textContent?.trim()
    if (text) return text
  }
  return null
}

declare global {
  interface Window {
    wx_errcode?: number
    wx_code?: string
  }
}

export interface CASProtocol {
  getJar(): CookieJar
  setJar(jar: CookieJar): void
  setTimeoutMs(ms: number): void
  resetCAS(): void
  restoreCredential(credential: CASCredential): Promise<void>
  getCredentialApplied(): Promise<void>
  saveCASTGC(): Promise<void>
  logoutCAS(): Promise<void>
  prepareLogin(): Promise<void>
  isAuthenticated(): Promise<boolean>
  credential(): Promise<CASCredential>
  checkCaptchaNeeded(username: string): Promise<boolean>
  loginStep1(
    username: string,
    password: string,
    options?: { readonly captcha?: string }
  ): Promise<Step1Result>
  requestMFACode(username: string, method?: MFAMethod): Promise<MFAChallenge>
  submitMFACode(challenge: MFAChallenge, code: string): Promise<CASCredential>
  discoverMFAMethods(signal?: AbortSignal): Promise<readonly MfaMethodDescriptor[]>
  initiateQrMFA(method?: MFAMethod): Promise<QrMfaContext>
  pollQrMFA(uuid: string, lastErrcode?: number, signal?: AbortSignal): Promise<QrMfaPollResult>
  completeQrMFA(code: string, state: string, method?: MFAMethod): Promise<CASCredential>
  authorize(serviceUrl: string, targetJar?: CookieJar): Promise<CookieJar>
  acquireServiceTicket(serviceUrl: string): Promise<CasServiceTicket>
}

export type CasAuthorizer = Pick<CASProtocol, "authorize" | "getCredentialApplied">

interface WechatQrPollRaw {
  errcode: number | null
  code: string
}

const WECHAT_POLL_BASE = "https://lp.open.weixin.qq.com/connect/l/qrconnect"

function resolveWebViewCookieBridge():
  | ((options: { url: string; key: string; value: string; path: string }) => Promise<unknown>)
  | undefined {
  const cap: unknown = Reflect.get(globalThis, "Capacitor")
  if (!isPlainRecord(cap)) return undefined
  const plugins = cap.Plugins
  if (!isPlainRecord(plugins)) return undefined
  const cookiesPlugin = plugins.CapacitorCookies
  if (
    (typeof cookiesPlugin === "object" || typeof cookiesPlugin === "function") &&
    cookiesPlugin !== null
  ) {
    const fn: unknown = Reflect.get(cookiesPlugin, "setCookie")
    if (typeof fn === "function") {
      return (opts) => Promise.resolve(fn.call(cookiesPlugin, opts))
    }
  }
  return undefined
}

function pollWechatQrViaScriptTag(
  uuid: string,
  lastErrcode: number | undefined,
  signal?: AbortSignal
): Promise<WechatQrPollRaw> {
  const { promise, resolve, reject } = Promise.withResolvers<WechatQrPollRaw>()

  let settled = false
  const script = document.createElement("script")

  const cleanup = () => {
    clearTimeout(timer)
    script.remove()
    signal?.removeEventListener("abort", onAbort)
  }
  const fail = (e: Error) => {
    if (settled) return
    settled = true
    cleanup()
    reject(e)
  }
  const onAbort = () => fail(new DOMException("The operation was aborted.", "AbortError"))
  const timer = setTimeout(() => fail(new Error("wechat qr poll timeout")), 30_000)

  window.wx_errcode = undefined
  window.wx_code = undefined

  script.onload = () => {
    if (settled) return
    settled = true
    cleanup()
    resolve({
      errcode: typeof window.wx_errcode === "number" ? window.wx_errcode : null,
      code: window.wx_code || "",
    })
  }
  script.onerror = () => fail(new Error("wechat qr poll script load failed"))

  if (signal?.aborted) {
    onAbort()
    return promise
  }
  signal?.addEventListener("abort", onAbort)

  const lastParam = lastErrcode !== undefined ? `&last=${lastErrcode}` : ""
  script.src = `${WECHAT_POLL_BASE}?uuid=${encodeURIComponent(uuid)}${lastParam}&_=${Date.now()}`
  document.head.appendChild(script)

  return promise
}

export function createCAS(ctx: YSUContext): CASProtocol {
  const aesChars = ctx.config.cas.aesChars
  const desktopUa = desktopUserAgent(ctx.appVersion)

  // Serializes requests that rewrite the server-side re-auth state and cancels
  // stale MFA work whenever resetCAS() replaces the session jar.
  let mfaLock: Promise<void> = Promise.resolve()
  let casGeneration = 0
  let activeMfaAbort: AbortController | null = null
  let cachedMfaMethods: readonly MfaMethodDescriptor[] | null = null

  function createAbortError(message = "The operation was aborted."): Error {
    return typeof DOMException !== "undefined"
      ? new DOMException(message, "AbortError")
      : Object.assign(new Error(message), { name: "AbortError" })
  }

  function withMfaLock<T>(
    run: (signal: AbortSignal, generation: number) => Promise<T>,
    externalSignal?: AbortSignal
  ): Promise<T> {
    const expectedGeneration = casGeneration
    const execute = async (): Promise<T> => {
      if (externalSignal?.aborted || casGeneration !== expectedGeneration) {
        throw createAbortError()
      }
      const controller = new AbortController()
      activeMfaAbort = controller
      const onExternalAbort = () => controller.abort()
      externalSignal?.addEventListener("abort", onExternalAbort, { once: true })
      try {
        const value = await run(controller.signal, expectedGeneration)
        if (controller.signal.aborted || casGeneration !== expectedGeneration) {
          throw createAbortError()
        }
        return value
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort)
        if (activeMfaAbort === controller) activeMfaAbort = null
      }
    }
    const result = mfaLock.then(execute, execute)
    mfaLock = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  let casJar = ctx.session.createCookieJar()
  let timeoutMs = 30_000
  let credentialApplied: Promise<void> = Promise.resolve()
  let loginPageCache: { cerBase: string; html: string; finalUrl: string; ts: number } | null = null
  let loginPageInflight: Promise<{ html: string; finalUrl: string }> | null = null
  const LOGIN_PAGE_CACHE_TTL = 300_000

  function getJar(): CookieJar {
    return casJar
  }

  function setJar(jar: CookieJar): void {
    casJar = jar
  }

  function setTimeoutMs(ms: number): void {
    timeoutMs = ms
  }

  function resetCAS(): void {
    casGeneration += 1
    activeMfaAbort?.abort()
    activeMfaAbort = null
    cachedMfaMethods = null
    casJar = ctx.session.createCookieJar()
    credentialApplied = Promise.resolve()
    loginPageCache = null
    loginPageInflight = null
  }

  async function restoreCredential(cred: CASCredential): Promise<void> {
    credentialApplied = cred.apply(casJar)
    await credentialApplied
  }

  function getCredentialApplied(): Promise<void> {
    return credentialApplied
  }

  async function saveMfaFingerprint(): Promise<void> {
    try {
      const allCookies = await casJar.getAllCookies()
      const fingerprint = allCookies.find(
        (c) =>
          c.name === MFA_FINGERPRINT_COOKIE &&
          Boolean(c.value) &&
          isCasCookie(c, ctx.urls.casCookieDomain)
      )
      if (fingerprint) {
        await ctx.storage.local.setItem(
          YSU_STORAGE_KEY_MFA_FINGERPRINT,
          JSON.stringify({ ...fingerprint })
        )
      }
    } catch {
      // Best-effort device fingerprint persistence; never fail auth flows.
    }
  }

  async function restoreMfaFingerprint(): Promise<void> {
    try {
      const existing = await collectCookies(casJar, (e) => e.name === MFA_FINGERPRINT_COOKIE)
      if (existing.length > 0) return
      const raw = await ctx.storage.local.getItem(YSU_STORAGE_KEY_MFA_FINGERPRINT)
      if (!raw) return
      const parsed: unknown = JSON.parse(raw)
      if (!isPlainRecord(parsed)) return
      const entry = cookieEntryFromJSON(parsed)
      if (!entry.value) return
      const normalized: CookieEntry = entry.domain
        ? entry
        : { ...entry, domain: ctx.urls.casCookieDomain }
      await installCookies(casJar, [normalized])
    } catch {
      // Ignore malformed or unavailable persisted fingerprint.
    }
  }

  async function ensureMfaFingerprint(): Promise<void> {
    try {
      await restoreMfaFingerprint()
      const existing = await collectCookies(casJar, (e) => e.name === MFA_FINGERPRINT_COOKIE)
      if (existing.length > 0) return

      // CAS /authserver/bfp/info sets CASTGC=; Max-Age=0, so only register a new
      // browser fingerprint when casJar has no active CASTGC (e.g. fresh login).
      const activeTgc = await collectCookies(casJar, (e) => e.name === "CASTGC" && Boolean(e.value))
      if (activeTgc.length > 0) return

      const fingerprint = crypto.randomUUID().replaceAll("-", "")
      await _fetch({
        method: "GET",
        url: `${ctx.urls.cas.cerBase}/authserver/bfp/info?bfp=${encodeURIComponent(fingerprint)}&_=${Date.now()}`,
        redirect: "manual",
        timeoutMs: Math.min(timeoutMs, 10_000),
      }).catch(() => {})
      await saveMfaFingerprint()
    } catch {
      // Best-effort fingerprint setup; never block login preparation.
    }
  }

  async function saveCASTGC(): Promise<void> {
    const allCookies = await casJar.getAllCookies()
    for (const c of allCookies) {
      if (c.name === "CASTGC" && c.value) {
        await ctx.storage.secure.setItem(YSU_SECURE_KEY_CAS_TGC, c.value)
        break
      }
    }
    await saveMfaFingerprint()
  }

  async function logoutCAS(): Promise<void> {
    const casUrls = ctx.urls.cas
    const casCookieDomain = ctx.urls.casCookieDomain
    let tgc = await ctx.storage.secure.getItem(YSU_SECURE_KEY_CAS_TGC)
    if (!tgc) {
      const staleTgc = await collectCookies(casJar, (e) => e.name === "CASTGC")
      tgc = staleTgc[0]?.value ?? ""
    }
    if (!tgc) return

    const logoutJar = ctx.session.createCookieJar()
    await logoutJar.setCookie(
      `CASTGC=${tgc}; Domain=${casCookieDomain}; Path=/authserver; Secure`,
      casUrls.authLogout,
      { ignoreError: true }
    )
    await ctx.session.fetchWithJar(logoutJar, {
      method: "GET",
      url: casUrls.authLogout,
      redirect: "follow",
      timeoutMs,
    })
  }

  function currentLocale(): "zh" | "en" {
    return ctx.i18n.getLocale() === "en" ? "en" : "zh"
  }

  function acceptLanguageHeader(): string {
    return currentLocale() === "en" ? "en-US,en;q=0.9" : "zh-CN,zh;q=0.9"
  }

  async function _fetch(req: HttpRequest): Promise<HttpResponse> {
    await credentialApplied
    const hasAcceptLanguage =
      req.headers !== undefined &&
      Object.keys(req.headers).some((key) => key.toLowerCase() === "accept-language")
    const headers = hasAcceptLanguage
      ? req.headers
      : { ...req.headers, "Accept-Language": acceptLanguageHeader() }
    return ctx.session.fetchWithJar(casJar, { ...req, headers })
  }

  async function syncJarCookiesToWebView(): Promise<void> {
    if (!ctx.native.isNative) return
    const setWebViewCookie = resolveWebViewCookieBridge()
    if (!setWebViewCookie) return
    const casCookieDomain = ctx.urls.casCookieDomain
    const cookies = await casJar.getAllCookies()
    for (const c of cookies) {
      if (!c.value) continue
      const host = c.domain.replace(/^\./, "")
      if (!host.includes(casCookieDomain)) continue
      await setWebViewCookie({
        url: `https://${host}${c.path}`,
        key: c.name,
        value: c.value,
        path: c.path,
      })
    }
  }

  function isReauthLocation(url: string, baseAuthUrl: string): boolean {
    const location = new URL(url, baseAuthUrl)
    return (
      location.pathname.includes("reAuthCheck") ||
      location.searchParams.get("isMultifactor") === "true"
    )
  }

  function isUnauthenticatedLocation(url: string, baseAuthUrl: string): boolean {
    const location = new URL(url, baseAuthUrl)
    return location.pathname.includes("/authserver/login") || isReauthLocation(url, baseAuthUrl)
  }

  async function inspectAuthStatus(): Promise<{
    readonly authenticated: boolean
    readonly needsMfa: boolean
    readonly reauthHtml?: string
  }> {
    const casUrls = ctx.urls.cas
    const resp = await _fetch({
      method: "GET",
      url: casUrls.authIndex,
      redirect: "manual",
      timeoutMs,
    })
    if (REDIRECT_STATUSES.has(resp.status)) {
      const location = headerSingle(resp.headers, "location") ?? ""
      if (!location) throw new CASProtocolError("CAS status redirect is missing its destination")
      if (isReauthLocation(location, casUrls.authLogin)) {
        const reauthResp = await _fetch({
          method: "GET",
          url: new URL(location, casUrls.authIndex).toString(),
          headers: { "User-Agent": desktopUa },
          redirect: "manual",
          timeoutMs,
        }).catch(() => null)
        return {
          authenticated: false,
          needsMfa: true,
          reauthHtml: reauthResp ? await reauthResp.text().catch(() => undefined) : undefined,
        }
      }
      if (isUnauthenticatedLocation(location, casUrls.authLogin)) {
        return { authenticated: false, needsMfa: false }
      }
      return { authenticated: true, needsMfa: false }
    }
    if (resp.status === 200) {
      const text = await resp.text()
      if (isIpFrozen(text)) {
        throw new IPBlockedError("IP 被认证网关冻结,请稍后再试或联系管理员")
      }
      if (isReauthLocation(resp.url, casUrls.authLogin)) {
        return { authenticated: false, needsMfa: true, reauthHtml: text }
      }
      if (isUnauthenticatedLocation(resp.url, casUrls.authLogin)) {
        return { authenticated: false, needsMfa: false }
      }
      if (isReauthPage(text)) {
        return { authenticated: false, needsMfa: true, reauthHtml: text }
      }
      return { authenticated: true, needsMfa: false }
    }
    if (resp.status === 401 || resp.status === 403) {
      return { authenticated: false, needsMfa: false }
    }
    throw new CASProtocolError(`CAS status request returned HTTP ${resp.status}`)
  }

  async function isAuthenticated(): Promise<boolean> {
    const status = await inspectAuthStatus()
    return status.authenticated
  }

  async function credential(): Promise<CASCredential> {
    return CASCredential.fromJar(casJar, ctx.urls.casCookieDomain)
  }

  async function checkCaptchaNeeded(username: string): Promise<boolean> {
    const checkUrl = `${ctx.urls.cas.checkCaptcha}?username=${encodeURIComponent(username)}`
    try {
      const resp = await _fetch({
        method: "GET",
        url: checkUrl,
        redirect: "manual",
        timeoutMs: Math.min(timeoutMs, 10_000),
      })
      const parsed: unknown = JSON.parse(await resp.text())
      return isPlainRecord(parsed) && Boolean(parsed["isNeed"])
    } catch (e) {
      if (e instanceof CASError) throw e
      throw new CASProtocolError("Failed to check captcha requirement")
    }
  }

  async function getLoginPage(): Promise<{ html: string; finalUrl: string }> {
    const casUrls = ctx.urls.cas
    if (
      loginPageCache &&
      loginPageCache.cerBase === casUrls.cerBase &&
      Date.now() - loginPageCache.ts < LOGIN_PAGE_CACHE_TTL
    ) {
      return { html: loginPageCache.html, finalUrl: loginPageCache.finalUrl }
    }
    if (loginPageInflight) {
      return loginPageInflight
    }

    loginPageInflight = (async () => {
      try {
        loginPageCache = null
        await restoreMfaFingerprint()
        const url = `${casUrls.authLogin}?service=${encodeURIComponent(casUrls.defaultLoginService)}`

        let resp = await _fetch({
          method: "GET",
          url,
          redirect: "follow",
          timeoutMs,
        })
        await saveMfaFingerprint()

        if (resp.url.includes("/authserver/login")) {
          const staleTgc = await collectCookies(casJar, (e) => e.name === "CASTGC")
          if (staleTgc.length > 0) {
            for (const c of staleTgc) {
              await casJar.removeCookie(c.domain, c.path, c.name)
            }
            resp = await _fetch({
              method: "GET",
              url,
              redirect: "follow",
              timeoutMs,
            })
          }
          if (resp.url.includes("/authserver/login")) {
            const body = await resp.text()
            if (resp.status !== 200) {
              throw new CASProtocolError(`login page returned status ${resp.status}`)
            }
            const result = { html: body, finalUrl: resp.url }
            loginPageCache = { ...result, cerBase: casUrls.cerBase, ts: Date.now() }
            return result
          }
        }

        const result = { html: await resp.text(), finalUrl: resp.url }
        loginPageCache = { ...result, cerBase: casUrls.cerBase, ts: Date.now() }
        return result
      } finally {
        loginPageInflight = null
      }
    })()

    return loginPageInflight
  }

  async function prepareLogin(): Promise<void> {
    await ensureMfaFingerprint()
    await getLoginPage()
    await syncJarCookiesToWebView()
  }

  async function classifyStep1Response(resp: HttpResponse, username: string): Promise<Step1Result> {
    const casUrls = ctx.urls.cas
    if (REDIRECT_STATUSES.has(resp.status)) {
      const location = headerSingle(resp.headers, "location") ?? ""
      const absoluteLocation = new URL(location, casUrls.authLogin).toString()

      if (location.includes("reAuthCheck") || location.includes("isMultifactor")) {
        const reauthResp = await _fetch({
          method: "GET",
          url: absoluteLocation,
          headers: {
            "User-Agent": desktopUa,
          },
          redirect: "manual",
          timeoutMs,
        })
        const reauthHtml = await reauthResp.text().catch(() => undefined)
        const mfaMethods = await resolveReauthMethods(reauthHtml)
        return {
          authenticated: false,
          needsMfa: true,
          username,
          ...(mfaMethods.length > 0 ? { mfaMethods } : {}),
        }
      }

      if (location.includes(casUrls.defaultLoginService) || location.includes("ticket=")) {
        await _fetch({
          method: "GET",
          url: absoluteLocation,
          redirect: "manual",
          timeoutMs,
        })
        return { authenticated: true, needsMfa: false, username }
      }

      let follow: HttpResponse
      try {
        follow = await _fetch({
          method: "GET",
          url: absoluteLocation,
          redirect: "follow",
          timeoutMs,
        })
      } catch (e) {
        throw new CASProtocolError(`failed to follow redirect: ${errorMessage(e)}`)
      }

      if (follow.url.includes(casUrls.defaultLoginService) || follow.url.includes("ticket=")) {
        return { authenticated: true, needsMfa: false, username }
      }

      const followText = await follow.text()

      if (isReauthPage(followText) || isReauthLocation(follow.url, casUrls.authLogin)) {
        const mfaMethods = await resolveReauthMethods(followText)
        return {
          authenticated: false,
          needsMfa: true,
          username,
          ...(mfaMethods.length > 0 ? { mfaMethods } : {}),
        }
      }

      if (follow.url.includes("/authserver/login")) {
        if (isIpFrozen(followText)) {
          throw new IPBlockedError("IP 被认证网关冻结,请稍后再试或联系管理员")
        }
        const error = extractErrorMessage(followText)
        if (error) {
          if (error.includes("验证码") || error.toLowerCase().includes("captcha")) {
            throw new NeedCaptchaError(error)
          }
          throw new LoginFailedError(error)
        }
        throw new LoginFailedError("登录失败(服务器未返回具体错误信息)")
      }

      throw new CASProtocolError(`unrecognized redirect chain after first-factor: ${follow.url}`)
    }

    if (resp.status === 200) {
      const text = await resp.text()
      if (isIpFrozen(text)) {
        throw new IPBlockedError("IP 被认证网关冻结,请稍后再试或联系管理员")
      }
      if (isReauthPage(text) || isReauthLocation(resp.url, casUrls.authLogin)) {
        const mfaMethods = await resolveReauthMethods(text)
        return {
          authenticated: false,
          needsMfa: true,
          username,
          ...(mfaMethods.length > 0 ? { mfaMethods } : {}),
        }
      }
      const error = extractErrorMessage(text)
      if (error) {
        if (error.includes("验证码") || error.toLowerCase().includes("captcha")) {
          throw new NeedCaptchaError(error)
        }
        throw new LoginFailedError(error)
      }
      throw new LoginFailedError("first-factor authentication failed (no error message extracted)")
    }

    const body = await resp.text()
    if (isIpFrozen(body)) {
      throw new IPBlockedError("IP 被认证网关冻结,请稍后再试或联系管理员")
    }
    const error = extractErrorMessage(body)
    if (error) {
      if (error.includes("验证码") || error.toLowerCase().includes("captcha")) {
        throw new NeedCaptchaError(error)
      }
      throw new LoginFailedError(error)
    }
    throw new CASProtocolError(
      `unexpected status code from CAS: ${resp.status}` +
        (body ? ` — body snippet: ${body.slice(0, 300)}` : "")
    )
  }

  async function loginStep1(
    username: string,
    password: string,
    options: { readonly captcha?: string } = {}
  ): Promise<Step1Result> {
    const casUrls = ctx.urls.cas
    const { html, finalUrl } = await getLoginPage()

    if (!finalUrl.includes("/authserver/login")) {
      if (isReauthLocation(finalUrl, casUrls.authLogin) || isReauthPage(html)) {
        const mfaMethods = await resolveReauthMethods(html)
        return {
          authenticated: false,
          needsMfa: true,
          username,
          ...(mfaMethods.length > 0 ? { mfaMethods } : {}),
        }
      }
      const verified = await inspectAuthStatus()
      if (verified.authenticated) {
        loginPageCache = null
        await saveCASTGC()
        return { authenticated: true, needsMfa: false, username }
      }
      if (verified.needsMfa) {
        const mfaMethods = await resolveReauthMethods(verified.reauthHtml)
        return {
          authenticated: false,
          needsMfa: true,
          username,
          ...(mfaMethods.length > 0 ? { mfaMethods } : {}),
        }
      }
      throw new LoginFailedError("CAS session is not authenticated")
    }

    const fields = extractHiddenFields(html, { cllt: "userNameLogin" })
    const execution = fields["execution"]
    const salt = fields["pwdEncryptSalt"]
    if (!execution) {
      throw new CASProtocolError("login page missing 'execution' field")
    }
    if (!salt) {
      throw new CASProtocolError("login page missing 'pwdEncryptSalt' field")
    }

    const encrypted = await encryptPassword(password, salt, aesChars)

    const body = new URLSearchParams({
      username,
      password: encrypted,
      captcha: options.captcha ?? "",
      _eventId: "submit",
      cllt: "userNameLogin",
      dllt: "generalLogin",
      lt: "",
      execution,
      rememberMe: "true",
    })

    const encodedService = encodeURIComponent(casUrls.defaultLoginService)
    const loginUrl = `${casUrls.authLogin}?service=${encodedService}&_=${Date.now()}`
    const resp = await _fetch({
      method: "POST",
      url: loginUrl,
      body,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: casUrls.cerBase,
        Referer: `${casUrls.authLogin}?service=${encodedService}`,
      },
      redirect: "manual",
      timeoutMs,
    })
    const result = await classifyStep1Response(resp, username)
    if (result.authenticated) {
      const verified = await inspectAuthStatus()
      if (!verified.authenticated) {
        if (verified.needsMfa) {
          const mfaMethods = await resolveReauthMethods(verified.reauthHtml)
          return {
            authenticated: false,
            needsMfa: true,
            username,
            ...(mfaMethods.length > 0 ? { mfaMethods } : {}),
          }
        }
        throw new LoginFailedError("CAS session verification failed after login")
      }
      loginPageCache = null
      await saveCASTGC()
    }
    return result
  }

  async function switchReauthType(
    typeCode: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const casUrls = ctx.urls.cas
    const encodedService = encodeURIComponent(casUrls.defaultLoginService)
    const resp = await _fetch({
      method: "POST",
      url: casUrls.reauthType,
      body: new URLSearchParams({
        isMultifactor: "true",
        reAuthType: typeCode,
        service: casUrls.defaultLoginService,
      }),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${casUrls.cerBase}/authserver/reAuthCheck/reAuthLoginView.do?isMultifactor=true&service=${encodedService}`,
        "X-Requested-With": "XMLHttpRequest",
      },
      redirect: "manual",
      timeoutMs: Math.min(timeoutMs, 15_000),
      signal,
    })

    const rawText = await resp.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      throw new CASProtocolError(`changeReAuthType returned non-JSON: ${rawText.slice(0, 200)}`)
    }
    if (!isPlainRecord(parsed)) {
      throw new CASProtocolError("changeReAuthType returned invalid JSON object")
    }
    if (String(parsed["code"]) !== "1") {
      const message = parsed["message"] ?? parsed["msg"]
      throw new CASProtocolError(
        typeof message === "string" && message
          ? message
          : "current account or application does not support the selected MFA method"
      )
    }
    return parsed
  }

  async function verifyWechatQrAvailable(signal?: AbortSignal): Promise<boolean> {
    const casUrls = ctx.urls.cas
    const encodedService = encodeURIComponent(casUrls.defaultLoginService)
    const referer = `${casUrls.cerBase}/authserver/reAuthCheck/reAuthLoginView.do?isMultifactor=true&service=${encodedService}`
    try {
      await switchReauthType("8", signal)
      const resp = await _fetch({
        method: "GET",
        url: wechatCombinedLoginUrl(),
        headers: {
          "User-Agent": desktopUa,
          Referer: referer,
        },
        redirect: "manual",
        timeoutMs,
        signal,
      })
      const location = REDIRECT_STATUSES.has(resp.status)
        ? (headerSingle(resp.headers, "location") ?? "")
        : ""
      return location.includes("open.weixin.qq.com")
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") throw e
      return false
    }
  }

  /**
   * Resolves usable MFA methods from the re-auth page HTML first (avoiding
   * blind probing round-trips), falling back to `changeReAuthType.do` only when
   * the page lacks recognizable tab/parameter metadata. For WeChat QR (`"8"`),
   * verifies that `combinedLogin.do` redirects to `open.weixin.qq.com`.
   */
  async function resolveReauthMethods(
    reauthHtml?: string,
    signal?: AbortSignal
  ): Promise<readonly MfaMethodDescriptor[]> {
    return withMfaLock(async (lockSignal, generation) => {
      if (!reauthHtml && cachedMfaMethods !== null) {
        return cachedMfaMethods
      }

      const locale = currentLocale()
      let resolved: MfaMethodDescriptor[] = []
      let parsedFromPage = false

      if (reauthHtml) {
        const parsed = parseReauthPageMethods(reauthHtml, locale)
        parsedFromPage = parsed.parsedFromPage
        resolved = parsed.methods
      }

      if (parsedFromPage) {
        const hasQr = resolved.some((item) => item.id === "8")
        if (hasQr) {
          const qrUsable = await verifyWechatQrAvailable(lockSignal)
          if (!qrUsable) {
            const qrWasDefault = resolved.find((item) => item.id === "8")?.defaultSelected
            resolved = resolved.filter((item) => item.id !== "8")
            if (qrWasDefault && resolved.length > 0 && !resolved.some((m) => m.defaultSelected)) {
              resolved[0] = { ...resolved[0]!, defaultSelected: true }
            }
          }
        }
        if (casGeneration === generation) {
          cachedMfaMethods = resolved
        }
        return resolved
      }

      for (const typeCode of FALLBACK_PROBE_ORDER) {
        try {
          const parsed = await switchReauthType(typeCode, lockSignal)
          const data = isPlainRecord(parsed["data"]) ? parsed["data"] : {}
          const rawName = data["reAuthTypeName"]
          const label = typeof rawName === "string" && rawName.trim() ? rawName.trim() : undefined

          if (typeCode === "8") {
            const resp = await _fetch({
              method: "GET",
              url: wechatCombinedLoginUrl(),
              headers: {
                "User-Agent": desktopUa,
                Referer: `${ctx.urls.cas.cerBase}/authserver/reAuthCheck/reAuthLoginView.do?isMultifactor=true&service=${encodeURIComponent(ctx.urls.cas.defaultLoginService)}`,
              },
              redirect: "manual",
              timeoutMs,
              signal: lockSignal,
            })
            const location = REDIRECT_STATUSES.has(resp.status)
              ? (headerSingle(resp.headers, "location") ?? "")
              : ""
            if (!location.includes("open.weixin.qq.com")) continue
          }

          const descriptor = buildCasMethodDescriptor(typeCode, locale, { label })
          if (descriptor) resolved.push(descriptor)
        } catch (e) {
          if (e instanceof Error && e.name === "AbortError") throw e
        }
      }

      if (casGeneration === generation && resolved.length > 0) {
        cachedMfaMethods = resolved
      }
      return resolved
    }, signal)
  }

  function discoverMFAMethods(signal?: AbortSignal): Promise<readonly MfaMethodDescriptor[]> {
    return resolveReauthMethods(undefined, signal)
  }

  function requestMFACode(username: string, method: MFAMethod = "5"): Promise<MFAChallenge> {
    return withMfaLock((signal) => requestMFAImpl(username, method, signal))
  }

  async function requestMFAImpl(
    username: string,
    method: MFAMethod,
    signal: AbortSignal
  ): Promise<MFAChallenge> {
    const casUrls = ctx.urls.cas
    const spec = CAS_REAUTH_PROTOCOLS[method]
    if (!spec || spec.kind !== "code") {
      throw new CASProtocolError(`unsupported MFA method: ${method}`)
    }

    const encodedService = encodeURIComponent(casUrls.defaultLoginService)
    const referer = `${casUrls.cerBase}/authserver/reAuthCheck/reAuthLoginView.do?isMultifactor=true&service=${encodedService}`

    await switchReauthType(method, signal)

    if (spec.requiresSend === false) {
      return {
        method,
        methodCode: method,
        mobileHint: "",
        username,
        raw: {},
      }
    }

    if (!spec.authCodeType) {
      throw new CASProtocolError(`missing authCodeType for MFA method: ${method}`)
    }

    const resp = await _fetch({
      method: "POST",
      url: casUrls.reauthSendCode,
      body: new URLSearchParams({
        userName: username,
        authCodeTypeName: spec.authCodeType,
      }),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: referer,
        "X-Requested-With": "XMLHttpRequest",
      },
      redirect: "manual",
      timeoutMs: Math.min(timeoutMs, 15_000),
      signal,
    })

    const rawText = await resp.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      throw new CASProtocolError(`reauth send-code returned non-JSON: ${rawText.slice(0, 200)}`)
    }
    if (!isPlainRecord(parsed)) {
      throw new CASProtocolError("reauth send-code returned invalid JSON object")
    }

    const res = typeof parsed["res"] === "string" ? parsed["res"] : ""
    const msg = typeof parsed["returnMessage"] === "string" ? parsed["returnMessage"] : ""

    if (
      res === "success" ||
      res === "cpdaily_success" ||
      res === "wechat_success" ||
      res === "other_success"
    ) {
      return {
        method,
        methodCode: method,
        mobileHint: typeof parsed["mobile"] === "string" ? parsed["mobile"] : "",
        username,
        raw: parsed,
      }
    }
    if (res === "code_time_fail") {
      throw new MFAFailedError(`send too frequent: ${msg}`)
    }
    throw new CASProtocolError(
      `unexpected reauth send-code response: res=${JSON.stringify(res)} msg=${JSON.stringify(msg)}`
    )
  }

  function submitMFACode(challenge: MFAChallenge, code: string): Promise<CASCredential> {
    return withMfaLock((signal) => submitMFACodeImpl(challenge, code, signal))
  }

  async function submitMFACodeImpl(
    challenge: MFAChallenge,
    code: string,
    signal: AbortSignal
  ): Promise<CASCredential> {
    const spec = CAS_REAUTH_PROTOCOLS[challenge.method]
    if (!spec || spec.kind !== "code") {
      throw new CASProtocolError(`unsupported MFA method: ${challenge.method}`)
    }
    const isOtp = spec.requiresSend === false
    if (isOtp) {
      await switchReauthType(challenge.methodCode || challenge.method, signal)
    }

    const casUrls = ctx.urls.cas
    const encodedService = encodeURIComponent(casUrls.defaultLoginService)
    const referer = `${casUrls.cerBase}/authserver/reAuthCheck/reAuthLoginView.do?isMultifactor=true&service=${encodedService}`
    const resp = await _fetch({
      method: "POST",
      url: casUrls.reauthSubmit,
      body: new URLSearchParams({
        service: casUrls.defaultLoginService,
        reAuthType: challenge.methodCode,
        isMultifactor: "true",
        skipTmpReAuth: "true",
        dynamicCode: isOtp ? "" : code,
        password: "",
        uuid: "",
        answer1: "",
        answer2: "",
        otpCode: isOtp ? code : "",
      }),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: referer,
        "X-Requested-With": "XMLHttpRequest",
      },
      redirect: "manual",
      timeoutMs,
      signal,
    })

    if (REDIRECT_STATUSES.has(resp.status)) {
      const location = headerSingle(resp.headers, "location") ?? ""
      try {
        await _fetch({
          method: "GET",
          url: new URL(location, casUrls.reauthSubmit).toString(),
          redirect: "follow",
          timeoutMs,
        })
      } catch {
        // Ignore service follow error; verify authenticated CAS state below.
      }
    }

    if (resp.status === 200) {
      const text = await resp.text()
      try {
        const parsed: unknown = JSON.parse(text)
        if (isPlainRecord(parsed)) {
          const codeField = parsed["code"] ?? parsed["res"]
          if (codeField === "reAuth_failed" || codeField === "reAuth_unauthorized") {
            throw new MFAFailedError(`server rejected MFA code: ${JSON.stringify(parsed)}`)
          }
        }
      } catch (e) {
        if (e instanceof MFAFailedError) throw e
      }

      const hasFailureMarker =
        text.includes("reauth_error_submit") ||
        text.includes("reAuth_failed") ||
        text.includes("reAuth_unauthorized")
      const hasSuccessMarker = text.includes("reAuth_success") || text.includes("loginSuccess")
      if (hasFailureMarker && !hasSuccessMarker) {
        throw new MFAFailedError("MFA page reported failure")
      }
    }

    if (await isAuthenticated()) {
      loginPageCache = null
      await saveCASTGC()
      return credential()
    }

    throw new MFAFailedError("MFA submission did not produce a valid session")
  }

  function wechatCombinedLoginUrl(): string {
    const casUrls = ctx.urls.cas
    const success = encodeURIComponent(casUrls.defaultLoginService)
    return `${casUrls.combinedLogin}?type=weixin&reAuth=2&success=${success}&skipTmpReAuth=false`
  }

  function initiateQrMFA(method: MFAMethod = "8"): Promise<QrMfaContext> {
    return withMfaLock((signal) => initiateQrMFAImpl(method, signal))
  }

  async function initiateQrMFAImpl(method: MFAMethod, signal: AbortSignal): Promise<QrMfaContext> {
    const spec = CAS_REAUTH_PROTOCOLS[method]
    if (!spec || spec.kind !== "qr") {
      throw new CASProtocolError(`unsupported QR MFA method: ${method}`)
    }
    const casUrls = ctx.urls.cas
    await switchReauthType(method, signal)

    const referer = `${casUrls.cerBase}/authserver/reAuthCheck/reAuthLoginView.do?isMultifactor=true`

    const resp = await _fetch({
      method: "GET",
      url: wechatCombinedLoginUrl(),
      headers: {
        "User-Agent": desktopUa,
        Referer: referer,
      },
      redirect: "manual",
      timeoutMs,
      signal,
    })

    let wxOAuthUrl: string

    if (REDIRECT_STATUSES.has(resp.status)) {
      const location = headerSingle(resp.headers, "location")
      if (!location) {
        throw new CASProtocolError("combinedLogin.do returned redirect without Location header")
      }
      wxOAuthUrl = location
    } else if (resp.status === 200) {
      if (resp.url.includes("open.weixin.qq.com")) {
        wxOAuthUrl = resp.url
      } else {
        const body = await resp.text()
        const metaMatch = body.match(/content="0;\s*url=([^"]+)"/i)
        if (metaMatch) {
          wxOAuthUrl = metaMatch[1]!
        } else {
          throw new CASProtocolError(
            `combinedLogin.do returned status 200 without WeChat redirect. ` +
              `Body snippet: ${body.slice(0, 300)}`
          )
        }
      }
    } else {
      throw new CASProtocolError(`unexpected status ${resp.status} from combinedLogin.do`)
    }

    const wxUrl = new URL(wxOAuthUrl)
    const state = wxUrl.searchParams.get("state")
    if (!state) {
      throw new CASProtocolError("WeChat OAuth URL missing state parameter")
    }

    const wxResp = await ctx.http.send({
      method: "GET",
      url: wxOAuthUrl,
      headers: {
        "User-Agent": desktopUa,
        Accept: "text/html",
      },
      redirect: "follow",
      timeoutMs: 8_000,
    })

    const html = await wxResp.text()
    const qrMatch = html.match(/\/connect\/qrcode\/([a-zA-Z0-9]+)/)
    if (!qrMatch) {
      throw new CASProtocolError("could not extract WeChat QR UUID from OAuth page")
    }

    const uuid = qrMatch[1]!
    return {
      uuid,
      state,
      qrImageUrl: `https://open.weixin.qq.com/connect/qrcode/${uuid}`,
      oauthUrl: wxOAuthUrl,
    }
  }

  async function pollWechatQrViaHttp(
    uuid: string,
    lastErrcode: number | undefined,
    signal?: AbortSignal
  ): Promise<WechatQrPollRaw> {
    const lastParam = lastErrcode !== undefined ? `&last=${lastErrcode}` : ""
    const pollUrl = `${WECHAT_POLL_BASE}?uuid=${encodeURIComponent(uuid)}${lastParam}`

    const resp = await ctx.http.send({
      method: "GET",
      url: pollUrl,
      headers: {
        Referer: "https://open.weixin.qq.com/",
        "User-Agent": desktopUa,
      },
      redirect: "follow",
      timeoutMs: Math.min(timeoutMs, 30_000),
      signal,
    })

    const text = await resp.text()
    const errcodeMatch = text.match(/window\.wx_errcode=(\d+)/)
    const codeMatch = text.match(/window\.wx_code='([^']*)'/)

    return {
      errcode: errcodeMatch ? parseInt(errcodeMatch[1]!, 10) : null,
      code: codeMatch?.[1] || "",
    }
  }

  async function pollQrMFA(
    uuid: string,
    lastErrcode?: number,
    signal?: AbortSignal
  ): Promise<QrMfaPollResult> {
    const { errcode, code } = ctx.native.isNative
      ? await pollWechatQrViaHttp(uuid, lastErrcode, signal)
      : await pollWechatQrViaScriptTag(uuid, lastErrcode, signal)

    if (errcode === 405 && code) {
      return { status: "confirmed", code, errcode }
    }
    if (errcode === 404) {
      return { status: "scanned", errcode }
    }
    if (errcode === 408 || errcode === 403) {
      return { status: "waiting", errcode }
    }
    return { status: "expired", errcode: errcode ?? undefined }
  }

  function completeQrMFA(
    code: string,
    state: string,
    method: MFAMethod = "8"
  ): Promise<CASCredential> {
    return withMfaLock((signal) => completeQrMFAImpl(code, state, method, signal))
  }

  async function completeQrMFAImpl(
    code: string,
    state: string,
    method: MFAMethod,
    signal: AbortSignal
  ): Promise<CASCredential> {
    const spec = CAS_REAUTH_PROTOCOLS[method]
    if (!spec || spec.kind !== "qr") {
      throw new CASProtocolError(`unsupported QR MFA method: ${method}`)
    }
    const casUrls = ctx.urls.cas
    const callbackUrl = `${casUrls.callback}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`

    let resp = await _fetch({
      method: "GET",
      url: callbackUrl,
      headers: { Referer: "https://open.weixin.qq.com/" },
      redirect: "manual",
      timeoutMs,
      signal,
    })

    if (resp.status === 200) {
      resp = await _fetch({
        method: "GET",
        url: casUrls.authLogin,
        headers: { Referer: callbackUrl },
        redirect: "manual",
        timeoutMs,
        signal,
      })
    }

    for (let i = 0; i < 10; i++) {
      if (!REDIRECT_STATUSES.has(resp.status)) break

      const location = headerSingle(resp.headers, "location")
      if (!location) break

      const nextUrl = new URL(location, resp.url).toString()

      if (nextUrl.includes("ticket=") && !nextUrl.includes("/authserver/login")) {
        resp = await _fetch({
          method: "GET",
          url: nextUrl,
          redirect: "follow",
          timeoutMs,
          signal,
        })
        break
      }

      resp = await _fetch({
        method: "GET",
        url: nextUrl,
        redirect: "manual",
        timeoutMs,
        signal,
      })
    }

    if (await isAuthenticated()) {
      loginPageCache = null
      await saveCASTGC()
      return credential()
    }

    throw new CASProtocolError("QR MFA completed but session not established")
  }

  async function authorize(serviceUrl: string, targetJar?: CookieJar): Promise<CookieJar> {
    const casUrls = ctx.urls.cas
    const casCookieDomain = ctx.urls.casCookieDomain
    const source = casJar
    const target = targetJar ?? ctx.session.createCookieJar()
    await credentialApplied
    await (await CASCredential.fromJar(source, casCookieDomain)).apply(target)

    const encoded = encodeURIComponent(serviceUrl)
    const url = `${casUrls.authLogin}?service=${encoded}`

    let resp: HttpResponse
    try {
      resp = await ctx.session.fetchWithJar(target, {
        method: "GET",
        url,
        redirect: "follow",
        timeoutMs,
      })
    } catch (e) {
      throw new CASProtocolError(`authorize redirect chain failed: ${errorMessage(e)}`)
    }

    if (source !== casJar) {
      throw new CASSessionChangedError("CAS session changed during authorization")
    }
    if (resp.status >= 400 && resp.status !== 401 && resp.status !== 403) {
      throw new CASProtocolError(`CAS authorization returned HTTP ${resp.status}`)
    }
    if (!resp.url || ((resp.status < 200 || resp.status >= 300) && resp.status !== 304)) {
      throw new NotAuthenticatedError("CAS authorization did not complete")
    }
    const finalUrl = new URL(resp.url)
    const onCAS = finalUrl.origin === new URL(casUrls.authLogin).origin
    if (
      isUnauthenticatedLocation(resp.url, casUrls.authLogin) ||
      (onCAS && new URL(serviceUrl).origin !== finalUrl.origin) ||
      (onCAS && isReauthPage(await resp.text()))
    ) {
      throw new NotAuthenticatedError("CAS requires login or secondary authentication")
    }

    const updated = await CASCredential.fromJar(target, casCookieDomain)
    if (source !== casJar) {
      throw new CASSessionChangedError("CAS session changed during authorization")
    }
    await updated.apply(source)
    if (source !== casJar) {
      throw new CASSessionChangedError("CAS session changed during authorization")
    }
    await saveCASTGC()

    return target
  }

  async function acquireServiceTicket(serviceUrl: string): Promise<CasServiceTicket> {
    let parsedService: URL
    try {
      parsedService = new URL(serviceUrl)
    } catch {
      throw new CASProtocolError(`invalid CAS service URL: ${serviceUrl}`)
    }
    if (parsedService.protocol !== "http:" && parsedService.protocol !== "https:") {
      throw new CASProtocolError(`unsupported CAS service URL protocol: ${parsedService.protocol}`)
    }

    const casUrls = ctx.urls.cas
    const casCookieDomain = ctx.urls.casCookieDomain
    const casOrigin = new URL(casUrls.authLogin).origin
    const source = casJar
    const ticketJar = ctx.session.createCookieJar()
    await credentialApplied
    await (await CASCredential.fromJar(source, casCookieDomain)).apply(ticketJar)

    let currentUrl = `${casUrls.authLogin}?service=${encodeURIComponent(serviceUrl)}`
    const maxSameOriginRedirects = 3

    for (let hop = 0; hop <= maxSameOriginRedirects; hop += 1) {
      let resp: HttpResponse
      try {
        resp = await ctx.session.fetchWithJar(ticketJar, {
          method: "GET",
          url: currentUrl,
          redirect: "manual",
          timeoutMs,
        })
      } catch (e) {
        throw new CASProtocolError(`CAS ticket request failed: ${errorMessage(e)}`)
      }

      if (source !== casJar) {
        throw new CASSessionChangedError("CAS session changed during ticket acquisition")
      }

      if (REDIRECT_STATUSES.has(resp.status)) {
        const rawLocation = headerSingle(resp.headers, "location")
        if (!rawLocation) {
          throw new CASProtocolError("CAS ticket redirect missing Location header")
        }
        const resolved = new URL(rawLocation, currentUrl)
        const resolvedStr = resolved.toString()

        if (
          isUnauthenticatedLocation(resolvedStr, casUrls.authLogin) ||
          isReauthLocation(resolvedStr, casUrls.authLogin)
        ) {
          throw new NotAuthenticatedError("CAS requires login or secondary authentication")
        }

        const ticket = resolved.searchParams.get("ticket")
        if (ticket) {
          const updated = await CASCredential.fromJar(ticketJar, casCookieDomain)
          if (source !== casJar) {
            throw new CASSessionChangedError("CAS session changed during ticket acquisition")
          }
          await updated.apply(source)
          if (source !== casJar) {
            throw new CASSessionChangedError("CAS session changed during ticket acquisition")
          }
          await saveCASTGC()
          return { ticket, redirectUrl: resolvedStr }
        }

        if (resolved.origin === casOrigin && hop < maxSameOriginRedirects) {
          currentUrl = resolvedStr
          continue
        }

        throw new CASProtocolError("CAS redirect did not include a service ticket")
      }

      if (resp.status === 401 || resp.status === 403) {
        throw new NotAuthenticatedError("CAS requires login or secondary authentication")
      }
      if (resp.status >= 400) {
        throw new CASProtocolError(`CAS ticket request returned HTTP ${resp.status}`)
      }
      if (resp.status >= 200 && resp.status < 300) {
        const html = await resp.text()
        if (isIpFrozen(html)) {
          throw new IPBlockedError("IP 被认证网关冻结,请稍后再试或联系管理员")
        }
        if (
          isReauthPage(html) ||
          isUnauthenticatedLocation(resp.url || currentUrl, casUrls.authLogin)
        ) {
          throw new NotAuthenticatedError("CAS requires login or secondary authentication")
        }
      }
      throw new CASProtocolError("CAS did not issue a service ticket")
    }

    throw new CASProtocolError("CAS ticket acquisition exceeded redirect limit")
  }

  return {
    getJar,
    setJar,
    setTimeoutMs,
    resetCAS,
    restoreCredential,
    getCredentialApplied,
    saveCASTGC,
    logoutCAS,
    prepareLogin,
    isAuthenticated,
    credential,
    checkCaptchaNeeded,
    loginStep1,
    requestMFACode,
    submitMFACode,
    discoverMFAMethods,
    initiateQrMFA,
    pollQrMFA,
    completeQrMFA,
    authorize,
    acquireServiceTicket,
  }
}
