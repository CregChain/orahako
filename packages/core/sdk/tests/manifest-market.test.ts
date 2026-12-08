import { describe, expect, it, vi } from "vitest"
import {
  createMarketplaceReleaseFromManifest,
  findAvailableUpdates,
  findReleaseManifestMismatches,
  isAppVersionCompatible,
  loadPluginMarket,
  pickPluginReleaseMetadata,
  PLATFORM_MODULES,
  PLUGIN_API_VERSION,
  PluginManifestError,
  resolveMarketUrls,
  selectCompatibleRelease,
  validateMarketplaceIndex,
  validatePluginManifest,
  type MarketplaceIndex,
  type MarketplacePlugin,
} from "@orahako/sdk"

describe("manifest v1 & platform modules", () => {
  it("pins PLUGIN_API_VERSION to 1 and exports exact PLATFORM_MODULES", () => {
    expect(PLUGIN_API_VERSION).toBe(1)
    expect(PLATFORM_MODULES).toEqual([
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "sonner",
      "@orahako/sdk",
      "@orahako/ui-primitives",
    ])
  })

  it("validates a complete API v1 manifest and rejects incompatible manifests", () => {
    const valid = validatePluginManifest({
      id: "orahako.schedule",
      name: "Schedule",
      version: "1.2.0",
      apiVersion: 1,
      kind: "feature",
      entry: "dist/index.js",
      styles: ["dist/tailwind.css"],
      icon: "assets/icon.svg",
      categories: ["academic"],
      formFactors: ["desktop"],
      inject: ["ui", "storage"],
      provides: ["schedule"],
      requires: { "orahako.core": "^1.0.0" },
      nativeCapabilities: ["widgets.schedule@1"],
      configSchema: { type: "object", properties: { defaultWeek: { type: "number" } } },
      required: false,
      providerIndependent: true,
    })

    expect(valid.apiVersion).toBe(1)
    expect(valid.id).toBe("orahako.schedule")
    expect(valid.formFactors).toEqual(["desktop"])

    expect(() =>
      validatePluginManifest({
        id: "legacy.plugin",
        name: "Legacy",
        version: "1.0.0",
        apiVersion: 2,
        kind: "feature",
        entry: "index.js",
      })
    ).toThrow(PluginManifestError)
  })

  it("rejects self-dependencies, unsafe paths, and malformed capability references", () => {
    expect(() =>
      validatePluginManifest({
        id: "bad.plugin",
        name: "Bad",
        version: "1.0.0",
        apiVersion: 1,
        kind: "feature",
        entry: "../escape.js",
        requires: { "bad.plugin": "^1.0.0" },
        nativeCapabilities: ["unversioned"],
      })
    ).toThrow(/entry must be a safe relative|must not depend on itself|nativeCapabilities/)

    expect(() =>
      validatePluginManifest({
        id: "bad.capability",
        name: "Bad Capability",
        version: "1.0.0",
        apiVersion: 1,
        kind: "feature",
        entry: "dist/index.js",
        nativeCapabilities: ["geolocation@1"],
      })
    ).toThrow(/nativeCapabilities must contain unique namespaced/)
  })
})

