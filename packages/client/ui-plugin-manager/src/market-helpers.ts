import semver from "semver"
import {
  selectCompatibleRelease,
  type MarketplaceBundle,
  type MarketplaceCategory,
  type MarketplacePlugin,
  type MarketplaceRelease,
  type PluginFormFactor,
  type PluginKind,
  type PluginLocale,
  type PluginPlatform,
  type TranslationKeyOf,
} from "@orahako/sdk"
import { pluginCategory, resolveCategoryLabel } from "./categories"
import type { PluginsDictionary } from "./dictionary"

export type MarketSortMode = "recommended" | "updated" | "name"
export type AppearanceRole = "theme" | "shell"

export interface MarketInstalledEntry {
  readonly id: string
  readonly version: string
  readonly status: string
  readonly kind?: PluginKind
}

export interface MarketSortOptions {
  readonly sortMode: MarketSortMode
  readonly locale: PluginLocale
  readonly appVersion: string
  readonly platform: PluginPlatform
  readonly nativeCapabilities: readonly string[]
  readonly currentFormFactor: PluginFormFactor
  readonly installedById: ReadonlyMap<string, MarketInstalledEntry>
  readonly bundlePluginIds: ReadonlySet<string>
  readonly pinnedInstalledIds?: ReadonlySet<string>
}

export function collectBundlePluginIds(bundles: readonly MarketplaceBundle[]): Set<string> {
  const ids = new Set<string>()
  for (const bundle of bundles) {
    for (const id of bundle.pluginIds) {
      ids.add(id)
    }
  }
  return ids
}

export function pluginAppearanceRoles(
  plugin: Pick<MarketplacePlugin, "categories">,
  installedKind?: PluginKind
): AppearanceRole[] {
  const roles: AppearanceRole[] = []
  if (plugin.categories?.includes("theme") || installedKind === "theme") {
    roles.push("theme")
  }
  if (plugin.categories?.includes("shell") || installedKind === "shell") {
    roles.push("shell")
  }
  return roles
}

