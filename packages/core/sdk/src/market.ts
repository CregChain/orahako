import semver from "semver"
import {
  isDeclaredHostArray,
  MANIFEST_RELEASE_METADATA_FIELDS,
  pickPluginReleaseMetadata,
  PLUGIN_API_VERSION,
  type PluginFormFactor,
  type PluginManifest,
  type PluginReleaseMetadata,
} from "./manifest"

export type PluginPlatform = "web" | "android"
export type MarketplacePluginTrust = "verified" | "unreviewed"

export interface MarketplacePluginWithdrawn {
  readonly reason: string
  readonly replacedBy?: string
}

export interface MarketplaceRelease extends PluginReleaseMetadata {
  platforms: PluginPlatform[]
  zipUrl: string
  sha256: string
  size: number
  publishedAt: string
  changelog?: string
}

export interface MarketplaceReleasePublishInfo {
  platforms: PluginPlatform[]
  zipUrl: string
  sha256: string
  size: number
  publishedAt: string
  changelog?: string
}

/**
 * Build a complete `MarketplaceRelease` directly from a plugin `manifest.json`
 * and archive publishing metadata so every manifest field (including `hosts`
 * and `customHosts`) is preserved identically in `plugins.json`.
 */
export function createMarketplaceReleaseFromManifest(
  manifest: PluginManifest,
  publish: MarketplaceReleasePublishInfo
): MarketplaceRelease {
  return {
    ...pickPluginReleaseMetadata(manifest),
    platforms: [...publish.platforms],
    zipUrl: publish.zipUrl,
    sha256: publish.sha256,
    size: publish.size,
    publishedAt: publish.publishedAt,
    ...(typeof publish.changelog === "string" && publish.changelog.length > 0
      ? { changelog: publish.changelog }
      : {}),
  }
}

function normalizeComparableFieldValue(
  field: keyof PluginReleaseMetadata,
  value: unknown
): unknown {
  if (value === undefined) return undefined
  if (
    field === "formFactors" ||
    field === "nativeCapabilities" ||
    field === "hosts" ||
    field === "inject" ||
    field === "provides"
  ) {
    if (!Array.isArray(value)) return value
    if (value.length === 0 && field !== "formFactors") return undefined
    return [...value].sort()
  }
  if (field === "requires") {
    if (!isPlainRecord(value)) return value
    const keys = Object.keys(value).sort()
    if (keys.length === 0) return undefined
    return Object.fromEntries(keys.map((key) => [key, value[key]]))
  }
  return value
}

/**
 * Compare every shared manifest/release field between a marketplace release entry
 * and the packaged `manifest.json`, returning human-readable drift descriptions.
 */
export function findReleaseManifestMismatches(
  release: PluginReleaseMetadata,
  manifest: PluginManifest
): string[] {
  const issues: string[] = []
  for (const field of MANIFEST_RELEASE_METADATA_FIELDS) {
    const left = normalizeComparableFieldValue(field, release[field])
    const right = normalizeComparableFieldValue(field, manifest[field])
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      issues.push(
        `${field} mismatch: release has ${JSON.stringify(release[field])}, manifest has ${JSON.stringify(manifest[field])}`
      )
    }
  }
  return issues
}

export interface MarketplacePlugin {
  id: string
  name: string
  summary: string
  author: string
  trust: MarketplacePluginTrust
  readonly withdrawn?: MarketplacePluginWithdrawn
  homepage?: string
  icon?: string
  categories: string[]
  versions: MarketplaceRelease[]
}

/** Curated set of plugins recommended for one school. */
export interface MarketplaceBundle {
  id: string
  name: string
  schoolId: string
  pluginIds: string[]
}

/** Localized marketplace category metadata published by the registry. */
export interface MarketplaceCategory {
  id: string
  labels: Record<string, string>
  icon?: string
}

export interface MarketplaceIndex {
  schemaVersion: 1
  updatedAt: string
  plugins: MarketplacePlugin[]
  /** Optional so indexes published before bundles existed remain valid. */
  bundles?: MarketplaceBundle[]
  /** Optional so indexes published before dynamic categories remain valid. */
  categories?: MarketplaceCategory[]
}

