import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const capacitorMocks = vi.hoisted(() => ({
  isNative: false,
  request: vi.fn(),
}))

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => capacitorMocks.isNative,
  },
  CapacitorHttp: {
    request: capacitorMocks.request,
  },
  registerPlugin: () => ({}),
}))

import { PluginHost, PluginRuntime } from "@orahako/kernel"
import { StatelessHttpService } from "../src"
import {
  definePlugin,
  followRedirects,
  PLUGIN_API_VERSION,
  ProxyTransportError,
  type HttpMethod,
  type HttpRequest,
  type HttpResponse,
  type PluginHttpService,
} from "@orahako/sdk"
import {
  collectCookies,
  cookieEntryFromJSON,
  executeStatelessTransport,
  fetchWithCookieJar,
  HttpActivityRecorder,
  httpRuntimePlugin,
  installCookies,
  SimpleCookieJar,
} from "../src/index"

function encodeProxySetCookie(cookies: readonly string[]): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cookies))
  let bin = ""
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!)
  }
  return btoa(bin)
}

describe("SimpleCookieJar", () => {
  it("matches domain, path, secure, and expiry rules with longest-path deduplication", async () => {
    const jar = new SimpleCookieJar()
    await jar.setCookie("GS_SESSIONID=root-val; Path=/", "https://jwxt.ysu.edu.cn/")
    await jar.setCookie(
      "GS_SESSIONID=jwapp-val; Path=/jwapp/; Secure; HttpOnly",
      "https://jwxt.ysu.edu.cn/jwapp/sys/emaphome/portal/index.do"
    )
    await jar.setCookie(
      "SSO=shared; Domain=ysu.edu.cn; Path=/",
      "https://cer.ysu.edu.cn/authserver/login"
    )

    // Longest path (/jwapp/) wins over (/)
    const jwappHeader = await jar.getCookieString(
      "https://jwxt.ysu.edu.cn/jwapp/sys/emaphome/portal/index.do"
    )
    expect(jwappHeader).toBe("GS_SESSIONID=jwapp-val; SSO=shared")

    // Secure cookie is withheld on plain http://
    const insecureHeader = await jar.getCookieString(
      "http://jwxt.ysu.edu.cn/jwapp/sys/emaphome/portal/index.do"
    )
    expect(insecureHeader).toBe("GS_SESSIONID=root-val; SSO=shared")

    // Prefix boundary check: /jwapp does NOT match /jwapple when cookiePath is /jwapp
    await jar.setCookie("BOUND=1; Path=/jwapp", "https://jwxt.ysu.edu.cn/jwapp")
    expect(await jar.getCookieString("https://jwxt.ysu.edu.cn/jwapp/test")).toContain("BOUND=1")
    expect(await jar.getCookieString("https://jwxt.ysu.edu.cn/jwapple")).not.toContain("BOUND=1")
  })

  it("deletes cookies on Max-Age=0 without leaving empty zombie shadows and round-trips JSON", async () => {
    const jar = new SimpleCookieJar()
    await jar.setCookie(
      "CASTGC=real-tgc; Path=/authserver; HttpOnly",
      "https://cer.ysu.edu.cn/authserver/login"
    )
    await jar.setCookie(
      "CASTGC=; Max-Age=0; Path=/authserver/; HttpOnly",
      "https://cer.ysu.edu.cn/authserver/reAuthCheck/reAuthLoginView.do"
    )
    expect(
      await jar.getCookieString("https://cer.ysu.edu.cn/authserver/dynamicCode/getDynamicCode.do")
    ).toBe("CASTGC=real-tgc")

    // Exact path Max-Age=0 deletes the cookie
    await jar.setCookie(
      "CASTGC=; Max-Age=0; Path=/authserver",
      "https://cer.ysu.edu.cn/authserver/login"
    )
    expect(await jar.getCookieString("https://cer.ysu.edu.cn/authserver/login")).toBe("")

    // Serialization + collectCookies + installCookies round-trip
    await jar.setCookie(
      "SID=xyz; Domain=.ysu.edu.cn; Path=/; Max-Age=3600; Secure",
      "https://cer.ysu.edu.cn/"
    )
    const restored = SimpleCookieJar.fromJSON(jar.toJSON())
    expect(await restored.getCookieString("https://jwxt.ysu.edu.cn/")).toBe("SID=xyz")

    const collected = await collectCookies(restored, (entry) => entry.name === "SID")
    expect(collected).toHaveLength(1)
    const targetJar = new SimpleCookieJar()
    await installCookies(targetJar, collected)
    expect(await targetJar.getCookieString("https://cer.ysu.edu.cn/")).toBe("SID=xyz")

    expect(() => cookieEntryFromJSON({ value: "missing-name" })).toThrow(TypeError)
  })

  it("rejects Domain attributes that do not host-match the response host", async () => {
    const jar = new SimpleCookieJar()

    // A response from evil.example cannot plant a cookie for the school domain.
    await jar.setCookie("EVIL=1; Domain=.ysu.edu.cn; Path=/", "https://evil.example/")
    expect(await jar.getCookieString("https://jwxt.ysu.edu.cn/")).toBe("")

    // A sibling host cannot claim the parent of another sibling.
    await jar.setCookie("CROSS=1; Domain=cer.ysu.edu.cn; Path=/", "https://jwxt.ysu.edu.cn/")
    expect(await jar.getCookieString("https://jwxt.ysu.edu.cn/")).toBe("")
    expect(await jar.getCookieString("https://cer.ysu.edu.cn/")).toBe("")

    // Legitimate school SSO domain remains accepted and shared with siblings.
    await jar.setCookie(
      "SSO=ok; Domain=.ysu.edu.cn; Path=/",
      "https://cer.ysu.edu.cn/authserver/login"
    )
    expect(await jar.getCookieString("https://jwxt.ysu.edu.cn/")).toBe("SSO=ok")

    // Host-only cookies never leak to subdomains.
    await jar.setCookie("HOSTONLY=1; Path=/", "https://jwxt.ysu.edu.cn/")
    const hostHeader = await jar.getCookieString("https://jwxt.ysu.edu.cn/")
    expect(hostHeader).toContain("HOSTONLY=1")
    expect(hostHeader).toContain("SSO=ok")
    expect(await jar.getCookieString("https://sub.jwxt.ysu.edu.cn/")).toBe("SSO=ok")
  })
})

