import type { MarketplaceCategory, PluginKind, PluginLocale } from "@orahako/sdk"

export type PluginCategory = string

export interface PluginCategoryInput {
  readonly kind?: PluginKind
  readonly required?: boolean
  readonly categories?: readonly string[]
}

/**
 * Built-in fallback definitions for core categories used offline, in the
 * installed list, or when a custom market index omits `categories`.
 */
export const DEFAULT_CATEGORIES: readonly MarketplaceCategory[] = [
  { id: "appearance", labels: { zh: "外观", en: "Appearance" }, icon: "palette" },
  { id: "campus", labels: { zh: "校园生活", en: "Campus Life" }, icon: "compass" },
  { id: "toybox", labels: { zh: "玩具箱", en: "Toybox" }, icon: "sparkles" },
  { id: "academic", labels: { zh: "教务", en: "Academic" }, icon: "graduation-cap" },
  { id: "general", labels: { zh: "功能", en: "Features" }, icon: "puzzle" },
  { id: "provider", labels: { zh: "提供商", en: "Providers" }, icon: "plug" },
  { id: "system", labels: { zh: "系统", en: "System" }, icon: "cpu" },
]

const DEFAULT_CATEGORIES_BY_ID = new Map(
  DEFAULT_CATEGORIES.map((category) => [category.id, category])
)

/**
 * Merge server-published categories with built-in defaults so core categories
 * (`appearance`, `academic`, `general`, `provider`, `system`) are always
 * available even offline or when omitted by a custom market index.
 */
export function resolvePluginCategories(
  marketCategories?: readonly MarketplaceCategory[]
): readonly MarketplaceCategory[] {
  if (!marketCategories || marketCategories.length === 0) {
    return DEFAULT_CATEGORIES
  }
  const seen = new Set<string>()
  const merged: MarketplaceCategory[] = []
  for (const category of marketCategories) {
    if (seen.has(category.id)) continue
    seen.add(category.id)
    const fallback = DEFAULT_CATEGORIES_BY_ID.get(category.id)
    merged.push({
      id: category.id,
      labels: fallback ? { ...fallback.labels, ...category.labels } : category.labels,
      ...(category.icon !== undefined
        ? { icon: category.icon }
        : fallback?.icon !== undefined
          ? { icon: fallback.icon }
          : {}),
    })
  }
  for (const fallback of DEFAULT_CATEGORIES) {
    if (!seen.has(fallback.id)) merged.push(fallback)
  }
  return merged
}

export function pluginCategory(
  plugin: PluginCategoryInput,
  categories?: readonly MarketplaceCategory[]
): PluginCategory {
  if (plugin.kind === "provider" || plugin.categories?.includes("provider")) {
    return "provider"
  }
  if (
    plugin.kind === "theme" ||
    plugin.kind === "shell" ||
    plugin.categories?.includes("appearance") ||
    plugin.categories?.includes("theme") ||
    plugin.categories?.includes("shell")
  ) {
    return "appearance"
  }
  if (plugin.kind === "runtime" || plugin.required || plugin.categories?.includes("system")) {
    return "system"
  }
  const resolved = resolvePluginCategories(categories)
  for (const category of resolved) {
    if (plugin.categories?.includes(category.id)) {
      return category.id
    }
  }
  return "general"
}

export function groupByPluginCategory<T extends PluginCategoryInput>(
  plugins: readonly T[],
  categories?: readonly MarketplaceCategory[]
): Array<{ readonly id: PluginCategory; readonly plugins: T[] }> {
  const resolved = resolvePluginCategories(categories)
  return resolved.flatMap((category) => {
    const matching = plugins.filter((plugin) => pluginCategory(plugin, resolved) === category.id)
    return matching.length > 0 ? [{ id: category.id, plugins: matching }] : []
  })
}

export function resolveCategoryLabel(
  categoryId: PluginCategory,
  locale: PluginLocale,
  categories?: readonly MarketplaceCategory[]
): string {
  const resolved = resolvePluginCategories(categories)
  const entry = resolved.find((category) => category.id === categoryId)
  if (!entry) return categoryId
  return (
    entry.labels[locale] ??
    entry.labels.en ??
    entry.labels.zh ??
    Object.values(entry.labels)[0] ??
    categoryId
  )
}

export function resolveCategoryIconName(
  categoryId: PluginCategory,
  categories?: readonly MarketplaceCategory[]
): string | undefined {
  const resolved = resolvePluginCategories(categories)
  return resolved.find((category) => category.id === categoryId)?.icon
}