const MARKET_CACHE_PREFIX = "orahako-plugin-market-cache:"
const DEFAULT_MARKET_API_URL = "https://orahako.welain.com/api/plugins"
const DEFAULT_MARKET_RAW_URL =
  "https://raw.githubusercontent.com/orahako-community/plugin-registry/index/plugins.json"
const GITHUB_RAW_PREFIX = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/
const JSDELIVR_GH_PREFIX = /^https:\/\/cdn\.jsdelivr\.net\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+)$/

/**
 * Resolve the default market index through EdgeOne with GitHub Raw fallback.
 * Other GitHub Raw and jsDelivr URLs prefer jsDelivr; custom URLs are returned as-is.
 */
export function resolveMarketUrls(url: string): readonly string[] {
  if (url === DEFAULT_MARKET_API_URL || url === DEFAULT_MARKET_RAW_URL) {
    return [DEFAULT_MARKET_API_URL, DEFAULT_MARKET_RAW_URL]
  }
  const rawMatch = GITHUB_RAW_PREFIX.exec(url)
  if (rawMatch) {
    const [, owner, repo, ref, filePath] = rawMatch
    return [`https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/${filePath}`, url]
  }
  const cdnMatch = JSDELIVR_GH_PREFIX.exec(url)
  if (cdnMatch) {
    const [, owner, repo, ref, filePath] = cdnMatch
    return [url, `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`]
  }
  return [url]
}

export interface PluginMarketResult {
  index: MarketplaceIndex
  stale: boolean
}

/**
 * Compare running `appVersion` against a plugin's `minAppVersion`.
 *
 * When `minAppVersion` has no prerelease identifier (e.g. `"0.15.0"`), prerelease
 * builds of that release line (e.g. `"0.15.0-canary.1"`, `"0.15.0-beta.1"`) are
 * treated as compatible by comparing `major.minor.patch`. When `minAppVersion`
 * explicitly declares a prerelease identifier, strict SemVer ordering applies.
 */
export function isAppVersionCompatible(appVersion: string, minAppVersion: string): boolean {
  const parsedApp = semver.parse(appVersion)
  const parsedMin = semver.parse(minAppVersion)
  if (!parsedApp || !parsedMin) return false
  if (parsedMin.prerelease.length > 0) {
    return semver.gte(parsedApp, parsedMin)
  }
  const appBase = `${parsedApp.major}.${parsedApp.minor}.${parsedApp.patch}`
  return semver.gte(appBase, parsedMin)
}

export function listCompatibleReleases(
  plugin: MarketplacePlugin,
  appVersion: string,
  platform: PluginPlatform,
  nativeCapabilities: readonly string[] = []
): MarketplaceRelease[] {
  return plugin.versions
    .filter((release) => release.apiVersion === PLUGIN_API_VERSION)
    .filter((release) => release.platforms.includes(platform))
    .filter((release) =>
      (release.nativeCapabilities ?? []).every((capability) =>
        nativeCapabilities.includes(capability)
      )
    )
    .filter(
      (release) =>
        !release.minAppVersion || isAppVersionCompatible(appVersion, release.minAppVersion)
    )
    .sort((a, b) => semver.rcompare(a.version, b.version))
}

export function selectCompatibleRelease(
  plugin: MarketplacePlugin,
  appVersion: string,
  platform: PluginPlatform,
  nativeCapabilities: readonly string[] = []
): MarketplaceRelease | undefined {
  return listCompatibleReleases(plugin, appVersion, platform, nativeCapabilities)[0]
}

export interface AvailablePluginUpdate {
  plugin: MarketplacePlugin
  release: MarketplaceRelease
  currentVersion: string
}

