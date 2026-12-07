import { createMemoryPackageBackend, PluginHost, PluginPackageStore } from "@orahako/kernel"
import { PLUGIN_API_VERSION, PLATFORM_MODULES } from "@orahako/sdk"
import { afterAll, describe, expect, it, vi } from "vitest"
import { appIdentity } from "../../../../app/composition/identity"
import { platformModules } from "../../../../app/composition/platform-modules"
import { createDefaultCompositionSource } from "../../../../app/composition/source"

const previousDeployment = vi.hoisted(() => {
  const previous = process.env.NEXT_PUBLIC_APP_DEPLOYMENT
  process.env.NEXT_PUBLIC_APP_DEPLOYMENT = "edgeone-pwa"
  return previous
})

afterAll(() => {
  if (previousDeployment === undefined) {
    delete process.env.NEXT_PUBLIC_APP_DEPLOYMENT
  } else {
    process.env.NEXT_PUBLIC_APP_DEPLOYMENT = previousDeployment
  }
})

const defaultCompositionSource = createDefaultCompositionSource({ deployment: "native" })
const { composition, plugins } = defaultCompositionSource

describe("default composition", () => {
  it("stacks platform, academic, and school rows with the default deployment config", () => {
    const ids = composition.plugins.map(({ id }) => id)
    expect([...ids].sort()).toEqual(plugins.map(({ manifest }) => manifest.id).sort())
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids[0]).toBe("orahako.runtime.slots")
    expect(ids).not.toContain("orahako.meter")
    expect(ids).toContain("ysu.provider")
    expect(ids).not.toContain("orahako.ecard")
    expect(ids).not.toContain("orahako.epay")
    expect(ids).not.toContain("orahako.activation")
    expect(PLUGIN_API_VERSION).toBe(1)
    expect(plugins.every(({ manifest }) => manifest.apiVersion === PLUGIN_API_VERSION)).toBe(true)
    expect(composition.market?.indexUrl).toBe("https://orahako.welain.com/api/plugins")
    expect(Object.keys(platformModules).sort()).toEqual([...PLATFORM_MODULES].sort())
    expect(composition.identity).toBe(appIdentity)
    expect(composition.defaults).toEqual({
      shell: "orahako.shell:default",
      landing: "overview",
      schoolId: "ysu",
    })
    expect(composition.nativeCapabilities).toEqual([
      "native.files@1",
      "native.ota@1",
      "native.webview@1",
      "native.haptics@1",
      "native.gyroscope@1",
      "native.secure-storage@1",
      "notifications.core@1",
      "background.tasks@1",
      "widgets.generic@1",
      "reminders.classes@1",
      "calendar.sync@1",
      "widgets.schedule@1",
      "widgets.exam@1",
      "native.geolocation@1",
    ])
    const configs = new Map(composition.plugins.map(({ id, config }) => [id, config]))
    expect(configs.get("orahako.runtime.session")).toEqual({ defaultSchoolId: "ysu" })
    expect(configs.get("orahako.runtime.provider")).toEqual({ defaultSchoolId: "ysu" })
    expect(configs.get("orahako.runtime.installer")).toEqual({
      marketUrl: composition.market?.indexUrl,
      appVersion: defaultCompositionSource.appVersion,
    })
    const basePath = process.env.NEXT_PUBLIC_APP_BASE_PATH ?? ""
    expect(configs.get("orahako.runtime.router")).toEqual({ basePath })
    expect(configs.get("orahako.updater")).toMatchObject({
      basePath,
      currentVersion: defaultCompositionSource.appVersion,
      manifestUrl: "https://orahako.welain.com/api/version",
    })
    expect(configs.get("orahako.runtime.navigation")).toEqual({ fallbackHref: "/" })
    expect(configs.get("orahako.analytics")).toEqual({
      endpoint: "https://api.welain.com/ciallo/app",
      appId: "orahako",
      appVersion: defaultCompositionSource.appVersion,
    })
    expect(configs.get("orahako.announcement")).toEqual({
      endpoint: "https://orahako.welain.com/api/announcement",
    })
    expect(configs.get("orahako.profile")).toMatchObject({
      appName: appIdentity.name,
      appVersion: defaultCompositionSource.appVersion,
      repoUrl: "https://github.com/Youwenqwq/orahako",
    })
    expect(configs.get("orahako.auth-ui")).toEqual({ defaultLanding: "overview" })
    expect(configs.get("orahako.schedule")).toEqual({
      calendarFeedEndpoint: "https://orahako.welain.com/api/calendar",
      shareApiEndpoint: "https://orahako.welain.com/api/share",
      shareViewerBaseUrl: "https://orahako.welain.com/share",
    })
    expect(configs.get("orahako.onboarding")).toMatchObject({
      marketUrl: composition.market?.indexUrl,
      schools: [{ id: "ysu", builtin: true }],
    })
  })

  it("installs activation only for the EdgeOne PWA deployment", () => {
    const pwaSource = createDefaultCompositionSource({ deployment: "edgeone-pwa" })
    const pwaIds = pwaSource.composition.plugins.map(({ id }) => id)
    expect(pwaIds).toContain("orahako.activation")
    expect(pwaSource.composition.plugins.find(({ id }) => id === "orahako.activation")).toEqual({
      id: "orahako.activation",
      config: { required: true },
    })
    expect(pwaSource.plugins.some(({ manifest }) => manifest.id === "orahako.activation")).toBe(
      true
    )
    expect([...pwaIds].sort()).toEqual(pwaSource.plugins.map(({ manifest }) => manifest.id).sort())
    expect(pwaIds).not.toContain("orahako.meter")

    expect(composition.plugins.some(({ id }) => id === "orahako.activation")).toBe(false)
    expect(plugins.some(({ manifest }) => manifest.id === "orahako.activation")).toBe(false)
  })

  it("boots and registers the protected YSU provider", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
    const host = new PluginHost(defaultCompositionSource, {
      platformModules,
      packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
    })

    try {
      await host.bootstrap()
      expect([...host.loadErrors]).toEqual([])
      expect(host.runtime.context.get("providers")?.listProviders()).toEqual(["demo", "ysu"])
      expect(host.runtime.get("ysu.provider")?.status).toBe("active")
      expect(host.runtime.get("orahako.meter")).toBeUndefined()
      expect(host.runtime.get("orahako.runtime.appearance")?.status).toBe("active")
      expect(host.runtime.get("orahako.runtime.gyroscope")?.status).toBe("active")
      expect(host.runtime.get("orahako.runtime.native-lifecycle")?.status).toBe("active")
      expect(host.runtime.context.get("appearance")).toBeDefined()
      expect(host.runtime.context.get("gyroscope")).toBeDefined()
      expect(host.runtime.context.get("schedule")).toBeDefined()
      expect(host.runtime.get("orahako.activation")).toBeUndefined()
      expect(() => host.disable("ysu.provider")).toThrow("protected by the active composition")
    } finally {
      host.dispose()
      vi.unstubAllGlobals()
    }
  })
})