export function releasePublishedTimestamp(
  release?: Pick<MarketplaceRelease, "publishedAt">
): number {
  if (!release?.publishedAt) return 0
  const parsed = Date.parse(release.publishedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function isFormFactorMatched(
  release: MarketplaceRelease | undefined,
  currentFormFactor: PluginFormFactor
): boolean {
  if (!release?.formFactors || release.formFactors.length === 0) return true
  return release.formFactors.includes(currentFormFactor)
}

export function sortMarketPlugins(
  plugins: readonly MarketplacePlugin[],
  options: MarketSortOptions
): MarketplacePlugin[] {
  const {
    sortMode,
    locale,
    appVersion,
    platform,
    nativeCapabilities,
    currentFormFactor,
    installedById,
    bundlePluginIds,
    pinnedInstalledIds,
  } = options
  const collatorLocale = locale === "zh" ? "zh-CN" : "en"

  const metaById = new Map(
    plugins.map((plugin) => {
      const release = selectCompatibleRelease(plugin, appVersion, platform, nativeCapabilities)
      const installed = installedById.get(plugin.id)
      const hasUpdate = Boolean(
        installed && release && !plugin.withdrawn && semver.gt(release.version, installed.version)
      )
      // Keep plugins installed during the active session in place so immediate post-install
      // actions (e.g. "Apply theme") do not jump to the bottom or get folded out of sight.
      const keepInPlace = Boolean(pinnedInstalledIds?.has(plugin.id))
      const actionRank = hasUpdate ? 0 : installed && !keepInPlace ? 2 : 1
      return [
        plugin.id,
        {
          withdrawnRank: plugin.withdrawn ? 1 : 0,
          actionRank,
          trustRank: plugin.trust === "verified" ? 0 : 1,
          formFactorRank: isFormFactorMatched(release, currentFormFactor) ? 0 : 1,
          bundleRank: bundlePluginIds.has(plugin.id) ? 0 : 1,
          publishedAt: releasePublishedTimestamp(release),
        },
      ]
    })
  )

  return [...plugins].sort((a, b) => {
    const ma = metaById.get(a.id)!
    const mb = metaById.get(b.id)!

    if (ma.withdrawnRank !== mb.withdrawnRank) {
      return ma.withdrawnRank - mb.withdrawnRank
    }

    if (sortMode === "recommended") {
      if (ma.actionRank !== mb.actionRank) return ma.actionRank - mb.actionRank
      if (ma.trustRank !== mb.trustRank) return ma.trustRank - mb.trustRank
      if (ma.formFactorRank !== mb.formFactorRank) return ma.formFactorRank - mb.formFactorRank
      if (ma.bundleRank !== mb.bundleRank) return ma.bundleRank - mb.bundleRank
      if (ma.publishedAt !== mb.publishedAt) return mb.publishedAt - ma.publishedAt
    } else if (sortMode === "updated") {
      if (ma.publishedAt !== mb.publishedAt) return mb.publishedAt - ma.publishedAt
    }

    return a.name.localeCompare(b.name, collatorLocale)
  })
}

export function selectRecentMarketPlugins(
  plugins: readonly MarketplacePlugin[],
  options: {
    readonly appVersion: string
    readonly platform: PluginPlatform
    readonly nativeCapabilities: readonly string[]
    readonly bundlePluginIds: ReadonlySet<string>
    readonly locale: PluginLocale
    readonly limit?: number
  }
): MarketplacePlugin[] {
  const { appVersion, platform, nativeCapabilities, bundlePluginIds, locale, limit = 5 } = options
  const collatorLocale = locale === "zh" ? "zh-CN" : "en"

  const candidates = plugins
    .filter((plugin) => !plugin.withdrawn)
    .map((plugin) => {
      const release = selectCompatibleRelease(plugin, appVersion, platform, nativeCapabilities)
      return {
        plugin,
        release,
        publishedAt: releasePublishedTimestamp(release),
      }
    })
    .filter((entry) => entry.release !== undefined && entry.publishedAt > 0)

  candidates.sort((a, b) => {
    if (a.publishedAt !== b.publishedAt) return b.publishedAt - a.publishedAt
    const aBundled = bundlePluginIds.has(a.plugin.id) ? 0 : 1
    const bBundled = bundlePluginIds.has(b.plugin.id) ? 0 : 1
    if (aBundled !== bBundled) return aBundled - bBundled
    return a.plugin.name.localeCompare(b.plugin.name, collatorLocale)
  })

  return candidates.slice(0, limit).map((entry) => entry.plugin)
}

export function matchesMarketSearch(
  plugin: MarketplacePlugin,
  normalizedQuery: string,
  locale: PluginLocale,
  categories: readonly MarketplaceCategory[],
  installedKind?: PluginKind
): boolean {
  if (!normalizedQuery) return true
  const categoryId = pluginCategory(plugin, categories)
  const categoryLabel = resolveCategoryLabel(categoryId, locale, categories)
  const roles = pluginAppearanceRoles(plugin, installedKind)
  const roleTokens = roles.flatMap((role) =>
    role === "theme" ? ["theme", "主题"] : ["shell", "界面"]
  )
  const haystack = [
    plugin.name,
    plugin.summary,
    plugin.author,
    plugin.id,
    categoryId,
    categoryLabel,
    ...roleTokens,
  ]
    .join("\0")
    .toLowerCase()
  return haystack.includes(normalizedQuery)
}

export function formatPublishedRelative(
  iso: string | undefined,
  t: (key: TranslationKeyOf<PluginsDictionary>, params?: Record<string, string | number>) => string,
  nowMs = Date.now()
): string | undefined {
  if (!iso) return undefined
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return undefined
  const diffDays = Math.max(0, Math.floor((nowMs - ts) / (24 * 60 * 60 * 1000)))
  if (diffDays === 0) return t("marketToday")
  if (diffDays < 14) return t("marketDaysAgo", { days: diffDays })
  const d = new Date(ts)
  const nowYear = new Date(nowMs).getUTCFullYear()
  const year = d.getUTCFullYear()
  const month = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return year === nowYear ? `${month}-${day}` : `${year}-${month}-${day}`
}