export function findAvailableUpdates(
  index: MarketplaceIndex,
  installed: readonly { id: string; version: string }[],
  appVersion: string,
  platform: PluginPlatform,
  nativeCapabilities: readonly string[] = []
): AvailablePluginUpdate[] {
  const versions = new Map(installed.map((plugin) => [plugin.id, plugin.version]))
  return index.plugins.flatMap((plugin) => {
    if (plugin.withdrawn) return []
    const currentVersion = versions.get(plugin.id)
    if (!currentVersion) return []
    const release = selectCompatibleRelease(plugin, appVersion, platform, nativeCapabilities)
    if (!release || !semver.gt(release.version, currentVersion)) return []
    return [{ plugin, release, currentVersion }]
  })
}

export interface MarketCacheStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface LoadPluginMarketOptions {
  readonly cache?: MarketCacheStorage | null
}

function defaultMarketCache(): MarketCacheStorage | undefined {
  return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : undefined
}

export function loadCachedPluginMarket(
  indexUrl: string,
  cache: MarketCacheStorage | null | undefined = defaultMarketCache()
): PluginMarketResult | undefined {
  if (!cache) return undefined
  try {
    const cached = cache.getItem(`${MARKET_CACHE_PREFIX}${encodeURIComponent(indexUrl)}`)
    return cached ? { index: validateMarketplaceIndex(JSON.parse(cached)), stale: true } : undefined
  } catch {
    return undefined
  }
}

export async function loadPluginMarket(
  indexUrl: string,
  options: LoadPluginMarketOptions = {}
): Promise<PluginMarketResult> {
  const cache = options.cache === undefined ? defaultMarketCache() : options.cache
  const candidates = resolveMarketUrls(indexUrl)
  let lastError: unknown
  for (const candidateUrl of candidates) {
    try {
      const response = await fetch(candidateUrl, { cache: "no-store" })
      if (!response.ok) throw new Error(`Plugin market returned HTTP ${response.status}`)
      const index = validateMarketplaceIndex(await response.json())
      if (cache) {
        try {
          cache.setItem(
            `${MARKET_CACHE_PREFIX}${encodeURIComponent(indexUrl)}`,
            JSON.stringify(index)
          )
        } catch {
          // A fresh index remains usable when persistent storage is unavailable.
        }
      }
      return { index, stale: false }
    } catch (error) {
      lastError = error
    }
  }
  if (cache) {
    try {
      const cached = cache.getItem(`${MARKET_CACHE_PREFIX}${encodeURIComponent(indexUrl)}`)
      if (cached) return { index: validateMarketplaceIndex(JSON.parse(cached)), stale: true }
    } catch {
      // Fall through to the network error when no valid cache exists.
    }
  }
  throw lastError
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isPlatform(value: unknown): value is PluginPlatform {
  return value === "web" || value === "android"
}

function isFormFactor(value: unknown): value is PluginFormFactor {
  return value === "desktop" || value === "mobile"
}

function isTrustLevel(value: unknown): value is MarketplacePluginTrust {
  return value === "verified" || value === "unreviewed"
}

function parseWithdrawn(value: unknown): MarketplacePluginWithdrawn | undefined {
  if (!isPlainRecord(value) || !isNonEmptyString(value.reason)) return undefined
  if (value.replacedBy !== undefined && !isNonEmptyString(value.replacedBy)) return undefined
  return {
    reason: value.reason.trim(),
    ...(value.replacedBy !== undefined ? { replacedBy: value.replacedBy.trim() } : {}),
  }
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString)
}

function isSemverRangeRecord(value: unknown): value is Record<string, string> {
  if (!isPlainRecord(value)) return false
  return Object.values(value).every(
    (range): range is string => typeof range === "string" && Boolean(semver.validRange(range))
  )
}