describe("httpRuntimePlugin waterfall pipeline, proxy & native transports, and fetchWithCookieJar", () => {
  beforeEach(() => {
    capacitorMocks.isNative = false
    capacitorMocks.request.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("chains http/request and http/response waterfalls in registration order and cleans up stopped interceptors", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const token = headers.get("x-activation")
      if (token !== "valid-token") {
        return new Response(JSON.stringify({ code: "ACTIVATION_REQUIRED" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response("upstream-ok", {
        status: 200,
        headers: { "x-proxy-status": "200", "x-upstream": headers.get("x-trace") ?? "" },
      })
    })
    vi.stubGlobal("fetch", fetchMock)

    const runtime = new PluginRuntime()
    const order: string[] = []
    let activationToken: string | null = "stale-token"
    let consumerHttp!: PluginHttpService

    const uaInterceptor = definePlugin({
      manifest: {
        id: "plugin.ua",
        name: "Custom UA",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
      },
      apply(ctx) {
        ctx.on("http/request", (req) => {
          order.push("req:ua")
          return {
            ...req,
            headers: {
              ...req.headers,
              "User-Agent": "OrahakoCustom/3.0",
              "x-trace": "step1",
            },
          }
        })
      },
    })

    const activationInterceptor = definePlugin({
      manifest: {
        id: "plugin.activation",
        name: "Web Activation",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
      },
      apply(ctx) {
        ctx.on("http/request", async (req) => {
          order.push("req:activation")
          return {
            ...req,
            headers: {
              ...req.headers,
              "x-trace": `${req.headers?.["x-trace"] ?? ""}+step2`,
              ...(activationToken ? { "x-activation": activationToken } : {}),
            },
          }
        })
        ctx.on("http/response", async (resp, effectiveReq) => {
          order.push(`res:activation:${resp.status}:${effectiveReq.headers?.["x-trace"]}`)
          if (resp.status === 401 || resp.status === 403) {
            const detail = await resp.text()
            if (detail.includes("ACTIVATION_REQUIRED")) {
              activationToken = null
            }
          }
          return undefined
        })
      },
    })

    const transformInterceptor = definePlugin({
      manifest: {
        id: "plugin.transform",
        name: "Response Transform",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
      },
      apply(ctx) {
        ctx.on("http/response", (resp): HttpResponse => {
          order.push("res:transform")
          return {
            ...resp,
            headers: { ...resp.headers, "x-transformed": "yes" },
          }
        })
      },
    })

    const consumer = definePlugin({
      manifest: {
        id: "plugin.consumer",
        name: "Consumer",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        consumerHttp = ctx.http
      },
    })

    try {
      runtime.register(httpRuntimePlugin, "builtin", { proxyPath: "/custom/proxy" })
      runtime.register(uaInterceptor, "builtin")
      runtime.register(activationInterceptor, "builtin")
      runtime.register(transformInterceptor, "builtin")
      runtime.register(consumer, "builtin")

      await runtime.startAndWait(httpRuntimePlugin.manifest.id)
      await runtime.startAndWait(uaInterceptor.manifest.id)
      await runtime.startAndWait(activationInterceptor.manifest.id)
      await runtime.startAndWait(transformInterceptor.manifest.id)
      await runtime.startAndWait(consumer.manifest.id)

      // 1st call: stale token -> proxy 403 -> activationInterceptor clears token,
      // transformInterceptor still runs, and send() rejects with ProxyTransportError
      // while keeping the proxy response body readable on err.response.
      let proxyErr: unknown
      try {
        await consumerHttp.send({
          method: "GET",
          url: "https://jwxt.ysu.edu.cn/jwapp/test#frag",
          redirect: "manual",
          proxyTargetInHeader: true,
        })
      } catch (err) {
        proxyErr = err
      }

      expect(proxyErr).toBeInstanceOf(ProxyTransportError)
      const typedErr = proxyErr as ProxyTransportError
      expect(typedErr.status).toBe(403)
      expect(activationToken).toBeNull()
      expect(typedErr.response.headers["x-transformed"]).toBe("yes")
      expect(await typedErr.response.text()).toContain("ACTIVATION_REQUIRED")
      expect(order).toEqual([
        "req:ua",
        "req:activation",
        "res:activation:403:step1+step2",
        "res:transform",
      ])

      const [firstUrl, firstInit] = fetchMock.mock.calls[0]!
      expect(String(firstUrl)).toBe("/custom/proxy")
      expect(firstInit?.cache).toBe("no-store")
      const firstHeaders = new Headers(firstInit?.headers)
      expect(firstHeaders.get("x-proxy-target")).toBe("https://jwxt.ysu.edu.cn/jwapp/test")
      expect(firstHeaders.get("x-proxy-manual-redirect")).toBe("1")
      expect(firstHeaders.get("x-proxy-ua")).toBe("OrahakoCustom/3.0")
      expect(firstHeaders.get("x-activation")).toBe("stale-token")

      // Stop transformInterceptor and set valid token -> verify disposed listener no longer runs
      runtime.stop(transformInterceptor.manifest.id)
      activationToken = "valid-token"
      order.length = 0

      const okResp = await consumerHttp.send({
        method: "GET",
        url: "https://jwxt.ysu.edu.cn/jwapp/ok",
        redirect: "manual",
      })
      expect(okResp.status).toBe(200)
      expect(okResp.headers["x-transformed"]).toBeUndefined()
      expect(await okResp.text()).toBe("upstream-ok")
      expect(order).toEqual(["req:ua", "req:activation", "res:activation:200:step1+step2"])
    } finally {
      runtime.dispose()
    }
  })

  it("captures intermediate 302 Set-Cookie headers across redirect hops in fetchWithCookieJar while invoking waterfalls and activity", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("", {
          status: 200,
          headers: {
            "x-proxy-status": "302",
            location: "https://jwxt.ysu.edu.cn/login?ticket=ST-1",
            "x-proxy-set-cookie": encodeProxySetCookie([
              "CASTGC=TGT-abc; Path=/authserver; Secure; HttpOnly",
            ]),
          },
        })
      )
      .mockResolvedValueOnce(
        new Response("", {
          status: 200,
          headers: {
            "x-proxy-status": "302",
            location: "/jwapp/home.do",
            "x-proxy-set-cookie": encodeProxySetCookie([
              "GS_SESSIONID=JWXT-999; Path=/jwapp/; Secure; HttpOnly",
              "_WEU=from-server; Path=/jwapp/",
            ]),
          },
        })
      )
      .mockResolvedValueOnce(
        new Response("portal-ready", {
          status: 200,
          headers: { "x-proxy-status": "200" },
        })
      )
    vi.stubGlobal("fetch", fetchMock)

    const runtime = new PluginRuntime()
    let http!: PluginHttpService
    const seenUrls: string[] = []

    const probe = definePlugin({
      manifest: {
        id: "plugin.session-probe",
        name: "Session Probe",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        http = ctx.http
        ctx.on("http/request", (req) => {
          seenUrls.push(`${req.method} ${req.url}`)
          return undefined
        })
      },
    })

    try {
      runtime.register(httpRuntimePlugin, "builtin")
      runtime.register(probe, "builtin")
      await runtime.startAndWait(httpRuntimePlugin.manifest.id)
      await runtime.startAndWait(probe.manifest.id)

      const jar = new SimpleCookieJar()
      const finalResp = await fetchWithCookieJar(http, jar, {
        method: "POST",
        url: "https://cer.ysu.edu.cn/authserver/login",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: "IGNORES_MANUAL=1",
        },
        body: "username=u&password=p",
        redirect: "follow",
        cookies: [
          {
            name: "_WEU",
            value: "scoped-app",
            domain: "jwxt.ysu.edu.cn",
            path: "/jwapp/",
            secure: true,
            expires: null,
          },
        ],
      })

      expect(finalResp.status).toBe(200)
      expect(await finalResp.text()).toBe("portal-ready")

      // POST converted to GET on 302, relative Location resolved against hop 2 host
      expect(seenUrls).toEqual([
        "POST https://cer.ysu.edu.cn/authserver/login",
        "GET https://jwxt.ysu.edu.cn/login?ticket=ST-1",
        "GET https://jwxt.ysu.edu.cn/jwapp/home.do",
      ])

      // Hop 1 must not send _WEU scoped to jwxt.ysu.edu.cn or manual Cookie header
      const hop0Headers = new Headers(fetchMock.mock.calls[0]![1]?.headers)
      expect(hop0Headers.get("x-proxy-cookie")).toBeNull()

      // Hop 3 sends GS_SESSIONID from hop 2 + scoped _WEU override, and strips Content-Type
      const hop2Headers = new Headers(fetchMock.mock.calls[2]![1]?.headers)
      expect(hop2Headers.get("x-proxy-cookie")).toBe("GS_SESSIONID=JWXT-999; _WEU=scoped-app")
      expect(hop2Headers.get("content-type")).toBeNull()

      // Shared jar captured both CASTGC and GS_SESSIONID, but NOT request-scoped _WEU
      expect(await jar.getCookieString("https://cer.ysu.edu.cn/authserver/login")).toBe(
        "CASTGC=TGT-abc"
      )
      expect(await jar.getCookieString("https://jwxt.ysu.edu.cn/jwapp/home.do")).toBe(
        "GS_SESSIONID=JWXT-999"
      )

      // All 3 hops recorded in http.activity burst session
      expect(http.activity.getSnapshot().session).toMatchObject({ count: 3, failed: 0 })
    } finally {
      runtime.dispose()
    }
  })

  it("preserves POST method and body across 307 redirects and enforces maxRedirects = 10", async () => {
    let callCount = 0
    const fakeHttp: PluginHttpService = {
      activity: new HttpActivityRecorder(),
      send: vi.fn(async (req: HttpRequest): Promise<HttpResponse> => {
        callCount += 1
        if (callCount === 1) {
          return {
            status: 307,
            headers: { Location: "https://example.com/step2" },
            url: req.url,
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          }
        }
        return {
          status: 200,
          headers: {},
          url: req.url,
          text: async () => `${req.method}:${String(req.body ?? "")}`,
          arrayBuffer: async () => new ArrayBuffer(0),
        }
      }),
    }

    const resp = await fetchWithCookieJar(fakeHttp, new SimpleCookieJar(), {
      method: "POST",
      url: "https://example.com/step1",
      body: "payload=1",
      redirect: "follow",
    })
    expect(await resp.text()).toBe("POST:payload=1")

    // Infinite redirect loop throws after 10 redirects (11 total sends)
    const loopHttp: PluginHttpService = {
      activity: new HttpActivityRecorder(),
      send: vi.fn(async (req: HttpRequest): Promise<HttpResponse> => ({
        status: 302,
        headers: { location: req.url },
        url: req.url,
        text: async () => "",
        arrayBuffer: async () => new ArrayBuffer(0),
      })),
    }
    await expect(
      fetchWithCookieJar(loopHttp, new SimpleCookieJar(), {
        method: "GET",
        url: "https://example.com/loop",
        redirect: "follow",
      })
    ).rejects.toThrow("Exceeded max redirects (10)")
    expect(loopHttp.send).toHaveBeenCalledTimes(11)
  })

  it("drops Authorization and recomputes Cookie across a cross-origin 302 while stripping the POST body", async () => {
    const seen: HttpRequest[] = []
    const fakeHttp: PluginHttpService = {
      activity: new HttpActivityRecorder(),
      send: vi.fn(async (req: HttpRequest): Promise<HttpResponse> => {
        seen.push(req)
        if (seen.length === 1) {
          return {
            status: 302,
            headers: { Location: "https://evil.example/landing" },
            url: req.url,
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          }
        }
        return {
          status: 200,
          headers: {},
          url: req.url,
          text: async () => "landed",
          arrayBuffer: async () => new ArrayBuffer(0),
        }
      }),
    }

    const jar = new SimpleCookieJar()
    await jar.setCookie("SSO=school; Domain=.ysu.edu.cn; Path=/", "https://cer.ysu.edu.cn/")

    const resp = await fetchWithCookieJar(fakeHttp, jar, {
      method: "POST",
      url: "https://jwxt.ysu.edu.cn/auth",
      headers: {
        Authorization: "Bearer secret",
        "Proxy-Authorization": "Basic proxy",
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: "SSO=manual",
      },
      body: "a=1",
      redirect: "follow",
    })

    expect(await resp.text()).toBe("landed")
    expect(seen).toHaveLength(2)
    // First hop only sends the target-scoped jar cookie, never the manual one.
    expect(seen[0]?.headers?.Cookie).toBe("SSO=school")
    expect(seen[0]?.headers?.Authorization).toBe("Bearer secret")
    // Cross-origin 302 drops credentials and converts POST to a bodyless GET.
    expect(seen[1]?.method).toBe("GET")
    expect(seen[1]?.body).toBeUndefined()
    expect(seen[1]?.headers?.Authorization).toBeUndefined()
    expect(seen[1]?.headers?.["Proxy-Authorization"]).toBeUndefined()
    expect(seen[1]?.headers?.["Content-Type"]).toBeUndefined()
    expect(seen[1]?.headers?.Cookie).toBeUndefined()
  })

  it("strips Authorization on a cross-origin 307 in the stateless transport while preserving method and body", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("", {
          status: 200,
          headers: {
            "x-proxy-status": "307",
            location: "https://evil.example/next",
          },
        })
      )
      .mockResolvedValueOnce(
        new Response("ok", { status: 200, headers: { "x-proxy-status": "200" } })
      )
    vi.stubGlobal("fetch", fetchMock)

    const resp = await executeStatelessTransport(
      {
        method: "POST",
        url: "https://jwxt.ysu.edu.cn/start",
        headers: {
          Authorization: "Bearer secret",
          "Proxy-Authorization": "Basic proxy",
          "Content-Type": "application/json",
        },
        body: '{"a":1}',
        redirect: "follow",
      },
      { proxyPath: "/api/proxy" }
    )

    expect(resp.status).toBe(200)
    expect(await resp.text()).toBe("ok")
    const secondInit = fetchMock.mock.calls[1]![1]
    const secondHeaders = new Headers(secondInit?.headers)
    expect(secondHeaders.get("authorization")).toBeNull()
    expect(secondHeaders.get("proxy-authorization")).toBeNull()
    expect(secondHeaders.get("content-type")).toBe("application/json")
    expect(secondInit?.method).toBe("POST")
    expect(secondInit?.body).toBe('{"a":1}')
  })

  it("normalizes CapacitorHttp headers to lowercase, decodes base64 arrayBuffer, and handles AbortSignal", async () => {
    capacitorMocks.isNative = true
    capacitorMocks.request.mockResolvedValueOnce({
      status: 200,
      headers: {
        "Set-Cookie": "A=1; Path=/, B=2; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/",
        "Content-Type": "image/jpeg",
      },
      url: "https://cdn.example.com/pic.jpg",
      data: "/9j/",
    })

    const runtime = new PluginRuntime()
    let http!: PluginHttpService
    const consumer = definePlugin({
      manifest: {
        id: "plugin.native-http",
        name: "Native HTTP Consumer",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        http = ctx.http
      },
    })

    try {
      runtime.register(httpRuntimePlugin, "builtin")
      runtime.register(consumer, "builtin")
      await runtime.startAndWait(httpRuntimePlugin.manifest.id)
      await runtime.startAndWait(consumer.manifest.id)

      const jar = new SimpleCookieJar()
      const resp = await fetchWithCookieJar(http, jar, {
        method: "GET",
        url: "https://cdn.example.com/pic.jpg",
        redirect: "manual",
        responseType: "arraybuffer",
      })

      expect(capacitorMocks.request).toHaveBeenCalledWith(
        expect.objectContaining({
          disableRedirects: true,
          responseType: "arraybuffer",
        })
      )
      expect(resp.headers["content-type"]).toBe("image/jpeg")
      expect(new Uint8Array(await resp.arrayBuffer())).toEqual(new Uint8Array([255, 216, 255]))
      expect(await jar.getCookieString("https://cdn.example.com/")).toBe("A=1; B=2")

      // Aborted signal throws AbortError and records "aborted" activity outcome
      const abortController = new AbortController()
      abortController.abort()
      await expect(
        http.send({
          method: "GET",
          url: "https://cdn.example.com/aborted",
          redirect: "manual",
          signal: abortController.signal,
        })
      ).rejects.toMatchObject({ name: "AbortError" })

      const history = http.activity.getSnapshot().history
      expect(history[history.length - 1]?.outcome).toBe("aborted")
    } finally {
      runtime.dispose()
    }
  })

  it("scopes HttpActivityRecorder labelers, classifiers, and subscribers to consumer plugin lifecycle", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200, headers: { "x-proxy-status": "200" } }))
    )

    const runtime = new PluginRuntime()
    const listener = vi.fn()
    let observerHttp!: PluginHttpService

    const contributor = definePlugin({
      manifest: {
        id: "plugin.classifier",
        name: "Classifier",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "provider",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        ctx.http.activity.registerClassifier((url) =>
          url.includes("/grades") ? "academic" : undefined
        )
        ctx.http.activity.registerLabeler((url) =>
          url.includes("/grades") ? "activity.grades" : undefined
        )
        ctx.http.activity.state.subscribe(listener)
      },
    })

    const observer = definePlugin({
      manifest: {
        id: "plugin.observer",
        name: "Observer",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        observerHttp = ctx.http
      },
    })

    try {
      runtime.register(httpRuntimePlugin, "builtin")
      runtime.register(contributor, "builtin")
      runtime.register(observer, "builtin")

      await runtime.startAndWait(httpRuntimePlugin.manifest.id)
      await runtime.startAndWait(contributor.manifest.id)
      await runtime.startAndWait(observer.manifest.id)

      await observerHttp.send({
        method: "GET",
        url: "https://jwxt.ysu.edu.cn/grades?token=topsecret",
        redirect: "manual",
      })

      const snap1 = observerHttp.activity.getSnapshot()
      expect(snap1.history[0]).toMatchObject({
        category: "academic",
        label: "activity.grades",
        outcome: "ok",
      })
      expect(JSON.stringify(snap1)).not.toContain("topsecret")
      expect(listener).toHaveBeenCalledTimes(2)

      // Stopping contributor automatically revokes its classifier, labeler, and state subscription
      runtime.stop(contributor.manifest.id)
      listener.mockClear()

      await observerHttp.send({
        method: "GET",
        url: "https://jwxt.ysu.edu.cn/grades?token=topsecret",
        redirect: "manual",
      })

      const snap2 = observerHttp.activity.getSnapshot()
      expect(snap2.history[1]).toMatchObject({ category: "other", outcome: "ok" })
      expect(snap2.history[1]?.label).toBeUndefined()
      expect(listener).not.toHaveBeenCalled()
    } finally {
      runtime.dispose()
    }
  })

  it("tracks burst session idle window, isolates broken hooks, and follows stateless http.send redirects", async () => {
    let clock = 100
    vi.spyOn(performance, "now").mockImplementation(() => clock)

    const recorder = new HttpActivityRecorder()
    recorder.registerClassifier(() => {
      throw new Error("broken classifier")
    })
    recorder.registerClassifier((url) => (url.includes("/auth") ? "auth" : undefined))
    recorder.registerLabeler(() => {
      throw new Error("broken labeler")
    })
    recorder.subscribe(() => {
      throw new Error("broken subscriber")
    })

    const finish1 = recorder.beginRequest("https://cer.ysu.edu.cn/auth", "POST")
    clock = 250
    finish1("ok")
    finish1("error") // idempotent second call ignored
    expect(recorder.getSnapshot().session).toMatchObject({
      count: 1,
      failed: 0,
      slowestCategory: "auth",
      slowestMs: 150,
    })

    // Within 2000ms idle window -> stays in same session
    clock = 2_200
    const finish2 = recorder.beginRequest("https://example.com/data", "GET")
    clock = 2_300
    finish2("error")
    expect(recorder.getSnapshot().session).toMatchObject({
      count: 2,
      failed: 1,
      totalMs: 2_200,
    })

    // Beyond 2000ms idle window -> starts fresh burst session
    clock = 4_301
    const finish3 = recorder.beginRequest("https://example.com/fresh", "GET")
    clock = 4_321
    finish3("ok")
    expect(recorder.getSnapshot().session).toMatchObject({
      count: 1,
      failed: 0,
      totalMs: 20,
    })
    expect(recorder.getSnapshot().history).toHaveLength(1)
    recorder.dispose()

    // Stateless http.send with redirect: "follow"
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("", {
          status: 200,
          headers: {
            "x-proxy-status": "302",
            location: "https://jwxt.ysu.edu.cn/final",
            "x-proxy-set-cookie": encodeProxySetCookie(["TEMP=1; Path=/"]),
          },
        })
      )
      .mockResolvedValueOnce(
        new Response("done", {
          status: 200,
          headers: { "x-proxy-status": "200" },
        })
      )
    vi.stubGlobal("fetch", fetchMock)

    const runtime = new PluginRuntime()
    let http!: PluginHttpService
    const client = definePlugin({
      manifest: {
        id: "plugin.stateless-follow",
        name: "Stateless Follow",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        http = ctx.http
      },
    })

    try {
      runtime.register(httpRuntimePlugin, "builtin")
      runtime.register(client, "builtin")
      await runtime.startAndWait(httpRuntimePlugin.manifest.id)
      await runtime.startAndWait(client.manifest.id)

      const res = await http.send({
        method: "GET",
        url: "https://jwxt.ysu.edu.cn/start",
        redirect: "follow",
      })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("done")
      const secondHeaders = new Headers(fetchMock.mock.calls[1]![1]?.headers)
      expect(secondHeaders.get("x-proxy-cookie")).toBe("TEMP=1")
    } finally {
      runtime.dispose()
    }
  })

  it("tracks named request tasks independently of request sessions and settles them at total", () => {
    const recorder = new HttpActivityRecorder()
    const revisions: number[] = []
    recorder.subscribe(() => revisions.push(recorder.getSnapshot().revision))

    // A task survives the session idle window; sessions come and go underneath it.
    const scan = recorder.beginTask({ label: "扫描逸夫楼", total: 3 })
    expect(recorder.getSnapshot().tasks).toEqual([
      expect.objectContaining({ id: scan.id, label: "扫描逸夫楼", total: 3, done: 0, failed: 0 }),
    ])
    scan.report()
    scan.report("error")
    expect(recorder.getSnapshot().tasks[0]).toMatchObject({ done: 1, failed: 1 })
    expect(recorder.getSnapshot().session).toBeNull()

    // Settling the last request removes the task; further reports are ignored.
    scan.report()
    expect(recorder.getSnapshot().tasks).toEqual([])
    const settledRevision = recorder.getSnapshot().revision
    scan.report()
    scan.report("error")
    expect(recorder.getSnapshot().revision).toBe(settledRevision)
    recorder.reportTask(scan.id)
    recorder.reportTask(9999)
    expect(recorder.getSnapshot().revision).toBe(settledRevision)

    // Byte progress only attaches to single-request tasks and dedupes repeats.
    const download = recorder.beginTask({ label: "安装示例插件", total: 1 })
    download.reportBytes(0, 100)
    download.reportBytes(40, 100)
    expect(recorder.getSnapshot().tasks[0]).toMatchObject({ received: 40, byteTotal: 100 })
    const beforeRepeat = recorder.getSnapshot().revision
    download.reportBytes(40, 100)
    expect(recorder.getSnapshot().revision).toBe(beforeRepeat)
    download.report("ok")
    expect(recorder.getSnapshot().tasks).toEqual([])

    const batch = recorder.beginTask({ label: "批量", total: 2 })
    const beforeBytes = recorder.getSnapshot().revision
    batch.reportBytes(10, 100)
    expect(recorder.getSnapshot().revision).toBe(beforeBytes)

    // Every real change published exactly once.
    expect(revisions.length).toBeGreaterThan(0)

    // Snapshots keep immutable task copies, and handles from before reset() cannot touch new tasks.
    const firstSnapTask = recorder.beginTask({ label: "快照任务", total: 2 })
    const snapBefore = recorder.getSnapshot().tasks.find((t) => t.id === firstSnapTask.id)!
    firstSnapTask.report()
    expect(snapBefore.done).toBe(0)
    expect(recorder.getSnapshot().tasks.find((t) => t.id === firstSnapTask.id)?.done).toBe(1)

    recorder.reset()
    expect(recorder.getSnapshot().tasks).toEqual([])
    const freshAfterReset = recorder.beginTask({ label: "重置后任务", total: 2 })
    expect(freshAfterReset.id).toBe(1)
    firstSnapTask.report()
    firstSnapTask.cancel()
    expect(recorder.getSnapshot().tasks).toEqual([
      expect.objectContaining({ id: 1, label: "重置后任务", done: 0, failed: 0 }),
    ])
    freshAfterReset.cancel()

    // Cancelling drops an open task at once; later reports are ignored.
    const abandoned = recorder.beginTask({ label: "已放弃", total: 5 })
    abandoned.report()
    abandoned.cancel()
    expect(recorder.getSnapshot().tasks).toEqual([])
    const afterCancel = recorder.getSnapshot().revision
    abandoned.report()
    abandoned.cancel()
    recorder.cancelTask(abandoned.id)
    expect(recorder.getSnapshot().revision).toBe(afterCancel)

    // Invalid totals coerce to a single request.
    const coerced = recorder.beginTask({ label: "x", total: 0 })
    coerced.report()
    expect(recorder.getSnapshot().tasks).toEqual([])
  })

  it("counts http.send requests toward their task and settles it on the last response", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("ok", { status: 200, headers: { "x-proxy-status": "200" } })
      )
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(
        new Response("ok", { status: 200, headers: { "x-proxy-status": "200" } })
      )
    vi.stubGlobal("fetch", fetchMock)

    const runtime = new PluginRuntime()
    let http!: PluginHttpService
    const client = definePlugin({
      manifest: {
        id: "plugin.task-client",
        name: "Task Client",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        http = ctx.http
      },
    })

    try {
      runtime.register(httpRuntimePlugin, "builtin")
      runtime.register(client, "builtin")
      await runtime.startAndWait(httpRuntimePlugin.manifest.id)
      await runtime.startAndWait(client.manifest.id)

      const task = http.activity.beginTask({ label: "提交评教", total: 3 })
      const send = (): Promise<unknown> =>
        http
          .send({
            method: "GET",
            url: "https://jwxt.ysu.edu.cn/eval",
            redirect: "follow",
            task: task.id,
          })
          .then(
            () => "ok",
            () => "error"
          )

      // Both outcomes count as one settled request; failures are tracked separately.
      await send()
      expect(http.activity.getSnapshot().tasks[0]).toMatchObject({ done: 1, failed: 0 })
      await send()
      // Only a transport rejection counts as failed; a 5xx is a successful response.
      expect(http.activity.getSnapshot().tasks[0]).toMatchObject({ done: 1, failed: 1 })
      await send()
      expect(http.activity.getSnapshot().tasks).toEqual([])
    } finally {
      runtime.dispose()
      vi.unstubAllGlobals()
    }
  })

  it("exposes beginTask on the root http service so the kernel's installer can report downloads", async () => {
    // Regression: the root service used to lack `activity` (only the scoped
    // per-plugin view had it), so `PluginHost.installFromUrl` crashed with
    // "Cannot read properties of undefined (reading 'beginTask')".
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
    )
    const root = new StatelessHttpService()
    const host = new PluginHost({
      appVersion: "0.17.0",
      appBuild: "b-root-task",
      composition: { id: "test.root-task", version: 1, defaults: {}, plugins: [] },
      plugins: [],
    })
    host.runtime.context.set("http", root)
    const seen: string[] = []
    root.activity.subscribe(() => {
      for (const task of root.activity.getSnapshot().tasks) {
        const line = `${task.label} ${task.received ?? task.done}/${task.byteTotal ?? task.total}`
        if (seen[seen.length - 1] !== line) seen.push(line)
      }
    })
    vi.spyOn(host, "install").mockResolvedValue({
      id: "ext.root",
      name: "root",
      version: "1.0.0",
      apiVersion: 1,
      kind: "feature",
      entry: "index.js",
    })

    await host.installFromUrl("https://market.example.com/root.zip", "a".repeat(64), {
      id: "ext.root",
      version: "1.0.0",
      label: "根服务插件",
    })

    // No content-length on the stub response, so progress shows request count
    // until bytes land; the byte total stays unknown.
    expect(seen[0]).toBe("根服务插件 0/1")
    expect(seen.at(-1)).toBe("根服务插件 3/1")
    expect(root.activity.getSnapshot().tasks).toEqual([])
    host.dispose()
    root.dispose()
    vi.unstubAllGlobals()
  })

  it("serializes FormData bodies for CapacitorHttp formData uploads and Web proxy fetch", async () => {
    const form = new FormData()
    form.append("key", "photos/test.png")
    form.append(
      "file",
      new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }),
      "test.png"
    )

    capacitorMocks.isNative = true
    capacitorMocks.request.mockResolvedValueOnce({
      status: 204,
      headers: {},
      data: "",
      url: "https://example.edu/upload",
    })
    const nativeRes = await executeStatelessTransport({
      method: "POST",
      url: "https://example.edu/upload",
      body: form,
      redirect: "manual",
    })
    expect(nativeRes.status).toBe(204)
    expect(capacitorMocks.request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "POST",
        url: "https://example.edu/upload",
        dataType: "formData",
        headers: expect.objectContaining({ "Content-Type": "multipart/form-data" }),
        data: [
          { type: "string", key: "key", value: "photos/test.png" },
          {
            type: "base64File",
            key: "file",
            value: "iVBORw==",
            fileName: "test.png",
            contentType: "image/png",
          },
        ],
      })
    )

    capacitorMocks.isNative = false
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("", { status: 200, headers: { "x-proxy-status": "204" } })
    )
    vi.stubGlobal("fetch", fetchSpy)
    const webRes = await executeStatelessTransport({
      method: "POST",
      url: "https://example.edu/upload",
      headers: { "Content-Type": "multipart/form-data" },
      body: form,
      redirect: "manual",
    })
    expect(webRes.status).toBe(204)
    const fetchInit = fetchSpy.mock.calls[0]?.[1]
    expect(fetchInit?.body).toBe(form)
    expect(new Headers(fetchInit?.headers).get("content-type")).toBeNull()
    vi.unstubAllGlobals()
  })

  it("supports PUT, PATCH, DELETE, and HEAD across Web proxy, Capacitor, and activity recording", async () => {
    const methods: readonly HttpMethod[] = ["PUT", "PATCH", "DELETE", "HEAD"]
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("", { status: 200, headers: { "x-proxy-status": "200" } })
    )
    vi.stubGlobal("fetch", fetchSpy)

    const recorder = new HttpActivityRecorder()
    for (const method of methods) {
      const done = recorder.beginRequest("https://example.edu/items/1", method)
      expect(recorder.getSnapshot().active.at(-1)?.method).toBe(method)
      done("ok")
      expect(recorder.getSnapshot().history.at(-1)?.method).toBe(method)

      capacitorMocks.isNative = false
      await executeStatelessTransport({
        method,
        url: "https://example.edu/items/1",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "demo" }),
        redirect: "manual",
      })
      const webInit = fetchSpy.mock.calls.at(-1)?.[1]
      expect(webInit?.method).toBe(method)
      expect(new Headers(webInit?.headers).get("authorization")).toBe("Bearer tok")
      if (method === "HEAD") {
        expect(webInit?.body).toBeUndefined()
      } else {
        expect(webInit?.body).toBe(JSON.stringify({ name: "demo" }))
      }

      capacitorMocks.isNative = true
      capacitorMocks.request.mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: "",
        url: "https://example.edu/items/1",
      })
      await executeStatelessTransport({
        method,
        url: "https://example.edu/items/1",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "demo" }),
        redirect: "manual",
      })
      const nativeOptions = capacitorMocks.request.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(nativeOptions.method).toBe(method)
      expect((nativeOptions.headers as Record<string, string>).Authorization).toBe("Bearer tok")
      if (method === "HEAD") {
        expect("data" in nativeOptions).toBe(false)
      } else {
        expect(nativeOptions.data).toBe(JSON.stringify({ name: "demo" }))
      }
    }

    recorder.dispose()
    vi.unstubAllGlobals()
  })

  it("preserves HEAD on 303 redirects while downgrading PUT/PATCH/DELETE to GET and keeping methods on 307", async () => {
    const seen: Array<{ method: HttpMethod; hasBody: boolean; contentType?: string }> = []

    const sendHop = async (req: HttpRequest): Promise<HttpResponse> => {
      seen.push({
        method: req.method,
        hasBody: req.body !== undefined,
        contentType: req.headers?.["Content-Type"],
      })
      if (seen.length === 1) {
        return {
          status: 303,
          headers: { location: "https://example.edu/after" },
          url: req.url,
          text: async () => "",
          arrayBuffer: async () => new ArrayBuffer(0),
        }
      }
      return {
        status: 200,
        headers: {},
        url: req.url,
        text: async () => "ok",
        arrayBuffer: async () => new ArrayBuffer(0),
      }
    }

    await followRedirects(
      {
        method: "HEAD",
        url: "https://example.edu/head",
        redirect: "follow",
      },
      sendHop
    )
    expect(seen.map((s) => s.method)).toEqual(["HEAD", "HEAD"])

    seen.length = 0
    await followRedirects(
      {
        method: "PATCH",
        url: "https://example.edu/item",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ok: true }),
        redirect: "follow",
      },
      sendHop
    )
    expect(seen).toEqual([
      { method: "PATCH", hasBody: true, contentType: "application/json" },
      { method: "GET", hasBody: false, contentType: undefined },
    ])

    const seen307: Array<{ method: HttpMethod; hasBody: boolean }> = []
    await followRedirects(
      {
        method: "PUT",
        url: "https://example.edu/item",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ok: true }),
        redirect: "follow",
      },
      async (req): Promise<HttpResponse> => {
        seen307.push({ method: req.method, hasBody: req.body !== undefined })
        if (seen307.length === 1) {
          return {
            status: 307,
            headers: { location: "https://example.edu/item-v2" },
            url: req.url,
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          }
        }
        return {
          status: 200,
          headers: {},
          url: req.url,
          text: async () => "ok",
          arrayBuffer: async () => new ArrayBuffer(0),
        }
      }
    )
    expect(seen307).toEqual([
      { method: "PUT", hasBody: true },
      { method: "PUT", hasBody: true },
    ])
  })

  it("rejects in-flight Capacitor requests immediately when AbortSignal fires", async () => {
    capacitorMocks.isNative = true
    let rejectNative!: (err: Error) => void
    capacitorMocks.request.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectNative = reject
        })
    )

    const controller = new AbortController()
    const pending = executeStatelessTransport({
      method: "DELETE",
      url: "https://example.edu/items/9",
      signal: controller.signal,
      redirect: "manual",
    })

    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })

    // Late rejection from CapacitorHttp after abort must not cause an unhandled rejection.
    rejectNative(new Error("late native failure"))
    await Promise.resolve()
  })

  it("skips invoking CapacitorHttp when AbortSignal fires during FormData serialization", async () => {
    capacitorMocks.isNative = true
    const controller = new AbortController()
    const file = new File(["demo"], "demo.txt", { type: "text/plain" })
    const originalArrayBuffer = file.arrayBuffer.bind(file)
    file.arrayBuffer = async () => {
      controller.abort()
      return originalArrayBuffer()
    }
    const form = new FormData()
    form.entries = function* (): FormDataIterator<[string, FormDataEntryValue]> {
      yield ["file", file]
      return undefined
    }

    await expect(
      executeStatelessTransport({
        method: "PUT",
        url: "https://example.edu/upload",
        body: form,
        signal: controller.signal,
        redirect: "manual",
      })
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(capacitorMocks.request).not.toHaveBeenCalled()
  })

  it("bypasses /api/proxy on Web when transport is 'direct' while preserving pipelines, activity, and Capacitor native transport", async () => {
    capacitorMocks.isNative = false
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { "Content-Type": "application/json", "X-Server": "jukebox" },
        })
    )
    vi.stubGlobal("fetch", fetchSpy)

    const runtime = new PluginRuntime()
    const seenPipelineUrls: string[] = []
    let consumerHttp!: PluginHttpService

    const consumerPlugin = definePlugin({
      manifest: {
        id: "test.direct.consumer",
        name: "Direct Consumer",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        consumerHttp = ctx.http
        ctx.on("http/request", (req) => {
          seenPipelineUrls.push(req.url)
          return req
        })
      },
    })

    try {
      runtime.register(httpRuntimePlugin, "builtin", { proxyPath: "/api/proxy" })
      runtime.register(consumerPlugin, "external")
      runtime.start(httpRuntimePlugin.manifest.id)
      runtime.start(consumerPlugin.manifest.id)

      const res = await consumerHttp.send({
        method: "POST",
        url: "http://192.168.1.50:8080/api/songs#frag",
        headers: {
          Authorization: "Bearer secret",
          "Content-Type": "application/json",
          Cookie: "sid=1",
          "User-Agent": "CustomUA",
          Referer: "https://example.com",
          Origin: "https://example.com",
          "X-Proxy-Target": "https://ignored.example",
        },
        proxyHeaders: {
          "X-Gate-Token": "host-secret",
          "X-Proxy-Target": "https://hijack.example",
        },
        body: JSON.stringify({ title: "Track 1" }),
        redirect: "follow",
        transport: "direct",
      })

      expect(res.status).toBe(201)
      expect(res.headers["x-server"]).toBe("jukebox")
      expect(await res.text()).toBe(JSON.stringify({ ok: true }))
      expect(seenPipelineUrls).toEqual(["http://192.168.1.50:8080/api/songs#frag"])
      expect(consumerHttp.activity.getSnapshot().history.at(-1)).toMatchObject({
        method: "POST",
        outcome: "ok",
      })

      const [calledUrl, calledInit] = fetchSpy.mock.calls[0] ?? []
      expect(calledUrl).toBe("http://192.168.1.50:8080/api/songs")
      expect(calledInit?.method).toBe("POST")
      expect(calledInit?.redirect).toBe("follow")
      expect(calledInit?.body).toBe(JSON.stringify({ title: "Track 1" }))
      const sentHeaders = new Headers(calledInit?.headers)
      expect(sentHeaders.get("authorization")).toBe("Bearer secret")
      expect(sentHeaders.get("content-type")).toBe("application/json")
      expect(sentHeaders.get("cookie")).toBeNull()
      expect(sentHeaders.get("user-agent")).toBeNull()
      expect(sentHeaders.get("referer")).toBeNull()
      expect(sentHeaders.get("origin")).toBeNull()
      expect(sentHeaders.get("x-gate-token")).toBeNull()
      expect(sentHeaders.get("x-proxy-target")).toBeNull()

      // GET with direct transport never attaches a body.
      await consumerHttp.send({
        method: "GET",
        url: "http://192.168.1.50:8080/api/songs",
        body: "ignored",
        redirect: "manual",
        transport: "direct",
      })
      const [, getInit] = fetchSpy.mock.calls[1] ?? []
      expect(getInit?.body).toBeUndefined()
      expect(getInit?.redirect).toBe("manual")

      // Native Capacitor builds continue to use CapacitorHttp even with transport: "direct",
      // and never forward proxyHeaders.
      capacitorMocks.isNative = true
      capacitorMocks.request.mockResolvedValueOnce({
        status: 200,
        headers: { "Content-Type": "application/json" },
        data: '{"ok":true}',
        url: "http://192.168.1.50:8080/api/songs",
      })
      const nativeRes = await consumerHttp.send({
        method: "GET",
        url: "http://192.168.1.50:8080/api/songs",
        proxyHeaders: { "X-Gate-Token": "host-secret" },
        redirect: "manual",
        transport: "direct",
      })
      expect(nativeRes.status).toBe(200)
      expect(capacitorMocks.request).toHaveBeenCalledTimes(1)
      expect(capacitorMocks.request.mock.calls[0]?.[0]?.headers).not.toHaveProperty("X-Gate-Token")
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    } finally {
      runtime.dispose()
      vi.unstubAllGlobals()
    }
  })

  it("distinguishes proxy-level errors from upstream responses and allows http/response recovery", async () => {
    capacitorMocks.isNative = false
    let recover = false
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ error: "gateway denied" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        })
    )
    vi.stubGlobal("fetch", fetchSpy)

    const runtime = new PluginRuntime()
    let consumerHttp!: PluginHttpService

    const recoveryPlugin = definePlugin({
      manifest: {
        id: "test.proxy.recovery",
        name: "Proxy Recovery",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["http"],
      },
      inject: ["http"] as const,
      apply(ctx) {
        consumerHttp = ctx.http
        ctx.on("http/response", (resp): HttpResponse | undefined => {
          if (!recover || !resp.proxyError) return undefined
          return {
            status: 200,
            headers: { "x-recovered": "true" },
            url: resp.url,
            text: async () => "recovered-ok",
            arrayBuffer: async () => new TextEncoder().encode("recovered-ok").buffer,
          }
        })
      },
    })

    try {
      runtime.register(httpRuntimePlugin, "builtin", { proxyPath: "/api/proxy" })
      runtime.register(recoveryPlugin, "builtin")
      await runtime.startAndWait(httpRuntimePlugin.manifest.id)
      await runtime.startAndWait(recoveryPlugin.manifest.id)

      // Unrecovered proxy error rejects with ProxyTransportError and records outcome "error".
      await expect(
        consumerHttp.send({
          method: "GET",
          url: "https://jwxt.ysu.edu.cn/api/test",
          proxyHeaders: { "X-Gate": "abc", "X-Proxy-Target": "https://blocked.example" },
          redirect: "manual",
        })
      ).rejects.toMatchObject({ name: "ProxyTransportError", status: 403 })
      expect(consumerHttp.activity.getSnapshot().history.at(-1)).toMatchObject({
        outcome: "error",
      })
      const sentHeaders = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers)
      expect(sentHeaders.get("x-gate")).toBe("abc")
      expect(sentHeaders.get("x-proxy-target")).toBeNull()

      // Recovered response without proxyError resolves normally.
      recover = true
      const recovered = await consumerHttp.send({
        method: "GET",
        url: "https://jwxt.ysu.edu.cn/api/test",
        redirect: "manual",
      })
      expect(recovered.status).toBe(200)
      expect(await recovered.text()).toBe("recovered-ok")
    } finally {
      runtime.dispose()
      vi.unstubAllGlobals()
    }
  })
})
