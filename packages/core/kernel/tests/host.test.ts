import { zipSync } from "fflate"
import { afterEach, describe, expect, it, vi } from "vitest"
import "./test-contract"
import * as SdkNamespace from "@orahako/sdk"
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type CompositionSource,
  type MarketplaceIndex,
  type PluginManifest,
  type NetworkActivitySnapshot,
  type NetworkTaskHandle,
  type PluginHttpActivityService,
  type PluginHttpService,
  type PluginNativeService,
  type PluginPackageRuntime,
  type PluginPageContribution,
  type PluginUIService,
  type PluginUIServiceSnapshot,
} from "@orahako/sdk"
import {
  beginPluginBoot,
  createMemoryPackageBackend,
  createPluginHostPreferences,
  finishPluginBoot,
  nextPluginBootState,
  PluginHost,
  PluginPackageStore,
} from "@orahako/kernel"

function makeManifest(id: string, extra: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id,
    name: id,
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    kind: "feature",
    entry: "index.js",
    ...extra,
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("PluginHost boot, bundles, and recovery", () => {
  it("boots out-of-order composition plugins (consumer listed before provider) without polling", async () => {
    const order: string[] = []

    const consumerPlugin = definePlugin({
      manifest: makeManifest("app.consumer"),
      inject: ["kernelTelemetry"],
      apply(ctx) {
        order.push(`consumer:${ctx.kernelTelemetry.endpoint}`)
      },
    })

    const providerPlugin = definePlugin({
      manifest: makeManifest("app.analytics", { kind: "runtime", provides: ["kernelTelemetry"] }),
      apply: async (ctx) => {
        await Promise.resolve()
        order.push("provider:ready")
        ctx.set("kernelTelemetry", {
          endpoint: "https://telemetry.example",
          track: async () => ({ tracked: true, reason: "sent", date: null }),
        })
      },
    })

    const source: CompositionSource = {
      appVersion: "0.17.0",
      appBuild: "build-1",
      composition: {
        id: "test.app",
        version: 1,
        defaults: {},
        plugins: [
          // Intentionally list consumer BEFORE provider!
          { id: consumerPlugin.manifest.id },
          { id: providerPlugin.manifest.id, protected: true },
        ],
      },
      plugins: [consumerPlugin, providerPlugin],
    }

    const host = new PluginHost(source, {
      platformModules: { "@orahako/sdk": SdkNamespace },
      packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
    })

    await host.bootstrap()
    expect(host.loadErrors.size).toBe(0)
    expect(host.runtime.get("app.analytics")?.status).toBe("active")
    expect(host.runtime.get("app.consumer")?.status).toBe("active")
    expect(order).toEqual(["provider:ready", "consumer:https://telemetry.example"])

    expect(() => host.disable("app.analytics")).toThrow("protected by the active composition")
    expect(() => host.suspend("app.analytics")).toThrow("protected by the active composition")
    host.dispose()
  })

  it("ignores and clears stale disabled preferences for protected plugins during bootstrap", async () => {
    const protectedPlugin = definePlugin({
      manifest: makeManifest("app.protected"),
      apply: vi.fn(),
    })

    const preferences = createPluginHostPreferences("test.prefs.protected")
    preferences.setPluginDisabled("app.protected", true)
    expect(preferences.isPluginDisabled("app.protected")).toBe(true)

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "build-protected-heal",
        composition: {
          id: "test.protected.heal",
          version: 1,
          defaults: {},
          plugins: [{ id: "app.protected", protected: true }],
        },
        plugins: [protectedPlugin],
      },
      {
        preferences,
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )

    try {
      await host.bootstrap()
      expect(host.runtime.get("app.protected")?.status).toBe("active")
      expect(preferences.isPluginDisabled("app.protected")).toBe(false)
    } finally {
      host.dispose()
    }
  })

  it("preflights and installs API v1 marketplace bundles in dependency order", async () => {
    const store = new PluginPackageStore({ backend: createMemoryPackageBackend() })
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "build-1",
        composition: {
          id: "test.market",
          version: 1,
          defaults: {},
          market: { indexUrl: "https://market.example.com/plugins.json" },
          plugins: [],
        },
        plugins: [],
      },
      {
        platformModules: { "@orahako/sdk": SdkNamespace },
        packages: store,
      }
    )

    const index: MarketplaceIndex = {
      schemaVersion: 1,
      updatedAt: "2026-11-18T00:00:00Z",
      plugins: ["ext.consumer", "ext.base", "ext.service"].map((id) => ({
        id,
        name: id,
        summary: id,
        author: "Test",
        trust: "verified",
        categories: ["feature"],
        versions: [
          {
            version: "9.0.0",
            apiVersion: 2, // Unsupported release ignored by the v1 selector.
            platforms: ["web", "android"],
            zipUrl: `/v2/${id}.zip`,
            sha256: "f".repeat(64),
            size: 50,
            publishedAt: "2026-11-01T00:00:00Z",
          },
          {
            version: "1.0.0",
            apiVersion: 1,
            platforms: ["web", "android"],
            zipUrl: `/v1/${id}.zip`,
            sha256: "a".repeat(64),
            size: 100,
            publishedAt: "2026-11-18T00:00:00Z",
            requires: id === "ext.consumer" ? { "ext.base": "^1.0.0" } : undefined,
            inject: id === "ext.consumer" ? ["kernelTelemetry"] : undefined,
            provides: id === "ext.service" ? ["kernelTelemetry"] : undefined,
          },
        ],
      })),
    }

    const consumer = index.plugins.find((plugin) => plugin.id === "ext.consumer")!
    index.plugins.push({
      ...consumer,
      id: "ext.incompatible",
      versions: consumer.versions.map((release) => ({
        ...release,
        requires: { "ext.base": "^2.0.0" },
      })),
    })

    const installedOrder: string[] = []
    vi.spyOn(host, "installFromUrl").mockImplementation(async (url, _sha, expected) => {
      expect(url).toMatch(/^https:\/\/custom\.market\.example\/v1\//)
      installedOrder.push(expected.id)
      const manifest = makeManifest(expected.id, {
        version: expected.version,
        provides: expected.id === "ext.service" ? ["kernelTelemetry"] : undefined,
      })
      host.runtime.register(
        manifest,
        (ctx) => {
          if (expected.id === "ext.service") {
            ctx.set("kernelTelemetry", {
              endpoint: null,
              track: async () => ({ tracked: false, reason: "disabled", date: null }),
            })
          }
        },
        "external"
      )
      await host.runtime.startAndWait(expected.id)
      return manifest
    })

    await expect(
      host.applyPluginBundle(
        ["ext.incompatible"],
        index,
        "https://custom.market.example/plugins.json"
      )
    ).rejects.toThrow("Plugin dependency ext.base@1.0.0 does not satisfy ^2.0.0")
    expect(installedOrder).toEqual([])

    await host.applyPluginBundle(
      ["ext.consumer"],
      index,
      "https://custom.market.example/plugins.json"
    )
    expect(installedOrder).toEqual(["ext.base", "ext.service", "ext.consumer"])
    host.dispose()
  })

  it("verifies SHA-256 hashes on install and enters safe mode after repeated boot crashes", async () => {
    const encoder = new TextEncoder()
    const zipBytes = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.demo",
          name: "Demo",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
        })
      ),
      "index.js": encoder.encode("export default { apply() {} }\n"),
    })
    const validHash = await sha256Hex(zipBytes)

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b1",
        composition: { id: "test.sha", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      {
        platformModules: {},
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )

    await expect(host.install(zipBytes, "0".repeat(64))).rejects.toThrow("SHA-256 mismatch")
    expect(validHash).toHaveLength(64)
    host.dispose()

    // Crash recovery state transitions
    const first = nextPluginBootState(undefined, "build-x")
    expect(first).toEqual({ phase: "starting", build: "build-x", crashStreak: 0, safeMode: false })
    const second = nextPluginBootState(first, "build-x")
    expect(second.crashStreak).toBe(1)
    expect(second.safeMode).toBe(false)
    const third = nextPluginBootState(second, "build-x")
    expect(third.crashStreak).toBe(2)
    expect(third.safeMode).toBe(true)

    // New build resets crash streak
    expect(nextPluginBootState(third, "build-y").safeMode).toBe(false)
    expect(typeof beginPluginBoot).toBe("function")
    expect(typeof finishPluginBoot).toBe("function")
  })

  it("injects and cleans up external plugin <style> elements and rolls back failed updates", async () => {
    const appended: Array<{
      dataset: Record<string, string>
      textContent: string
      removed: boolean
      remove(): void
    }> = []
    vi.stubGlobal("document", {
      head: {
        append(el: (typeof appended)[number]) {
          appended.push(el)
        },
      },
      createElement(_tag: string) {
        const el = {
          dataset: {} as Record<string, string>,
          textContent: "",
          removed: false,
          remove() {
            el.removed = true
          },
        }
        return el
      },
    })

    let blobCounter = 0
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      const code = blob instanceof Blob ? "export default { apply() {} }" : ""
      return `data:text/javascript;base64,${btoa(code)}#${++blobCounter}`
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})

    const encoder = new TextEncoder()
    const goodZip = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.styled",
          name: "Styled",
          version: "1.0.0",
          apiVersion: 1,
          kind: "theme",
          entry: "index.js",
          styles: ["theme.css"],
        })
      ),
      "index.js": encoder.encode("export default { apply() {} }\n"),
      "theme.css": encoder.encode(":root { --accent: lime; }"),
    })
    const goodHash = await sha256Hex(goodZip)

    const store = new PluginPackageStore({ backend: createMemoryPackageBackend() })
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b1",
        composition: { id: "test.styles", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      { platformModules: {}, packages: store }
    )

    const manifest = await host.install(goodZip, goodHash)
    expect(manifest.version).toBe("1.0.0")
    expect(appended).toHaveLength(1)
    expect(appended[0]?.textContent).toBe(":root { --accent: lime; }")
    expect(appended[0]?.removed).toBe(false)

    host.suspend("ext.styled")
    expect(appended[0]?.removed).toBe(true)

    await host.enable("ext.styled")
    expect(appended).toHaveLength(2)
    expect(appended[1]?.removed).toBe(false)

    // Failing update rolls back to 1.0.0
    vi.spyOn(URL, "createObjectURL").mockImplementationOnce(() => {
      return `data:text/javascript;base64,${btoa(
        `export default { apply() { throw new Error("broken v2.0.0") } }`
      )}`
    })
    const badZip = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.styled",
          name: "Styled",
          version: "2.0.0",
          apiVersion: 1,
          kind: "theme",
          entry: "index.js",
          styles: ["theme.css"],
        })
      ),
      "index.js": encoder.encode(`export default { apply() { throw new Error("broken") } }\n`),
      "theme.css": encoder.encode(":root { --accent: red; }"),
    })
    await expect(host.install(badZip)).rejects.toThrow("broken v2.0.0")
    expect((await store.read("ext.styled"))?.manifest.version).toBe("1.0.0")
    expect(host.runtime.get("ext.styled")?.status).toBe("active")

    await host.uninstall("ext.styled")
    expect(await store.read("ext.styled")).toBeUndefined()
    host.dispose()
  })

  it("exposes sideload, uninstall, listInstalled, metadata, loadErrors, shell selection, and safeMode on packageRuntime", async () => {
    let blobCounter = 0
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      const code = blob instanceof Blob ? "export default { apply() {} }" : ""
      return `data:text/javascript;base64,${btoa(code)}#pkg-${++blobCounter}`
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})

    const encoder = new TextEncoder()
    const sideloadZip = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.sideloaded",
          name: "Sideloaded",
          version: "1.2.3",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
        })
      ),
      "index.js": encoder.encode("export default { apply() {} }\n"),
    })

    let packageRuntime!: PluginPackageRuntime
    const probePlugin = definePlugin({
      manifest: makeManifest("app.probe"),
      inject: ["packageRuntime"],
      apply(ctx) {
        packageRuntime = ctx.packageRuntime
      },
    })

    const store = new PluginPackageStore({ backend: createMemoryPackageBackend() })
    const host = new PluginHost(
      {
        appVersion: "0.17.5",
        appBuild: "b-runtime",
        composition: {
          id: "test.pkg-runtime",
          version: 1,
          defaults: { shell: "orahako.shell:default" },
          market: { indexUrl: "https://market.example.com/index.json" },
          plugins: [{ id: probePlugin.manifest.id }],
        },
        plugins: [probePlugin],
      },
      {
        platformModules: { "@orahako/sdk": SdkNamespace },
        packages: store,
      }
    )

    await host.bootstrap()
    expect(packageRuntime.appVersion?.()).toBe("0.17.5")
    expect(packageRuntime.marketUrl?.()).toBe("https://market.example.com/index.json")
    expect(packageRuntime.safeMode?.()).toBe(false)
    expect(packageRuntime.getActiveShell?.()).toBeUndefined()

    packageRuntime.setActiveShell?.("ext.sideloaded:alt")
    expect(packageRuntime.getActiveShell?.()).toBe("ext.sideloaded:alt")

    const manifest = await packageRuntime.installPackage!(sideloadZip)
    expect(manifest).toMatchObject({ id: "ext.sideloaded", version: "1.2.3" })
    const installed = await packageRuntime.listInstalled!()
    expect(installed).toHaveLength(1)
    expect(installed[0]?.manifest.id).toBe("ext.sideloaded")

    // Failing sideload populates loadErrors()
    vi.spyOn(URL, "createObjectURL").mockImplementationOnce(() => {
      return `data:text/javascript;base64,${btoa(
        `export default { apply() { throw new Error("sideload crash") } }`
      )}`
    })
    const brokenZip = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.broken",
          name: "Broken",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
        })
      ),
      "index.js": encoder.encode(`export default { apply() { throw new Error("crash") } }\n`),
    })
    await expect(packageRuntime.installPackage!(brokenZip)).rejects.toThrow("sideload crash")
    expect(packageRuntime.loadErrors?.().get("ext.broken")).toContain("sideload crash")

    // Uninstalling ext.sideloaded resets activeShell belonging to it
    await packageRuntime.uninstall!("ext.sideloaded")
    expect(await packageRuntime.listInstalled!()).toHaveLength(0)
    expect(packageRuntime.getActiveShell?.()).toBeUndefined()

    host.dispose()
  })

  it("rejects shadowing installs before writing storage and keeps the builtin registration", async () => {
    const encoder = new TextEncoder()
    const store = new PluginPackageStore({ backend: createMemoryPackageBackend() })
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-shadow",
        composition: { id: "test.shadow", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      { platformModules: {}, packages: store }
    )

    const shadowZip = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.shadow",
          name: "Shadow",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
        })
      ),
      "index.js": encoder.encode("export default { apply() {} }\n"),
    })

    host.runtime.register(makeManifest("ext.shadow"), () => {}, "builtin")
    host.runtime.start("ext.shadow")

    await expect(host.install(shadowZip)).rejects.toThrow(
      "External plugin cannot shadow a composition module: ext.shadow"
    )
    expect(host.runtime.get("ext.shadow")?.source).toBe("builtin")
    expect(await store.read("ext.shadow")).toBeUndefined()
    expect(await store.list()).toHaveLength(0)
    host.dispose()
  })

  it("reports plugin download progress as an activity task and single-flights the same plugin", async () => {
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 200, headers: { "content-length": "4" } }))
    )

    // Minimal sink shaped like the SDK contract: the kernel depends on that
    // contract only, never on the HTTP runtime implementation.
    const tasks: Array<{
      label: string
      total: number
      done: number
      failed: number
      bytes?: [number, number | undefined]
    }> = []
    const snapshot: NetworkActivitySnapshot = {
      active: [],
      history: [],
      session: null,
      tasks: [],
      revision: 0,
    }
    const activity: PluginHttpActivityService = {
      state: { getSnapshot: () => snapshot, subscribe: () => () => {} },
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      beginRequest: () => () => {},
      reportTask: () => {},
      registerLabeler: () => () => {},
      registerClassifier: () => () => {},
      beginTask: (spec) => {
        const record: (typeof tasks)[number] = {
          label: spec.label,
          total: spec.total,
          done: 0,
          failed: 0,
        }
        tasks.push(record)
        const handle: NetworkTaskHandle = {
          id: tasks.length,
          report: (outcome = "ok") => {
            if (outcome === "ok") record.done += 1
            else record.failed += 1
          },
          reportBytes: (received, total) => void (record.bytes = [received, total]),
          cancel: () => {},
        }
        return handle
      },
    }

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-stream",
        composition: { id: "test.stream", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      {
        platformModules: {},
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )
    host.runtime.context.set("http", { activity } as PluginHttpService)
    const installSpy = vi
      .spyOn(host, "install")
      .mockResolvedValue(makeManifest("ext.stream", { version: "1.0.0" }))

    const expected = { id: "ext.stream", version: "1.0.0", label: "流式插件" }
    const url = "https://market.example.com/ext.stream.zip"
    await Promise.all([
      host.installFromUrl(url, "a".repeat(64), expected),
      host.installFromUrl(url, "a".repeat(64), expected),
    ])

    // One flight, one task named after the plugin, bytes observed, settled ok.
    expect(installSpy).toHaveBeenCalledTimes(1)
    expect(tasks).toEqual([{ label: "流式插件", total: 1, done: 1, failed: 0, bytes: [4, 4] }])
    host.dispose()
  })

  it("settles the download task as failed when the plugin zip is rejected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 }))
    )
    const tasks: Array<{ label: string; done: number; failed: number }> = []
    const activity = {
      beginTask: (spec: { label: string }) => {
        const record = { label: spec.label, done: 0, failed: 0 }
        tasks.push(record)
        return {
          id: tasks.length,
          report: (outcome?: string) => void (outcome === "ok" ? record.done++ : record.failed++),
          reportBytes: () => {},
        }
      },
    }
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-stream-fail",
        composition: { id: "test.stream-fail", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      {
        platformModules: {},
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )
    host.runtime.context.set("http", { activity } as unknown as PluginHttpService)
    vi.spyOn(host, "install").mockRejectedValue(new Error("bad zip"))

    await expect(
      host.installFromUrl("https://market.example.com/bad.zip", "a".repeat(64), {
        id: "ext.bad",
        version: "1.0.0",
      })
    ).rejects.toThrow("bad zip")
    // No label given → the plugin id is used; the task settles as failed.
    expect(tasks).toEqual([{ label: "ext.bad", done: 0, failed: 1 }])
    host.dispose()
  })

  it("rejects installs whose minAppVersion is newer than the running app", async () => {
    const encoder = new TextEncoder()
    const store = new PluginPackageStore({ backend: createMemoryPackageBackend() })
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-min-app",
        composition: { id: "test.min-app", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      { platformModules: {}, packages: store }
    )

    const futureZip = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.future",
          name: "Future",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
          minAppVersion: "9.0.0",
        })
      ),
      "index.js": encoder.encode("export default { apply() {} }\n"),
    })

    await expect(host.install(futureZip)).rejects.toThrow("requires app 9.0.0 or newer")
    expect(await store.read("ext.future")).toBeUndefined()
    host.dispose()
  })

  it("records stale installed manifests per plugin without blocking valid packages", async () => {
    let blobCounter = 0
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      const code = blob instanceof Blob ? "export default { apply() {} }" : ""
      return `data:text/javascript;base64,${btoa(code)}#stale-${++blobCounter}`
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})

    const encoder = new TextEncoder()
    const backend = createMemoryPackageBackend()
    const store = new PluginPackageStore({ backend })
    const validZip = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.valid",
          name: "ext.valid",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
        })
      ),
      "index.js": encoder.encode("export default { apply() {} }\n"),
    })
    await store.install(validZip)

    const files = [{ path: "index.js", data: encoder.encode("export default { apply() {} }\n") }]
    await backend.put({
      manifest: { ...makeManifest("ext.stale"), apiVersion: 2 },
      files,
      installedAt: 1,
    })
    await backend.put({
      manifest: makeManifest("ext.newer", { minAppVersion: "9.0.0" }),
      files,
      installedAt: 2,
    })

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-stale",
        composition: { id: "test.stale", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      {
        platformModules: { "@orahako/sdk": SdkNamespace },
        packages: store,
      }
    )

    await host.bootstrap()
    expect(host.loadErrors.get("ext.stale")).toContain("apiVersion must be 1")
    expect(host.loadErrors.get("ext.newer")).toContain("requires app 9.0.0")
    expect(host.loadErrors.get("ext.valid")).toBeUndefined()
    expect(host.runtime.get("ext.valid")?.status).toBe("active")
    expect(host.runtime.get("ext.stale")).toBeUndefined()
    host.dispose()
  })

  it("bounds async composition startup and ignores late apply side effects", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const slowPlugin = definePlugin({
      manifest: makeManifest("app.slow", { kind: "runtime", provides: ["kernelTelemetry"] }),
      apply: async (ctx) => {
        await gate
        ctx.set("kernelTelemetry", {
          endpoint: null,
          track: async () => ({ tracked: false, reason: "disabled", date: null }),
        })
      },
    })

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-slow",
        composition: {
          id: "test.slow",
          version: 1,
          defaults: {},
          plugins: [{ id: slowPlugin.manifest.id }],
        },
        plugins: [slowPlugin],
      },
      {
        platformModules: { "@orahako/sdk": SdkNamespace },
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
        pluginStartTimeoutMs: 10,
      }
    )

    await host.bootstrap()
    expect(host.loadErrors.get("app.slow")).toContain("startup timed out")
    expect(host.runtime.get("app.slow")?.status).toBe("failed")

    release()
    await host.runtime.flush()
    expect(host.runtime.context.get("kernelTelemetry")).toBeUndefined()
    expect(host.runtime.get("app.slow")?.status).toBe("failed")
    host.dispose()
  })

  it("records native capability failures in safe mode but still fails a normal boot", async () => {
    const storage = new Map<string, string>([
      [
        "orahako-plugin-recovery",
        JSON.stringify({
          phase: "starting",
          build: "safe-build",
          crashStreak: 2,
          safeMode: false,
        }),
      ],
    ])
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, String(value)),
      removeItem: (key: string) => void storage.delete(key),
    })

    const native = {
      isNative: true,
      capabilities: { list: () => [] },
    } as unknown as PluginNativeService
    const source: CompositionSource = {
      appVersion: "0.17.0",
      appBuild: "safe-build",
      composition: {
        id: "test.safe-mode",
        version: 1,
        defaults: {},
        nativeCapabilities: ["widgets.schedule@1"],
        plugins: [],
      },
      plugins: [],
    }

    const safeHost = new PluginHost(source, { platformModules: {} })
    safeHost.runtime.context.set("native", native)
    await safeHost.bootstrap()
    expect(safeHost.recovery?.safeMode).toBe(true)
    expect(safeHost.bootstrapError).toContain("not implemented")
    expect(safeHost.runtime.context.get("pluginManager")).toBeDefined()
    safeHost.dispose()

    vi.unstubAllGlobals()
    const normalHost = new PluginHost(source, { platformModules: {} })
    normalHost.runtime.context.set("native", native)
    await expect(normalHost.bootstrap()).rejects.toThrow(
      "Composition native capabilities are not implemented"
    )
    normalHost.dispose()
  })

  it("publishes shared preference snapshots only for shell, theme, and startup writes", () => {
    const storage = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, String(value)),
      removeItem: (key: string) => void storage.delete(key),
    })

    const preferences = createPluginHostPreferences("test-preferences")
    expect(preferences.state.getSnapshot()).toEqual({})
    const listener = vi.fn()
    const unsubscribe = preferences.state.subscribe(listener)

    preferences.setActiveShell("app.shell:default")
    expect(preferences.state.getSnapshot()).toEqual({ activeShell: "app.shell:default" })
    preferences.setActiveTheme("app.theme:dark")
    expect(preferences.state.getSnapshot()).toEqual({
      activeShell: "app.shell:default",
      activeTheme: "app.theme:dark",
    })
    preferences.setStartupPage("overview")
    expect(preferences.state.getSnapshot()).toEqual({
      activeShell: "app.shell:default",
      activeTheme: "app.theme:dark",
      startupPage: "overview",
    })
    expect(listener).toHaveBeenCalledTimes(3)

    preferences.setPluginDisabled("ext.demo", true)
    expect(listener).toHaveBeenCalledTimes(3)
    expect(preferences.state.getSnapshot()).toEqual({
      activeShell: "app.shell:default",
      activeTheme: "app.theme:dark",
      startupPage: "overview",
    })
    expect(preferences.getActiveTheme()).toBe("app.theme:dark")
    expect(preferences.getStartupPage()).toBe("overview")
    expect(JSON.parse(storage.get("test-preferences")!)).toEqual({
      disabledPluginIds: ["ext.demo"],
      activeShell: "app.shell:default",
      activeTheme: "app.theme:dark",
      startupPage: "overview",
    })
    unsubscribe()
  })

  it("keeps in-memory preferences authoritative when setItem fails but getItem returns stale data", () => {
    const stale = {
      disabledPluginIds: ["ext.stale"],
      activeTheme: "app.theme:light",
    }
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => (key === "test-preferences-lossy" ? JSON.stringify(stale) : null),
      setItem: () => {
        throw new Error("quota exceeded")
      },
      removeItem: () => {},
    })

    const preferences = createPluginHostPreferences("test-preferences-lossy")
    expect(preferences.isPluginDisabled("ext.stale")).toBe(true)
    expect(preferences.getActiveTheme()).toBe("app.theme:light")

    preferences.setPluginDisabled("ext.new", true)
    preferences.setActiveTheme("app.theme:dark")

    // getItem still reports the old JSON, but reads must observe the writes.
    expect(preferences.isPluginDisabled("ext.stale")).toBe(true)
    expect(preferences.isPluginDisabled("ext.new")).toBe(true)
    expect(preferences.getActiveTheme()).toBe("app.theme:dark")
    expect(preferences.state.getSnapshot()).toEqual({ activeTheme: "app.theme:dark" })
  })

  it("exposes the preference source through packageRuntime", () => {
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-preferences",
        composition: {
          id: "test.preferences",
          version: 1,
          defaults: { landing: "overview", shell: "app.shell:default" },
          plugins: [],
        },
        plugins: [],
      },
      { platformModules: {} }
    )
    const packageRuntime = host.runtime.context.get("packageRuntime")!
    expect(packageRuntime.preferenceState).toBe(host.preferences.state)
    expect(packageRuntime.defaultLanding?.()).toBe("overview")
    expect(packageRuntime.defaultShell?.()).toBe("app.shell:default")

    packageRuntime.setActiveTheme?.("app.theme:dark")
    packageRuntime.setStartupPage?.("overview")
    expect(host.preferences.getActiveTheme()).toBe("app.theme:dark")
    expect(host.preferences.getStartupPage()).toBe("overview")
    expect(packageRuntime.preferenceState?.getSnapshot()).toEqual({
      activeTheme: "app.theme:dark",
      startupPage: "overview",
    })
    host.dispose()
  })

  it("awaits runtime cleanup before revoking module URLs and closing the package store", async () => {
    const events: string[] = []
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const cleanupPlugin = definePlugin({
      manifest: makeManifest("app.cleanup"),
      apply(ctx) {
        ctx.effect(() => async () => {
          events.push("cleanup:start")
          await gate
          events.push("cleanup:end")
        })
      },
    })

    let urlCounter = 0
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      const code = blob instanceof Blob ? "export default { apply() {} }" : ""
      return `data:text/javascript;base64,${btoa(code)}#dispose-${++urlCounter}`
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      events.push(`revoke:${url}`)
    })

    const backend = createMemoryPackageBackend()
    const closeBackend = backend.close.bind(backend)
    backend.close = () => {
      events.push("store:close")
      closeBackend()
    }

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-dispose",
        composition: {
          id: "test.dispose",
          version: 1,
          defaults: {},
          plugins: [{ id: cleanupPlugin.manifest.id }],
        },
        plugins: [cleanupPlugin],
      },
      {
        platformModules: { "@orahako/sdk": SdkNamespace },
        packages: new PluginPackageStore({ backend }),
      }
    )
    await host.bootstrap()

    const encoder = new TextEncoder()
    const zipBytes = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.dispose",
          name: "Dispose",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
        })
      ),
      "index.js": encoder.encode("export default { apply() {} }\n"),
    })
    await host.install(zipBytes)

    const disposal = host.dispose()
    await Promise.resolve()
    expect(events).toEqual(["cleanup:start"])

    release()
    await disposal
    expect(events.slice(0, 2)).toEqual(["cleanup:start", "cleanup:end"])
    const revocations = events.filter((event) => event.startsWith("revoke:"))
    expect(revocations).toHaveLength(2)
    expect(events.at(-1)).toBe("store:close")
    expect(events.indexOf("cleanup:end")).toBeLessThan(events.indexOf(revocations[0]!))
  })

  it("clears a disabled plugin's active Shell and theme while preserving unrelated preferences", async () => {
    const appearancePlugin = definePlugin({
      manifest: makeManifest("app.appearance"),
      apply() {},
    })
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-disable-appearance",
        composition: {
          id: "test.disable-appearance",
          version: 1,
          defaults: {},
          plugins: [{ id: appearancePlugin.manifest.id }],
        },
        plugins: [appearancePlugin],
      },
      { platformModules: {} }
    )
    await host.bootstrap()
    host.preferences.setActiveShell("app.appearance:expressive")
    host.preferences.setActiveTheme("app.appearance:expressive")
    host.preferences.setStartupPage("overview")

    host.disable(appearancePlugin.manifest.id)

    expect(host.preferences.getActiveShell()).toBeUndefined()
    expect(host.preferences.getActiveTheme()).toBeUndefined()
    expect(host.preferences.getStartupPage()).toBe("overview")
    expect(host.preferences.state.getSnapshot()).toEqual({ startupPage: "overview" })
    await host.dispose()
  })

  it("reconciles persisted appearance preferences owned by disabled plugins during boot", async () => {
    const preferences = createPluginHostPreferences("test-disabled-appearance-boot")
    preferences.setPluginDisabled("ext.appearance", true)
    preferences.setActiveShell("ext.appearance:expressive")
    preferences.setActiveTheme("ext.appearance:expressive")
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-disabled-appearance-boot",
        composition: {
          id: "test.disabled-appearance-boot",
          version: 1,
          defaults: {},
          plugins: [],
        },
        plugins: [],
      },
      { platformModules: {}, preferences }
    )

    await host.bootstrap()

    expect(preferences.getActiveShell()).toBeUndefined()
    expect(preferences.getActiveTheme()).toBeUndefined()
    expect(preferences.state.getSnapshot()).toEqual({})
    await host.dispose()
  })

  it("clears uninstalled plugin theme and startup routes without touching the active shell", async () => {
    let urlCounter = 0
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      const code =
        blob instanceof Blob
          ? "export default { apply(ctx) { ctx.ui.registerPage({ id: 'settings', route: 'ext-preferences' }, () => null) } }"
          : ""
      return `data:text/javascript;base64,${btoa(code)}#preferences-${++urlCounter}`
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})

    const pages: PluginPageContribution[] = []
    const snapshot = (): PluginUIServiceSnapshot => ({
      pages,
      navigation: [],
      themes: [],
      shells: [],
    })
    const subscribe = () => () => {}
    // Test double: uninstall only reads the page snapshot.
    const uiService = {
      state: { getSnapshot: snapshot, subscribe },
      getSnapshot: snapshot,
      subscribe,
      findPage: (pluginId: string, pageId: string) =>
        pages.find((page) => page.pluginId === pluginId && page.id === pageId),
      registerPage(spec: { id: string; route?: string }) {
        const page: PluginPageContribution = {
          id: spec.id,
          pluginId: "ext.preferences",
          ...(spec.route !== undefined ? { route: spec.route } : {}),
          component: () => null,
          generation: pages.length + 1,
        }
        pages.push(page)
        return () => {
          const index = pages.indexOf(page)
          if (index >= 0) pages.splice(index, 1)
        }
      },
      registerNavigation: () => () => {},
      registerTheme: () => () => {},
      registerShell: () => () => {},
    } as unknown as PluginUIService

    const uiPlugin = definePlugin({
      manifest: makeManifest("app.ui", { kind: "runtime", provides: ["ui"] }),
      apply(ctx) {
        ctx.set("ui", uiService)
      },
    })

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-preferences-cleanup",
        composition: {
          id: "test.preferences-cleanup",
          version: 1,
          defaults: {},
          plugins: [{ id: uiPlugin.manifest.id }],
        },
        plugins: [uiPlugin],
      },
      {
        platformModules: {},
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )
    await host.bootstrap()

    const encoder = new TextEncoder()
    const zipBytes = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.preferences",
          name: "Preferences",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
          inject: ["ui"],
        })
      ),
      "index.js": encoder.encode(
        "export default { apply(ctx) { ctx.ui.registerPage({ id: 'settings', route: 'ext-preferences' }, () => null) } }\n"
      ),
    })
    await host.install(zipBytes)
    expect(pages).toHaveLength(1)

    host.preferences.setActiveShell("app.shell:default")
    host.preferences.setActiveTheme("ext.preferences:sakura")
    host.preferences.setStartupPage("ext-preferences")

    await host.uninstall("ext.preferences")
    expect(host.preferences.getActiveTheme()).toBeUndefined()
    expect(host.preferences.getStartupPage()).toBeUndefined()
    expect(host.preferences.getActiveShell()).toBe("app.shell:default")
    await host.dispose()
  })

  it("waits for plugin cleanup before revoking external module URLs on uninstall", async () => {
    const events: string[] = []
    const cleanupStarted = Promise.withResolvers<void>()
    const cleanupGate = Promise.withResolvers<void>()
    const hostGlobal = globalThis as unknown as {
      __kernelUninstallCleanup?: () => Promise<void>
    }
    hostGlobal.__kernelUninstallCleanup = async () => {
      events.push("cleanup:start")
      cleanupStarted.resolve()
      await cleanupGate.promise
      events.push("cleanup:end")
    }

    const pluginCode = [
      "export default {",
      "  apply(ctx) {",
      "    ctx.effect(() => async () => { await globalThis.__kernelUninstallCleanup() })",
      "  },",
      "}",
    ].join("\n")
    let urlCounter = 0
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      void blob
      return `data:text/javascript;base64,${btoa(pluginCode)}#uninstall-${++urlCounter}`
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      events.push(`revoke:${url}`)
    })

    const encoder = new TextEncoder()
    const zipBytes = zipSync({
      "manifest.json": encoder.encode(
        JSON.stringify({
          id: "ext.uninstall-cleanup",
          name: "Uninstall cleanup",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
        })
      ),
      "index.js": encoder.encode(pluginCode),
    })
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-uninstall-cleanup",
        composition: { id: "test.uninstall-cleanup", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      {
        platformModules: {},
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )
    await host.install(zipBytes)
    expect(events).toEqual([])

    let uninstalled = false
    const uninstall = host.uninstall("ext.uninstall-cleanup").then(() => {
      uninstalled = true
    })
    await cleanupStarted.promise
    expect(events).toEqual(["cleanup:start"])
    expect(uninstalled).toBe(false)

    cleanupGate.resolve()
    await uninstall
    expect(events.slice(0, 2)).toEqual(["cleanup:start", "cleanup:end"])
    expect(events[2]?.startsWith("revoke:")).toBe(true)
    delete hostGlobal.__kernelUninstallCleanup
    await host.dispose()
  })

  it("uses pluginStartTimeoutMs for enable and bounds disposal for a never-settling apply", async () => {
    const gate = Promise.withResolvers<void>()
    const hanging = definePlugin({
      manifest: makeManifest("app.enable-timeout"),
      apply: async () => {
        await gate.promise
      },
    })
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-enable-timeout",
        composition: {
          id: "test.enable-timeout",
          version: 1,
          defaults: {},
          plugins: [{ id: hanging.manifest.id }],
        },
        plugins: [hanging],
      },
      {
        platformModules: {},
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
        pluginStartTimeoutMs: 10,
      }
    )
    await host.bootstrap()
    expect(host.loadErrors.get(hanging.manifest.id)).toContain("startup timed out")

    // enable must honour the host's configured startup bound instead of the
    // runtime's 10s default.
    await expect(host.enable(hanging.manifest.id)).rejects.toThrow("Plugin startup timed out")
    expect(host.runtime.get(hanging.manifest.id)?.status).toBe("failed")

    // The abandoned apply must not keep host disposal waiting forever.
    await host.dispose()
    expect(host.runtime.get(hanging.manifest.id)).toBeUndefined()
    gate.resolve()
  })

  it("boots cleanly without loadErrors when an async root service unblocks an optional provider and consumer together", async () => {
    const observed: Array<string | undefined> = []

    const asyncRoot = definePlugin({
      manifest: makeManifest("app.async-root", { kind: "runtime", provides: ["native"] }),
      async apply(ctx) {
        await Promise.resolve()
        ctx.set("native", {
          isNative: true,
          capabilities: { list: () => [] },
        } as unknown as PluginNativeService)
      },
    })

    const optionalProvider = definePlugin({
      manifest: makeManifest("app.optional-provider", {
        kind: "feature",
        inject: ["native"],
        provides: ["kernelTelemetry"],
      }),
      inject: ["native"] as const,
      apply(ctx) {
        ctx.set("kernelTelemetry", {
          endpoint: "https://telemetry.example",
          track: async () => ({ tracked: false, reason: "disabled", date: null }),
        })
      },
    })

    const consumer = definePlugin({
      manifest: makeManifest("app.optional-consumer", {
        kind: "feature",
        inject: ["native"],
      }),
      inject: ["native"] as const,
      optionalInject: ["kernelTelemetry"] as const,
      apply(ctx) {
        observed.push(ctx.kernelTelemetry?.endpoint ?? undefined)
      },
    })

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-async-optional",
        composition: {
          id: "test.async-optional",
          version: 1,
          defaults: {},
          plugins: [
            { id: asyncRoot.manifest.id, protected: true },
            { id: optionalProvider.manifest.id },
            { id: consumer.manifest.id },
          ],
        },
        plugins: [asyncRoot, optionalProvider, consumer],
      },
      {
        platformModules: { "@orahako/sdk": SdkNamespace },
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )

    try {
      await host.bootstrap()
      expect([...host.loadErrors]).toEqual([])
      expect(host.runtime.get(asyncRoot.manifest.id)?.status).toBe("active")
      expect(host.runtime.get(optionalProvider.manifest.id)?.status).toBe("active")
      expect(host.runtime.get(consumer.manifest.id)?.status).toBe("active")
      expect(observed).toEqual(["https://telemetry.example"])
    } finally {
      await host.dispose()
    }
  })

  it("retries platform module loading after a transient rejection", async () => {
    const loadPlatformModules = vi
      .fn<() => Promise<Readonly<Record<string, object>>>>()
      .mockRejectedValueOnce(new Error("temporary module failure"))
      .mockResolvedValueOnce({})
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-module-retry",
        composition: { id: "test.module-retry", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      {
        loadPlatformModules,
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )
    const resolveModules = (Reflect.get(host, "resolveHostModules") as () => Promise<unknown>).bind(
      host
    )

    try {
      await expect(resolveModules()).rejects.toThrow("temporary module failure")
      await expect(resolveModules()).resolves.toBeDefined()
      expect(loadPlatformModules).toHaveBeenCalledTimes(2)
    } finally {
      await host.dispose()
    }
  })

  it("does not publish late platform modules after host disposal", async () => {
    const loaded = Promise.withResolvers<Readonly<Record<string, object>>>()
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-module-dispose",
        composition: { id: "test.module-dispose", version: 1, defaults: {}, plugins: [] },
        plugins: [],
      },
      {
        loadPlatformModules: () => loaded.promise,
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )
    const resolveModules = (Reflect.get(host, "resolveHostModules") as () => Promise<unknown>).bind(
      host
    )
    const pending = resolveModules()
    const disposal = host.dispose()
    loaded.resolve({})

    await expect(pending).rejects.toThrow("Plugin host has been disposed")
    await disposal
    expect(Reflect.get(host, "hostModules")).toBeUndefined()
  })

  it("coalesces UI notifications until every asynchronous plugin in a mount group finishes", async () => {
    const pages: string[] = []
    let batchDepth = 0
    let batchDirty = false
    let notifications = 0
    const publish = () => {
      if (batchDepth > 0) batchDirty = true
      else notifications += 1
    }
    const uiRegistry = {
      beginBatch() {
        batchDepth += 1
        let ended = false
        return () => {
          if (ended) return
          ended = true
          batchDepth -= 1
          if (batchDepth === 0 && batchDirty) {
            batchDirty = false
            notifications += 1
          }
        }
      },
      [SdkNamespace.PLUGIN_SERVICE_SCOPE]: (_ctx: unknown, manifest: PluginManifest) => ({
        registerPage: (spec: { id: string }) => {
          pages.push(`${manifest.id}:${spec.id}`)
          publish()
          return () => {}
        },
        registerNavigation: () => () => {},
        registerTheme: () => () => {},
        registerShell: () => () => {},
      }),
    }
    const uiPlugin = definePlugin({
      manifest: makeManifest("test.ui", { kind: "runtime", provides: ["ui"] }),
      apply(ctx) {
        ctx.set("ui", uiRegistry as never)
      },
    })
    const asyncPage = (id: string) =>
      definePlugin({
        manifest: makeManifest(id, { inject: ["ui"] }),
        inject: ["ui"] as const,
        async apply(ctx) {
          await Promise.resolve()
          await Promise.resolve()
          ctx.ui.registerPage({ id: "index", route: id }, () => null)
        },
      })
    const first = asyncPage("test.async-first")
    const second = asyncPage("test.async-second")
    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-async-batch",
        composition: {
          id: "test.async-batch",
          version: 1,
          defaults: {},
          plugins: [
            { id: uiPlugin.manifest.id, protected: true },
            { id: first.manifest.id },
            { id: second.manifest.id },
          ],
        },
        plugins: [uiPlugin, first, second],
      },
      {
        platformModules: {},
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )

    try {
      await host.bootstrap()
      expect(pages).toHaveLength(2)
      expect(batchDepth).toBe(0)
      expect(notifications).toBe(1)
    } finally {
      await host.dispose()
    }
  })

  it("registers static pages/nav for defineLazyPlugin without loading chunks until activatePlugin, and defers loadPlatformModules", async () => {
    let chunkLoaded = 0
    let realApplied = 0
    let platformLoaded = 0

    const uiPlugin = definePlugin({
      manifest: makeManifest("app.ui", { kind: "runtime", provides: ["ui"] }),
      apply(ctx) {
        const pages = new Map<
          string,
          { id: string; pluginId: string; route?: string; component: unknown }
        >()
        const navs = new Map<string, { id: string; pluginId: string; page: string }>()
        const registry = {
          [SdkNamespace.PLUGIN_SERVICE_SCOPE]: (
            c: SdkNamespace.Context,
            m: SdkNamespace.PluginManifest
          ) => ({
            state: SdkNamespace.createObservableSource({
              pages: [],
              navigation: [],
              themes: [],
              shells: [],
            }),
            getSnapshot: () => ({
              pages: Array.from(pages.values()),
              navigation: Array.from(navs.values()),
              themes: [],
              shells: [],
            }),
            subscribe: () => () => {},
            registerPage: (spec: { id: string; route?: string }, comp: unknown) =>
              SdkNamespace.trackPluginRegistration(c, () => {
                const key = `${m.id}:${spec.id}`
                pages.set(key, { id: spec.id, pluginId: m.id, route: spec.route, component: comp })
                return () => pages.delete(key)
              }),
            registerNavigation: (spec: { id: string; page: string }) =>
              SdkNamespace.trackPluginRegistration(c, () => {
                const key = `${m.id}:${spec.id}`
                navs.set(key, { id: spec.id, pluginId: m.id, page: spec.page })
                return () => navs.delete(key)
              }),
            registerTheme: () => () => {},
            registerShell: () => () => {},
          }),
          getSnapshot: () => ({
            pages: Array.from(pages.values()),
            navigation: Array.from(navs.values()),
            themes: [],
            shells: [],
          }),
        }
        ctx.set("ui", registry as never)
      },
    })

    const realFeature = definePlugin({
      manifest: makeManifest("app.lazy-feature", { inject: ["ui"] }),
      inject: ["ui"] as const,
      apply(ctx) {
        realApplied += 1
        ctx.ui.registerPage({ id: "index", route: "lazy-feature" }, () => "REAL_PAGE")
        ctx.ui.registerNavigation({
          id: "lazy-feature",
          page: "index",
          title: "Lazy",
          icon: () => null,
          group: "main",
        })
      },
    })

    const lazyFeature = SdkNamespace.defineLazyPlugin({
      manifest: realFeature.manifest,
      pages: [{ id: "index", route: "lazy-feature", title: "Lazy" }],
      navigation: [
        { id: "lazy-feature", page: "index", title: "Lazy", icon: () => null, group: "main" },
      ],
      async load() {
        chunkLoaded += 1
        if (chunkLoaded === 1) throw new Error("temporary chunk failure")
        return { default: realFeature }
      },
    })

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-lazy",
        composition: {
          id: "test.lazy",
          version: 1,
          defaults: {},
          plugins: [{ id: uiPlugin.manifest.id, protected: true }, { id: lazyFeature.manifest.id }],
        },
        plugins: [uiPlugin, lazyFeature],
      },
      {
        loadPlatformModules: async () => {
          platformLoaded += 1
          return { "@orahako/sdk": SdkNamespace }
        },
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )

    try {
      await host.bootstrap()
      // No external plugins installed -> platformModules loader was never called!
      expect(platformLoaded).toBe(0)
      // Lazy chunk was never loaded on boot, yet stub route and navigation are live!
      expect(chunkLoaded).toBe(0)
      expect(realApplied).toBe(0)
      expect(host.ui?.getSnapshot().pages).toHaveLength(1)
      expect(host.ui?.getSnapshot().navigation).toHaveLength(1)

      await host.activatePlugin("app.lazy-feature")
      expect(chunkLoaded).toBe(1)
      expect(realApplied).toBe(0)
      expect(host.loadErrors.get("app.lazy-feature")).toBe("temporary chunk failure")

      // Re-entering the route retries a rejected chunk instead of caching it forever.
      await host.activatePlugin("app.lazy-feature")
      expect(chunkLoaded).toBe(2)
      expect(realApplied).toBe(1)
      expect(host.ui?.getSnapshot().pages).toHaveLength(1)
      expect((host.ui?.getSnapshot().pages[0]?.component as () => unknown)?.()).toBe("REAL_PAGE")

      // Idempotent activation does not reload or remount
      await host.activatePlugin("app.lazy-feature")
      expect(chunkLoaded).toBe(2)
      expect(realApplied).toBe(1)
    } finally {
      await host.dispose()
    }
  })

  it("registers lazy page dictionaries into i18n before chunk activation", async () => {
    const registered: { pluginId: string; translations: unknown }[] = []
    const disposed: number[] = []
    let realApplied = 0

    const uiPlugin = definePlugin({
      manifest: makeManifest("app.ui", { kind: "runtime", provides: ["ui"] }),
      apply(ctx) {
        ctx.set("ui", {
          [SdkNamespace.PLUGIN_SERVICE_SCOPE]: () => ({
            state: SdkNamespace.createObservableSource({
              pages: [],
              navigation: [],
              themes: [],
              shells: [],
            }),
            getSnapshot: () => ({ pages: [], navigation: [], themes: [], shells: [] }),
            subscribe: () => () => {},
            registerPage: () => () => {},
            registerNavigation: () => () => {},
            registerTheme: () => () => {},
            registerShell: () => () => {},
          }),
        } as never)
      },
    })

    const i18nPlugin = definePlugin({
      manifest: makeManifest("app.i18n", { kind: "runtime", provides: ["i18n"] }),
      apply(ctx) {
        ctx.set("i18n", {
          [SdkNamespace.PLUGIN_SERVICE_SCOPE]: (
            c: SdkNamespace.Context,
            m: SdkNamespace.PluginManifest
          ) => ({
            register: (translations: unknown) =>
              SdkNamespace.trackPluginRegistration(c, () => {
                const idx = registered.length
                registered.push({ pluginId: m.id, translations })
                return () => {
                  disposed.push(idx)
                }
              }),
          }),
        } as never)
      },
    })

    const stubDict = SdkNamespace.defineDictionary({
      zh: { nav: "劳动教育", title: "劳动教育" },
      en: { nav: "Labor Education", title: "Labor Education" },
    })

    const realFeature = definePlugin({
      manifest: makeManifest("app.lazy-i18n", { inject: ["ui", "i18n"] }),
      inject: ["ui", "i18n"] as const,
      apply(ctx) {
        realApplied += 1
        ctx.i18n.register({
          zh: { nav: "劳动教育", body: "正文" },
          en: { nav: "Labor Education", body: "Body" },
        })
        ctx.ui.registerPage({ id: "index", route: "lazy-i18n" }, () => "REAL")
      },
    })

    const lazyFeature = SdkNamespace.defineLazyPlugin({
      manifest: realFeature.manifest,
      pages: [{ id: "index", route: "lazy-i18n", title: "劳动教育", dictionary: stubDict }],
      navigation: [
        {
          id: "lazy-i18n",
          page: "index",
          title: "劳动教育",
          titleKey: "nav",
          icon: () => null,
          group: "main",
        },
      ],
      load: async () => ({ default: realFeature }),
    })

    const host = new PluginHost(
      {
        appVersion: "0.17.0",
        appBuild: "b-lazy-i18n",
        composition: {
          id: "test.lazy-i18n",
          version: 1,
          defaults: {},
          plugins: [
            { id: uiPlugin.manifest.id, protected: true },
            { id: i18nPlugin.manifest.id, protected: true },
            { id: lazyFeature.manifest.id },
          ],
        },
        plugins: [uiPlugin, i18nPlugin, lazyFeature],
      },
      {
        loadPlatformModules: async () => ({ "@orahako/sdk": SdkNamespace }),
        packages: new PluginPackageStore({ backend: createMemoryPackageBackend() }),
      }
    )

    try {
      await host.bootstrap()
      expect(realApplied).toBe(0)
      expect(registered).toEqual([{ pluginId: "app.lazy-i18n", translations: stubDict }])
      expect(disposed).toEqual([])

      await host.activatePlugin("app.lazy-i18n")
      expect(realApplied).toBe(1)
      expect(disposed).toEqual([0])
      expect(registered).toHaveLength(2)
      expect(registered[1]?.pluginId).toBe("app.lazy-i18n")
    } finally {
      await host.dispose()
    }
  })
})