export function validateMarketplaceIndex(input: unknown): MarketplaceIndex {
  if (!isPlainRecord(input)) throw new Error("Plugin market index must be an object")
  if (
    input.schemaVersion !== 1 ||
    typeof input.updatedAt !== "string" ||
    !Array.isArray(input.plugins)
  ) {
    throw new Error("Unsupported plugin market index")
  }

  const plugins: MarketplacePlugin[] = []
  for (const rawPlugin of input.plugins) {
    if (
      !isPlainRecord(rawPlugin) ||
      typeof rawPlugin.id !== "string" ||
      typeof rawPlugin.name !== "string" ||
      !isTrustLevel(rawPlugin.trust) ||
      !Array.isArray(rawPlugin.versions)
    ) {
      throw new Error("Invalid plugin market entry")
    }
    const withdrawn =
      rawPlugin.withdrawn !== undefined ? parseWithdrawn(rawPlugin.withdrawn) : undefined
    if (rawPlugin.withdrawn !== undefined && !withdrawn) {
      throw new Error("Invalid plugin market entry")
    }

    const versions: MarketplaceRelease[] = []
    for (const rawRelease of rawPlugin.versions) {
      if (
        !isPlainRecord(rawRelease) ||
        typeof rawRelease.version !== "string" ||
        !semver.valid(rawRelease.version) ||
        !Number.isSafeInteger(rawRelease.apiVersion) ||
        typeof rawRelease.apiVersion !== "number" ||
        rawRelease.apiVersion <= 0 ||
        !Array.isArray(rawRelease.platforms) ||
        !rawRelease.platforms.every(isPlatform) ||
        (rawRelease.formFactors !== undefined &&
          (!Array.isArray(rawRelease.formFactors) ||
            rawRelease.formFactors.length === 0 ||
            !rawRelease.formFactors.every(isFormFactor) ||
            new Set(rawRelease.formFactors).size !== rawRelease.formFactors.length)) ||
        (rawRelease.nativeCapabilities !== undefined &&
          !isNonEmptyStringArray(rawRelease.nativeCapabilities)) ||
        (rawRelease.hosts !== undefined && !isDeclaredHostArray(rawRelease.hosts)) ||
        (rawRelease.customHosts !== undefined && typeof rawRelease.customHosts !== "boolean") ||
        (rawRelease.inject !== undefined && !isNonEmptyStringArray(rawRelease.inject)) ||
        (rawRelease.provides !== undefined && !isNonEmptyStringArray(rawRelease.provides)) ||
        (rawRelease.requires !== undefined && !isSemverRangeRecord(rawRelease.requires)) ||
        (rawRelease.minAppVersion !== undefined &&
          (typeof rawRelease.minAppVersion !== "string" ||
            !semver.valid(rawRelease.minAppVersion))) ||
        typeof rawRelease.zipUrl !== "string" ||
        typeof rawRelease.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(rawRelease.sha256) ||
        typeof rawRelease.size !== "number" ||
        !Number.isSafeInteger(rawRelease.size) ||
        rawRelease.size <= 0
      ) {
        throw new Error(`Invalid release for plugin ${rawPlugin.id}`)
      }

      versions.push({
        version: rawRelease.version,
        apiVersion: rawRelease.apiVersion,
        ...(typeof rawRelease.minAppVersion === "string"
          ? { minAppVersion: rawRelease.minAppVersion }
          : {}),
        platforms: [...rawRelease.platforms],
        ...(rawRelease.formFactors ? { formFactors: [...rawRelease.formFactors] } : {}),
        ...(rawRelease.nativeCapabilities
          ? { nativeCapabilities: [...rawRelease.nativeCapabilities] }
          : {}),
        ...(rawRelease.hosts ? { hosts: [...rawRelease.hosts] } : {}),
        ...(typeof rawRelease.customHosts === "boolean"
          ? { customHosts: rawRelease.customHosts }
          : {}),
        ...(rawRelease.inject ? { inject: [...rawRelease.inject] } : {}),
        ...(rawRelease.provides ? { provides: [...rawRelease.provides] } : {}),
        ...(rawRelease.requires ? { requires: { ...rawRelease.requires } } : {}),
        zipUrl: rawRelease.zipUrl,
        sha256: rawRelease.sha256,
        size: rawRelease.size,
        publishedAt: typeof rawRelease.publishedAt === "string" ? rawRelease.publishedAt : "",
        ...(typeof rawRelease.changelog === "string" ? { changelog: rawRelease.changelog } : {}),
      })
    }

    plugins.push({
      id: rawPlugin.id,
      name: rawPlugin.name,
      summary: typeof rawPlugin.summary === "string" ? rawPlugin.summary : "",
      author: typeof rawPlugin.author === "string" ? rawPlugin.author : "",
      trust: rawPlugin.trust,
      ...(withdrawn !== undefined ? { withdrawn } : {}),
      ...(typeof rawPlugin.homepage === "string" ? { homepage: rawPlugin.homepage } : {}),
      ...(typeof rawPlugin.icon === "string" ? { icon: rawPlugin.icon } : {}),
      categories: Array.isArray(rawPlugin.categories)
        ? rawPlugin.categories.filter((c): c is string => typeof c === "string")
        : [],
      versions,
    })
  }

  const bundles =
    input.bundles !== undefined ? validateMarketplaceBundles(input.bundles) : undefined
  const categories =
    input.categories !== undefined ? validateMarketplaceCategories(input.categories) : undefined

  return {
    schemaVersion: 1,
    updatedAt: input.updatedAt,
    plugins,
    ...(bundles !== undefined ? { bundles } : {}),
    ...(categories !== undefined ? { categories } : {}),
  }
}

