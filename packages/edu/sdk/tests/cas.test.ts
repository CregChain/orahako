import { describe, expect, it, vi } from "vitest"
import { type CookieJar, type HttpRequest, type HttpResponse } from "@orahako/sdk"
import {
  fetchWithCasRedirectGuard,
  handoffCasServiceTicket,
  isAllowedCasTargetUrl,
  ProviderError,
  ProviderErrorCode,
  type CasSlice,
} from "../src/index"

function makeResponse(
  overrides: Partial<Omit<HttpResponse, "text" | "arrayBuffer">> & { bodyText?: string } = {}
): HttpResponse {
  const { bodyText = "ok", ...rest } = overrides
  return {
    status: 200,
    headers: {},
    url: "https://ecard.example.edu.cn/home",
    text: async () => bodyText,
    arrayBuffer: async () => new TextEncoder().encode(bodyText).buffer,
    ...rest,
  }
}

describe("CAS target allowlist & guarded ticket handoff", () => {
  const allowlist = {
    origins: ["https://ecard.example.edu.cn"],
    pathPrefixes: ["/portal", "/home"],
  }

  it("validates protocol, origin, and path prefix allowlists", () => {
    expect(isAllowedCasTargetUrl("https://ecard.example.edu.cn/portal/index", allowlist)).toBe(true)
    expect(isAllowedCasTargetUrl("https://ecard.example.edu.cn/home", allowlist)).toBe(true)
    expect(isAllowedCasTargetUrl("https://ecard.example.edu.cn/portal-evil", allowlist)).toBe(false)
    expect(isAllowedCasTargetUrl("https://evil.example.com/portal", allowlist)).toBe(false)
    expect(isAllowedCasTargetUrl("javascript:alert(1)", allowlist)).toBe(false)
    expect(
      isAllowedCasTargetUrl("https://ecard.example.edu.cn/anything", {
        origins: ["https://ecard.example.edu.cn"],
      })
    ).toBe(true)
  })

  it("follows bounded manual redirects within the allowlist and converts 303 to GET", async () => {
    const requests: HttpRequest[] = []
    const session = {
      fetchWithJar: vi.fn(async (_jar: CookieJar, req: HttpRequest): Promise<HttpResponse> => {
        requests.push(req)
        if (requests.length === 1) {
          return makeResponse({
            status: 303,
            url: req.url,
            headers: { Location: "/home?done=1" },
          })
        }
        return makeResponse({
          status: 200,
          url: req.url,
          bodyText: "dashboard",
        })
      }),
    }

    const jar = {} as CookieJar
    const result = await fetchWithCasRedirectGuard(
      session,
      jar,
      {
        url: "https://ecard.example.edu.cn/portal/submit",
        method: "POST",
        body: "a=1",
      },
      { allowlist }
    )

    await expect(result.response.text()).resolves.toBe("dashboard")
    expect(result.finalUrl).toBe("https://ecard.example.edu.cn/home?done=1")
    expect(requests).toHaveLength(2)
    expect(requests[0]?.redirect).toBe("manual")
    expect(requests[1]).toMatchObject({
      url: "https://ecard.example.edu.cn/home?done=1",
      method: "GET",
      body: undefined,
      redirect: "manual",
    })
  })

  it("blocks cross-origin redirects and excessive redirect loops", async () => {
    const jar = {} as CookieJar
    const crossOriginSession = {
      fetchWithJar: vi.fn(async () =>
        makeResponse({
          status: 302,
          url: "https://ecard.example.edu.cn/portal/login",
          headers: { Location: "https://evil.example.com/steal" },
        })
      ),
    }

    await expect(
      fetchWithCasRedirectGuard(
        crossOriginSession,
        jar,
        { url: "https://ecard.example.edu.cn/portal/login", method: "GET" },
        { allowlist }
      )
    ).rejects.toMatchObject({
      name: "ProviderError",
      code: ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
    })

    const loopSession = {
      fetchWithJar: vi.fn(async () =>
        makeResponse({
          status: 302,
          url: "https://ecard.example.edu.cn/portal/loop",
          headers: { Location: "/portal/loop" },
        })
      ),
    }

    await expect(
      fetchWithCasRedirectGuard(
        loopSession,
        jar,
        { url: "https://ecard.example.edu.cn/portal/loop", method: "GET" },
        { allowlist, maxRedirects: 2 }
      )
    ).rejects.toBeInstanceOf(ProviderError)
  })

  it("acquires a CAS ticket, validates redirectUrl, and hands off into the jar", async () => {
    const cas: CasSlice = {
      acquireServiceTicket: vi.fn(async () => ({
        ticket: "ST-12345",
        redirectUrl: "https://ecard.example.edu.cn/portal/cas?ticket=ST-12345",
      })),
    }
    const session = {
      fetchWithJar: vi.fn(async (_jar: CookieJar, req: HttpRequest) =>
        makeResponse({ status: 200, url: req.url, bodyText: "signed-in" })
      ),
    }

    const result = await handoffCasServiceTicket(cas, session, {} as CookieJar, {
      serviceUrl: "https://ecard.example.edu.cn/portal/cas",
      allowlist,
    })

    expect(result.ticket).toBe("ST-12345")
    expect(result.finalUrl).toBe("https://ecard.example.edu.cn/portal/cas?ticket=ST-12345")
    await expect(result.response.text()).resolves.toBe("signed-in")

    const badCas: CasSlice = {
      acquireServiceTicket: vi.fn(async () => ({
        ticket: "ST-evil",
        redirectUrl: "https://attacker.example.com/portal?ticket=ST-evil",
      })),
    }
    await expect(
      handoffCasServiceTicket(badCas, session, {} as CookieJar, {
        serviceUrl: "https://ecard.example.edu.cn/portal/cas",
        allowlist,
      })
    ).rejects.toMatchObject({
      code: ProviderErrorCode.BACKEND_PROTOCOL_ERROR,
    })
  })
})