describe("marketplace index validation & v1 release selection", () => {
  const mixedPlugin: MarketplacePlugin = {
    id: "zmu.provider",
    name: "ZMU Provider",
    summary: "ZMU",
    author: "Orahako",
    trust: "verified",
    categories: ["provider"],
    versions: [
      {
        version: "3.0.0",
        apiVersion: 2,
        platforms: ["web", "android"],
        zipUrl: "/plugins/zmu-3.0.0-v2.zip",
        sha256: "a".repeat(64),
        size: 1024,
        publishedAt: "2026-11-18T00:00:00Z",
      },
      {
        version: "2.2.0",
        apiVersion: 1,
        minAppVersion: "0.20.0",
        platforms: ["web", "android"],
        zipUrl: "/plugins/zmu-2.2.0.zip",
        sha256: "b".repeat(64),
        size: 1024,
        publishedAt: "2026-11-17T00:00:00Z",
      },
      {
        version: "2.1.0",
        apiVersion: 1,
        minAppVersion: "0.16.0",
        platforms: ["web"],
        nativeCapabilities: ["widgets.generic@1"],
        zipUrl: "/plugins/zmu-2.1.0.zip",
        sha256: "c".repeat(64),
        size: 1024,
        publishedAt: "2026-11-16T00:00:00Z",
      },
      {
        version: "2.0.0",
        apiVersion: 1,
        platforms: ["web", "android"],
        zipUrl: "/plugins/zmu-2.0.0.zip",
        sha256: "d".repeat(64),
        size: 1024,
        publishedAt: "2026-11-15T00:00:00Z",
      },
    ],
  }

  const marketJson: MarketplaceIndex = {
    schemaVersion: 1,
    updatedAt: "2026-11-18T00:00:00Z",
    plugins: [mixedPlugin],
    bundles: [
      {
        id: "zmu.bundle",
        name: "ZMU Bundle",
        schoolId: "zmu",
        pluginIds: ["zmu.provider"],
      },
    ],
  }

  it("accepts historical positive-integer apiVersion releases in validateMarketplaceIndex", () => {
    const parsed = validateMarketplaceIndex(marketJson)
    expect(parsed.plugins[0]?.versions.map((v) => v.apiVersion)).toEqual([2, 1, 1, 1])

    expect(() =>
      validateMarketplaceIndex({
        ...marketJson,
        plugins: [
          {
            ...mixedPlugin,
            versions: [{ ...mixedPlugin.versions[0], apiVersion: 0 }],
          },
        ],
      })
    ).toThrow("Invalid release")
  })

  it("rejects release minAppVersion values that are not valid SemVer", () => {
    const release = mixedPlugin.versions[1]!
    expect(() =>
      validateMarketplaceIndex({
        ...marketJson,
        plugins: [
          {
            ...mixedPlugin,
            versions: [{ ...release, minAppVersion: "0.20" }],
          },
        ],
      })
    ).toThrow("Invalid release for plugin zmu.provider")
  })

  it("accepts verified/unreviewed trust levels and rejects legacy or invalid values", () => {
    const withVerified = validateMarketplaceIndex({
      ...marketJson,
      plugins: [{ ...mixedPlugin, trust: "verified" }],
    })
    expect(withVerified.plugins[0]?.trust).toBe("verified")

    const withUnreviewed = validateMarketplaceIndex({
      ...marketJson,
      plugins: [{ ...mixedPlugin, trust: "unreviewed" }],
    })
    expect(withUnreviewed.plugins[0]?.trust).toBe("unreviewed")

    for (const invalidTrust of [undefined, "official", "community", "unknown"]) {
      expect(() =>
        validateMarketplaceIndex({
          ...marketJson,
          plugins: [{ ...mixedPlugin, trust: invalidTrust }],
        })
      ).toThrow("Invalid plugin market entry")
    }
  })

  it("validates optional marketplace categories and rejects malformed entries", () => {
    const parsed = validateMarketplaceIndex({
      ...marketJson,
      categories: [
        {
          id: "redshitone",
          labels: { zh: "赤石科技", en: "Redshitone Tech" },
          icon: "zap",
        },
      ],
    })
    expect(parsed.categories).toEqual([
      {
        id: "redshitone",
        labels: { zh: "赤石科技", en: "Redshitone Tech" },
        icon: "zap",
      },
    ])

    for (const invalidCategories of [
      "not-an-array",
      [{ id: "", labels: { zh: "空" } }],
      [
        { id: "dup", labels: { zh: "a" } },
        { id: "dup", labels: { zh: "b" } },
      ],
      [{ id: "empty", labels: {} }],
      [{ id: "blank", labels: { zh: "   " } }],
      [{ id: "badicon", labels: { zh: "ok" }, icon: "   " }],
    ]) {
      expect(() =>
        validateMarketplaceIndex({
          ...marketJson,
          categories: invalidCategories,
        })
      ).toThrow()
    }
  })

  it("validates optional withdrawn metadata and skips withdrawn plugins in update checks", () => {
    const withReasonOnly = validateMarketplaceIndex({
      ...marketJson,
      plugins: [
        {
          ...mixedPlugin,
          withdrawn: { reason: "  Upstream API discontinued  " },
        },
      ],
    })
    expect(withReasonOnly.plugins[0]?.withdrawn).toEqual({
      reason: "Upstream API discontinued",
    })

    const withReplacement = validateMarketplaceIndex({
      ...marketJson,
      plugins: [
        {
          ...mixedPlugin,
          withdrawn: { reason: "Merged into new plugin", replacedBy: "zmu.provider.v2" },
        },
      ],
    })
    expect(withReplacement.plugins[0]?.withdrawn).toEqual({
      reason: "Merged into new plugin",
      replacedBy: "zmu.provider.v2",
    })

    // Withdrawn plugins must not be suggested for updates.
    expect(
      findAvailableUpdates(
        withReplacement,
        [{ id: "zmu.provider", version: "2.0.0" }],
        "0.16.0",
        "web",
        ["widgets.generic@1"]
      )
    ).toEqual([])

    for (const invalidWithdrawn of [
      null,
      "deprecated",
      {},
      { reason: "" },
      { reason: "   " },
      { reason: "Deprecated", replacedBy: "" },
      { reason: "Deprecated", replacedBy: "   " },
      { reason: "Deprecated", replacedBy: 123 },
    ]) {
      expect(() =>
        validateMarketplaceIndex({
          ...marketJson,
          plugins: [{ ...mixedPlugin, withdrawn: invalidWithdrawn }],
        })
      ).toThrow("Invalid plugin market entry")
    }
  })

  it("strictly filters release.apiVersion === 1 in selectCompatibleRelease and findAvailableUpdates", () => {
    // 3.0.0 has apiVersion 2 -> must be ignored!
    // 2.2.0 requires app 0.20.0 -> ignored on 0.16.0!
    // 2.1.0 requires widgets.generic@1 -> selected when capability is present on web!
    const withCap = selectCompatibleRelease(mixedPlugin, "0.16.0", "web", ["widgets.generic@1"])
    expect(withCap?.version).toBe("2.1.0")
    expect(withCap?.apiVersion).toBe(1)

    // Without widgets.generic@1, falls back to 2.0.0 (apiVersion 1)
    const withoutCap = selectCompatibleRelease(mixedPlugin, "0.16.0", "web", [])
    expect(withoutCap?.version).toBe("2.0.0")

    // Updates never suggest the 3.0.0 v2 release when 2.0.0 is installed without capabilities
    expect(
      findAvailableUpdates(marketJson, [{ id: "zmu.provider", version: "2.0.0" }], "0.16.0", "web")
    ).toEqual([])

    // With capability available, suggests 2.1.0 (v3)
    const updates = findAvailableUpdates(
      marketJson,
      [{ id: "zmu.provider", version: "2.0.0" }],
      "0.16.0",
      "web",
      ["widgets.generic@1"]
    )
    expect(updates).toHaveLength(1)
    expect(updates[0]?.release.version).toBe("2.1.0")
  })

  it("treats prerelease app builds as compatible with matching stable minAppVersion", () => {
    expect(isAppVersionCompatible("0.15.0-canary.1", "0.15.0")).toBe(true)
    expect(isAppVersionCompatible("0.15.0-beta.2", "0.15.0")).toBe(true)
    expect(isAppVersionCompatible("0.15.0", "0.15.0")).toBe(true)
    expect(isAppVersionCompatible("0.14.9", "0.15.0")).toBe(false)
    expect(isAppVersionCompatible("0.15.0-canary.1", "0.16.0")).toBe(false)
    // Explicit prerelease minAppVersion uses strict SemVer ordering
    expect(isAppVersionCompatible("0.15.0-canary.1", "0.15.0-canary.2")).toBe(false)
    expect(isAppVersionCompatible("0.15.0-canary.2", "0.15.0-canary.2")).toBe(true)
    expect(isAppVersionCompatible("0.15.0", "0.15.0-canary.2")).toBe(true)

    // selectCompatibleRelease allows minAppVersion: "0.16.0" on 0.16.0-canary.1
    const canaryMatch = selectCompatibleRelease(mixedPlugin, "0.16.0-canary.1", "web", [
      "widgets.generic@1",
    ])
    expect(canaryMatch?.version).toBe("2.1.0")
  })

  it("uses the default market API with Raw fallback while preserving third-party URL behavior", async () => {
    const apiUrl = "https://orahako.welain.com/api/plugins"
    const rawUrl =
      "https://raw.githubusercontent.com/orahako-community/plugin-registry/index/plugins.json"
    const thirdPartyRaw =
      "https://raw.githubusercontent.com/example/community-registry/main/plugins.json"
    const thirdPartyCdn = "https://cdn.jsdelivr.net/gh/example/community-registry@main/plugins.json"

    expect(resolveMarketUrls(apiUrl)).toEqual([apiUrl, rawUrl])
    expect(resolveMarketUrls(rawUrl)).toEqual([apiUrl, rawUrl])
    expect(resolveMarketUrls(thirdPartyRaw)).toEqual([thirdPartyCdn, thirdPartyRaw])
    expect(resolveMarketUrls(thirdPartyCdn)).toEqual([thirdPartyCdn, thirdPartyRaw])
    expect(resolveMarketUrls("https://market.example.com/plugins.json")).toEqual([
      "https://market.example.com/plugins.json",
    ])

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === apiUrl) {
        return new Response("api down", { status: 503 })
      }
      return new Response(JSON.stringify(marketJson), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)
    try {
      const result = await loadPluginMarket(apiUrl)
      expect(result.stale).toBe(false)
      expect(result.index.plugins).toHaveLength(1)
      expect(fetchMock).toHaveBeenNthCalledWith(1, apiUrl, { cache: "no-store" })
      expect(fetchMock).toHaveBeenNthCalledWith(2, rawUrl, { cache: "no-store" })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("validates optional declared hosts on manifests and marketplace releases", () => {
    const manifest = validatePluginManifest({
      id: "ysu.library-seat",
      name: "图书馆座位预约",
      version: "1.0.0",
      apiVersion: 1,
      kind: "feature",
      entry: "index.js",
      hosts: ["seat.ysu.edu.cn", "202.206.247.49"],
    })
    expect(manifest.hosts).toEqual(["seat.ysu.edu.cn", "202.206.247.49"])

    for (const invalidHosts of [
      ["https://seat.ysu.edu.cn"],
      ["seat.ysu.edu.cn/ic-web"],
      ["seat.ysu.edu.cn:443"],
      ["Seat.YSU.edu.cn"],
      ["*.ysu.edu.cn"],
      ["seat.ysu.edu.cn", "seat.ysu.edu.cn"],
      ["999.999.999.999"],
    ]) {
      expect(() =>
        validatePluginManifest({
          id: "ysu.library-seat",
          name: "图书馆座位预约",
          version: "1.0.0",
          apiVersion: 1,
          kind: "feature",
          entry: "index.js",
          hosts: invalidHosts,
        })
      ).toThrow(PluginManifestError)
    }

    const indexWithHosts = validateMarketplaceIndex({
      schemaVersion: 1,
      updatedAt: "2026-12-01T00:00:00Z",
      plugins: [
        {
          id: "ysu.library-seat",
          name: "图书馆座位预约",
          summary: "燕山大学图书馆座位预约",
          author: "orahako",
          trust: "verified",
          categories: ["campus"],
          versions: [
            {
              version: "1.0.0",
              apiVersion: 1,
              platforms: ["web", "android"],
              hosts: ["seat.ysu.edu.cn"],
              zipUrl: "https://example.com/seat.zip",
              sha256: "b".repeat(64),
              size: 1024,
              publishedAt: "2026-12-01T00:00:00Z",
            },
          ],
        },
      ],
    })
    expect(indexWithHosts.plugins[0]?.versions[0]?.hosts).toEqual(["seat.ysu.edu.cn"])

    expect(() =>
      validateMarketplaceIndex({
        schemaVersion: 1,
        updatedAt: "2026-12-01T00:00:00Z",
        plugins: [
          {
            id: "ysu.library-seat",
            name: "图书馆座位预约",
            summary: "燕山大学图书馆座位预约",
            author: "orahako",
            trust: "verified",
            categories: ["campus"],
            versions: [
              {
                version: "1.0.0",
                apiVersion: 1,
                platforms: ["web"],
                hosts: ["https://seat.ysu.edu.cn"],
                zipUrl: "https://example.com/seat.zip",
                sha256: "b".repeat(64),
                size: 1024,
                publishedAt: "2026-12-01T00:00:00Z",
              },
            ],
          },
        ],
      })
    ).toThrow(/Invalid release/)
  })

  it("validates optional customHosts on manifests and marketplace releases", () => {
    const manifest = validatePluginManifest({
      id: "community.yuzu-jukebox",
      name: "Yuzu Jukebox",
      version: "1.0.0",
      apiVersion: 1,
      kind: "feature",
      entry: "index.js",
      customHosts: true,
    })
    expect(manifest.customHosts).toBe(true)

    expect(() =>
      validatePluginManifest({
        id: "community.yuzu-jukebox",
        name: "Yuzu Jukebox",
        version: "1.0.0",
        apiVersion: 1,
        kind: "feature",
        entry: "index.js",
        customHosts: "yes",
      })
    ).toThrow(PluginManifestError)

    const indexWithCustomHosts = validateMarketplaceIndex({
      schemaVersion: 1,
      updatedAt: "2026-12-06T00:00:00Z",
      plugins: [
        {
          id: "community.yuzu-jukebox",
          name: "Yuzu Jukebox",
          summary: "Self-hosted jukebox client",
          author: "community",
          trust: "verified",
          categories: ["toybox"],
          versions: [
            {
              version: "1.0.0",
              apiVersion: 1,
              platforms: ["web", "android"],
              customHosts: true,
              zipUrl: "https://example.com/jukebox.zip",
              sha256: "c".repeat(64),
              size: 1024,
              publishedAt: "2026-12-06T00:00:00Z",
            },
          ],
        },
      ],
    })
    expect(indexWithCustomHosts.plugins[0]?.versions[0]?.customHosts).toBe(true)

    expect(() =>
      validateMarketplaceIndex({
        schemaVersion: 1,
        updatedAt: "2026-12-06T00:00:00Z",
        plugins: [
          {
            id: "community.yuzu-jukebox",
            name: "Yuzu Jukebox",
            summary: "Self-hosted jukebox client",
            author: "community",
            trust: "verified",
            categories: ["toybox"],
            versions: [
              {
                version: "1.0.0",
                apiVersion: 1,
                platforms: ["web"],
                customHosts: "true",
                zipUrl: "https://example.com/jukebox.zip",
                sha256: "c".repeat(64),
                size: 1024,
                publishedAt: "2026-12-06T00:00:00Z",
              },
            ],
          },
        ],
      })
    ).toThrow(/Invalid release/)
  })

  it("derives release entries cleanly from manifests and detects metadata drift", () => {
    const manifest = validatePluginManifest({
      id: "community.yuzu-jukebox",
      name: "Yuzu Jukebox",
      version: "1.2.0",
      apiVersion: 1,
      minAppVersion: "0.15.0",
      kind: "feature",
      entry: "dist/index.js",
      formFactors: ["desktop", "mobile"],
      hosts: ["music.163.com"],
      customHosts: true,
      inject: ["ui", "http"],
      provides: ["jukebox.player@1"],
      requires: { "core.helper": "^1.0.0" },
    })

    const releaseMeta = pickPluginReleaseMetadata(manifest)
    expect(releaseMeta).toEqual({
      version: "1.2.0",
      apiVersion: 1,
      minAppVersion: "0.15.0",
      formFactors: ["desktop", "mobile"],
      hosts: ["music.163.com"],
      customHosts: true,
      inject: ["ui", "http"],
      provides: ["jukebox.player@1"],
      requires: { "core.helper": "^1.0.0" },
    })

    const release = createMarketplaceReleaseFromManifest(manifest, {
      platforms: ["web", "android"],
      zipUrl: "https://example.com/jukebox-1.2.0.zip",
      sha256: "d".repeat(64),
      size: 2048,
      publishedAt: "2026-12-06T12:00:00Z",
      changelog: "Support self-hosted servers",
    })
    expect(findReleaseManifestMismatches(release, manifest)).toEqual([])

    const driftedRelease = { ...release }
    delete driftedRelease.customHosts
    expect(findReleaseManifestMismatches(driftedRelease, manifest)).toEqual([
      "customHosts mismatch: release has undefined, manifest has true",
    ])
  })
})