function validateMarketplaceBundles(bundles: unknown): MarketplaceBundle[] {
  if (!Array.isArray(bundles)) throw new Error("Invalid plugin market bundles")
  const ids = new Set<string>()
  const validated: MarketplaceBundle[] = []
  for (const bundle of bundles) {
    if (
      !isPlainRecord(bundle) ||
      !isNonEmptyString(bundle.id) ||
      !isNonEmptyString(bundle.name) ||
      !isNonEmptyString(bundle.schoolId) ||
      !Array.isArray(bundle.pluginIds)
    ) {
      throw new Error("Invalid plugin market bundle")
    }
    if (ids.has(bundle.id)) throw new Error(`Duplicate bundle id: ${bundle.id}`)
    ids.add(bundle.id)
    const pluginIds = new Set<string>()
    const resolvedPluginIds: string[] = []
    for (const pluginId of bundle.pluginIds) {
      if (!isNonEmptyString(pluginId)) {
        throw new Error(`Invalid plugin id in bundle ${bundle.id}`)
      }
      if (pluginIds.has(pluginId)) {
        throw new Error(`Duplicate plugin id in bundle ${bundle.id}: ${pluginId}`)
      }
      pluginIds.add(pluginId)
      resolvedPluginIds.push(pluginId)
    }
    validated.push({
      id: bundle.id,
      name: bundle.name,
      schoolId: bundle.schoolId,
      pluginIds: resolvedPluginIds,
    })
  }
  return validated
}

function validateMarketplaceCategories(categories: unknown): MarketplaceCategory[] {
  if (!Array.isArray(categories)) throw new Error("Invalid plugin market categories")
  const ids = new Set<string>()
  const validated: MarketplaceCategory[] = []
  for (const category of categories) {
    if (
      !isPlainRecord(category) ||
      !isNonEmptyString(category.id) ||
      !isPlainRecord(category.labels)
    ) {
      throw new Error("Invalid plugin market category")
    }
    const id = category.id.trim()
    if (ids.has(id)) throw new Error(`Duplicate category id: ${id}`)
    ids.add(id)

    const labelEntries = Object.entries(category.labels)
    if (labelEntries.length === 0) {
      throw new Error(`Invalid labels for category ${id}`)
    }
    const labels: Record<string, string> = {}
    for (const [locale, text] of labelEntries) {
      if (!isNonEmptyString(locale) || !isNonEmptyString(text)) {
        throw new Error(`Invalid label "${locale}" for category ${id}`)
      }
      labels[locale.trim()] = text.trim()
    }

    if (category.icon !== undefined && !isNonEmptyString(category.icon)) {
      throw new Error(`Invalid icon for category ${id}`)
    }

    validated.push({
      id,
      labels,
      ...(category.icon !== undefined ? { icon: category.icon.trim() } : {}),
    })
  }
  return validated
}
