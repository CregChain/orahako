import { describe, expect, it, vi } from "vitest"
import { ProviderErrorCode } from "@orahako/academic-sdk"
import { createCasAuth } from "../src/cas-auth"
import { createCAS, NotAuthenticatedError, parseReauthPageMethods } from "../src/protocol/cas"
import { createTestContext, textResponse } from "./test-helper"

describe("CAS auth wrapper", () => {
  it("converts a CAS login bounce into a user-facing session error", () => {
    const { ctx } = createTestContext()
    const { mapCASSessionError } = createCasAuth(ctx, createCAS(ctx))
    const error = mapCASSessionError(
      new NotAuthenticatedError("CAS bounced back to login page; TGC missing or expired")
    )

    expect(error?.code).toBe(ProviderErrorCode.AUTH_SESSION_EXPIRED)
    expect(error?.status).toBe(401)
    expect(error?.message).not.toContain("CAS bounced back")
  })

  it("leaves unrelated errors for their owning mapper", () => {
    const { ctx } = createTestContext()
    const { mapCASSessionError } = createCasAuth(ctx, createCAS(ctx))
    expect(mapCASSessionError(new Error("network failure"))).toBeUndefined()
  })

  it("enforces loginStep1 rate limiting unless skipRateLimit is true", async () => {
    const fetchWithJar = vi.fn(async (_jar, req) => {
      if (req.url.includes("/authserver/index.do")) {
        return textResponse("https://cer.ysu.edu.cn/authserver/index.do", "", 302, {
          location: "https://cer.ysu.edu.cn/personalInfo/personCenter/index.html",
        })
      }
      return textResponse("https://cer.ysu.edu.cn/personalInfo/personCenter/index.html", "ok")
    })
    const { ctx } = createTestContext({ fetchWithJar })
    const auth = createCasAuth(ctx, createCAS(ctx))

    await expect(auth.loginStep1({ username: "u1", password: "p1" })).resolves.toMatchObject({
      authenticated: true,
    })

    // Immediate second attempt within 60s hits interval limit
    await expect(auth.loginStep1({ username: "u1", password: "p1" })).rejects.toMatchObject({
      code: ProviderErrorCode.RATE_LIMITED,
      status: 429,
    })

    // skipRateLimit bypasses rate limiter
    await expect(auth.loginStep1({ username: "u1", password: "p1" }, true)).resolves.toMatchObject({
      authenticated: true,
    })
  })

  it("accepts the current cpdaily send-code success response", async () => {
    const fetchWithJar = vi.fn(async (_jar, req) => {
      if (req.url.includes("/authserver/reAuthCheck/changeReAuthType.do")) {
        return textResponse(req.url, JSON.stringify({ code: "1" }))
      }
      if (req.url.includes("/authserver/dynamicCode/getDynamicCodeByReauth.do")) {
        return textResponse(
          req.url,
          JSON.stringify({
            res: "other_success",
            returnMessage: "动态口令已发送成功",
            codeTime: 120,
          })
        )
      }
      throw new Error(`Unexpected request: ${req.url}`)
    })
    const { ctx } = createTestContext({ fetchWithJar })
    const auth = createCasAuth(ctx, createCAS(ctx))

    await expect(auth.requestMFACode("20260001", "5")).resolves.toMatchObject({
      method: "5",
      methodCode: "5",
      username: "20260001",
      raw: { res: "other_success", codeTime: 120 },
    })
    expect(fetchWithJar).toHaveBeenCalledTimes(2)
  })

  it("rejects unsupported MFA methods with FEATURE_NOT_SUPPORTED", async () => {
    const { ctx } = createTestContext()
    const auth = createCasAuth(ctx, createCAS(ctx))
    await expect(auth.requestMFACode("20260001", "totp")).rejects.toMatchObject({
      code: ProviderErrorCode.FEATURE_NOT_SUPPORTED,
      status: 501,
    })
  })

  it("switches the re-auth type to WeChat before requesting combinedLogin", async () => {
    const calls: string[] = []
    let switchBody = ""
    const fetchWithJar = vi.fn(async (_jar, req) => {
      if (req.url.includes("/authserver/reAuthCheck/changeReAuthType.do")) {
        calls.push("switch")
        switchBody = String(req.body)
        return textResponse(req.url, JSON.stringify({ code: 1 }))
      }
      if (req.url.includes("/authserver/combinedLogin.do")) {
        calls.push("combined")
        return textResponse(req.url, "", 302, {
          location:
            "https://open.weixin.qq.com/connect/qrconnect?appid=wx1&state=st-1&redirect_uri=x",
        })
      }
      throw new Error(`Unexpected request: ${req.url}`)
    })
    const httpSend = vi.fn(async (req) =>
      textResponse(
        req.url,
        '<img class="qrcode" src="https://open.weixin.qq.com/connect/qrcode/wxb1c2d3">'
      )
    )
    const { ctx } = createTestContext({ fetchWithJar, httpSend })
    const auth = createCasAuth(ctx, createCAS(ctx))

    await expect(auth.initiateQrMFA("8")).resolves.toMatchObject({
      uuid: "wxb1c2d3",
      state: "st-1",
    })
    expect(calls).toEqual(["switch", "combined"])
    expect(switchBody).toContain("reAuthType=8")
    const combinedUrl = String(fetchWithJar.mock.calls[1]![1].url)
    expect(combinedUrl).toContain("type=weixin&reAuth=2")
    expect(combinedUrl).toContain("skipTmpReAuth=false")
  })

  it("surfaces the server message when WeChat re-auth is unavailable", async () => {
    const fetchWithJar = vi.fn(async (_jar, req) =>
      textResponse(req.url, JSON.stringify({ code: 0, message: "微信登录未开通" }))
    )
    const { ctx } = createTestContext({ fetchWithJar })
    const auth = createCasAuth(ctx, createCAS(ctx))

    await expect(auth.initiateQrMFA("8")).rejects.toMatchObject({
      code: ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
      message: "微信登录未开通",
    })
    expect(fetchWithJar).toHaveBeenCalledTimes(1)
  })

  it("parses available MFA methods, order, and localized labels directly from reAuthLoginView HTML", () => {
    const html = `
      <script>
        var reAuthParams = {
          "reAuthDec3": "please use the dynamic code(<span>SMS</span>)",
          "reAuthDec5": "please use the dynamic code(<span>Cpdaily</span>)",
          "reAuthDec8": "please use <span>Wechat scanning code</span>",
          "reAuthType": "8",
          "noneAuthType": null
        };
      </script>
      <div class="reauth-tab-list">
        <div class="reauth-tab-item reauth-tab-active" id="tab_8" data-type="8" data-name="Wechat scanning code"></div>
        <div class="reauth-tab-item" id="tab_3" data-type="3" data-name="SMS"></div>
        <div class="reauth-tab-more-dropdown">
          <a class="reauth-tab-more-item" id="4" data-name="WeChat Work">WeChat Work</a>
          <a class="reauth-tab-more-item" id="5" data-name="Cpdaily">Cpdaily</a>
        </div>
      </div>
    `
    const parsed = parseReauthPageMethods(html, "en")
    expect(parsed.parsedFromPage).toBe(true)
    expect(parsed.methods).toEqual([
      {
        id: "8",
        kind: "qr",
        label: "Wechat scanning code",
        description: "please use Wechat scanning code",
        defaultSelected: true,
      },
      {
        id: "3",
        kind: "code",
        label: "SMS",
        description: "please use the dynamic code( SMS )",
        requiresSend: true,
        cooldownSeconds: 120,
      },
      {
        id: "5",
        kind: "code",
        label: "Cpdaily",
        description: "please use the dynamic code( Cpdaily )",
        requiresSend: true,
        cooldownSeconds: 120,
        sentTargetFallback: "Cpdaily App",
      },
    ])
  })

  it("discovers usable MFA methods via fallback endpoint probing and drops broken WeChat QR", async () => {
    const fetchWithJar = vi.fn(async (_jar, req) => {
      if (req.url.includes("/authserver/reAuthCheck/changeReAuthType.do")) {
        const body = String(req.body)
        if (body.includes("reAuthType=3")) {
          return textResponse(
            req.url,
            JSON.stringify({ code: 1, data: { reAuthTypeName: "短信验证" } })
          )
        }
        if (body.includes("reAuthType=8")) {
          return textResponse(
            req.url,
            JSON.stringify({ code: 1, data: { reAuthTypeName: "微信扫码" } })
          )
        }
        return textResponse(req.url, JSON.stringify({ code: 0, message: "今日校园未开通" }))
      }
      if (req.url.includes("/authserver/combinedLogin.do")) {
        return textResponse(req.url, "<html>微信模块不可用，请联系管理员！</html>")
      }
      throw new Error(`Unexpected request: ${req.url}`)
    })
    const { ctx } = createTestContext({ fetchWithJar })
    const auth = createCasAuth(ctx, createCAS(ctx))

    await expect(auth.discoverMFAMethods()).resolves.toEqual([
      {
        id: "3",
        kind: "code",
        label: "短信验证",
        requiresSend: true,
        cooldownSeconds: 120,
      },
    ])
  })

  it("supports OTP type 10 without send-code and aborts stale discovery on resetCAS", async () => {
    const gate = Promise.withResolvers<void>()
    const seenAuthHeaders: string[] = []
    const fetchWithJar = vi.fn(async (_jar, req) => {
      seenAuthHeaders.push(String(req.headers?.["Accept-Language"] ?? ""))
      if (req.url.includes("/authserver/reAuthCheck/changeReAuthType.do")) {
        await gate.promise
        return textResponse(req.url, JSON.stringify({ code: 1, data: { reAuthTypeName: "OTP" } }))
      }
      if (req.url.includes("/authserver/reAuthCheck/reAuthSubmit.do")) {
        const body = String(req.body)
        expect(body).toContain("reAuthType=10")
        expect(body).toContain("otpCode=123456")
        expect(body).toContain("dynamicCode=&")
        return textResponse(req.url, JSON.stringify({ code: "reAuth_success" }))
      }
      if (req.url.includes("/authserver/index.do")) {
        return textResponse(req.url, "", 302, {
          location: "https://cer.ysu.edu.cn/personalInfo/personCenter/index.html",
        })
      }
      throw new Error(`Unexpected request: ${req.url}`)
    })
    const { ctx } = createTestContext({ fetchWithJar })
    const cas = createCAS(ctx)
    const auth = createCasAuth(ctx, cas)

    // In-flight discovery is cancelled cleanly when resetCAS() replaces the session jar.
    const staleDiscovery = cas.discoverMFAMethods()
    cas.resetCAS()
    gate.resolve()
    await expect(staleDiscovery).rejects.toMatchObject({ name: "AbortError" })

    // OTP type 10 submits via otpCode without calling getDynamicCodeByReauth.do.
    const cred = await cas.submitMFACode(
      { method: "10", methodCode: "10", mobileHint: "", username: "20260001", raw: {} },
      "123456"
    )
    expect(cred.cookies).toBeDefined()
    expect(seenAuthHeaders.some((h) => h.startsWith("zh-CN"))).toBe(true)
    expect(auth).toBeDefined()
  })
})
