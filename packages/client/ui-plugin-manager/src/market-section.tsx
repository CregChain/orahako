import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Compass,
  Cpu,
  Flame,
  FlaskConical,
  GraduationCap,
  Layers,
  Palette,
  Plug,
  Puzzle,
  Search,
  Skull,
  Sparkles,
  Store,
  Tag,
  Wrench,
  X,
  Zap,
} from "lucide-react"
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import semver from "semver"
import {
  selectCompatibleRelease,
  type MarketplaceBundle,
  type MarketplacePlugin,
  type PluginFormFactor,
  type PluginKind,
  type PluginLocale,
  type PluginMarketResult,
  type PluginPlatform,
  type TranslationKeyOf,
} from "@orahako/sdk"
import {
  Badge,
  Button,
  Card,
  CardContent,
  cn,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  FilterChips,
  GroupedList,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  ResponsiveModal,
  ResponsiveModalBody,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
  ResponsiveSelect,
  SettingsSection,
  Skeleton,
  Spinner,
  SwipeableTabsPanels,
  useBackHandler,
  useHaptics,
  useIsMobile,
} from "@orahako/ui-primitives"
import {
  groupByPluginCategory,
  pluginCategory,
  resolveCategoryIconName,
  resolveCategoryLabel,
  resolvePluginCategories,
  type PluginCategory,
} from "./categories"
import type { PluginsDictionary } from "./dictionary"
import {
  collectBundlePluginIds,
  formatPublishedRelative,
  matchesMarketSearch,
  pluginAppearanceRoles,
  selectRecentMarketPlugins,
  sortMarketPlugins,
  type MarketSortMode,
} from "./market-helpers"
import { exclusiveFormFactor, WithdrawnNotice } from "./shared"

type TranslateFn = (
  key: TranslationKeyOf<PluginsDictionary>,
  params?: Record<string, string | number>
) => string

type StatusKey = Extract<
  TranslationKeyOf<PluginsDictionary>,
  "registered" | "waiting" | "active" | "starting" | "disabled" | "failed"
>

const STATUS_KEYS: Readonly<Record<string, StatusKey>> = {
  registered: "registered",
  waiting: "waiting",
  active: "active",
  starting: "starting",
  disabled: "disabled",
  failed: "failed",
}

const CATEGORY_ICONS: Readonly<Record<string, ComponentType<{ className?: string }>>> = {
  palette: Palette,
  compass: Compass,
  sparkles: Sparkles,
  zap: Zap,
  "graduation-cap": GraduationCap,
  puzzle: Puzzle,
  plug: Plug,
  cpu: Cpu,
  flame: Flame,
  "flask-conical": FlaskConical,
  skull: Skull,
  wrench: Wrench,
  tag: Tag,
}

export interface MarketInstalledLookup {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly status: string
  readonly kind?: PluginKind
  readonly formFactors?: readonly PluginFormFactor[]
}

export interface MarketSectionProps {
  readonly mode?: "discover" | "categories"
  readonly initialCategory?: PluginCategory | "all"
  readonly searchOpen?: boolean
  readonly onSearchOpenChange?: (open: boolean) => void
  readonly t: TranslateFn
  readonly locale: PluginLocale
  readonly market: PluginMarketResult | undefined
  readonly marketOffline: boolean
  readonly marketError: string | undefined
  readonly compatiblePlugins: readonly MarketplacePlugin[]
  readonly recommendedBundles: readonly MarketplaceBundle[]
  readonly installedRows: readonly MarketInstalledLookup[]
  readonly availableUpdatesCount?: number
  readonly appVersion: string
  readonly platform: PluginPlatform
  readonly nativeCapabilities: readonly string[]
  readonly busyId: string | null
  readonly installing: readonly string[]
  readonly locked: boolean
  readonly pinnedInstalledIds?: ReadonlySet<string>
  readonly onResetPinnedInstalled?: () => void
  readonly onInstallRelease: (plugin: MarketplacePlugin, isUpdate: boolean) => void
  readonly onEnableBundle: (bundle: MarketplaceBundle) => void
  readonly onOpenPluginDetail?: (id: string) => void
  readonly onSwitchToInstalled?: () => void
  readonly onOpenCategories?: (category?: PluginCategory | "all") => void
  readonly renderAppearanceAction: (
    pluginId: string,
    status: string,
    pluginName: string,
    formFactors?: readonly PluginFormFactor[]
  ) => ReactNode
}

export function PluginIcon({
  icon,
  category,
  iconName,
  size = "md",
}: {
  readonly icon?: string
  readonly category: PluginCategory
  readonly iconName?: string
  readonly size?: "sm" | "md" | "lg"
}) {
  const [failedSrc, setFailedSrc] = useState<string | undefined>()
  const FallbackIcon =
    CATEGORY_ICONS[iconName ?? resolveCategoryIconName(category) ?? "puzzle"] ?? Puzzle
  const tone =
    category === "system"
      ? "bg-muted/70 text-muted-foreground"
      : "bg-primary/10 text-primary/85 dark:bg-primary/14 dark:text-primary/90"
  const boxSize =
    size === "sm"
      ? "size-8 rounded-lg"
      : size === "lg"
        ? "size-14 rounded-2xl"
        : "size-9 rounded-xl"
  const iconSize = size === "sm" ? "size-4" : size === "lg" ? "size-6" : "size-4.5"

  if (icon && icon !== failedSrc) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- external plugin icons inside package cannot use next/image
      <img
        src={icon}
        alt=""
        loading="lazy"
        onError={() => setFailedSrc(icon)}
        className={cn(boxSize, "shrink-0 bg-muted/60 object-cover")}
      />
    )
  }

  return (
    <span
      aria-hidden="true"
      className={cn("flex shrink-0 items-center justify-center", boxSize, tone)}
    >
      <FallbackIcon className={iconSize} />
    </span>
  )
}

export function MarketSection(props: MarketSectionProps) {
  const {
    mode = "categories",
    initialCategory = "all",
    searchOpen,
    onSearchOpenChange,
    t,
    locale,
    market,
    marketOffline,
    marketError,
    compatiblePlugins,
    recommendedBundles,
    installedRows,
    availableUpdatesCount = 0,
    appVersion,
    platform,
    nativeCapabilities,
    busyId,
    installing,
    locked,
    pinnedInstalledIds,
    onResetPinnedInstalled,
    onInstallRelease,
    onEnableBundle,
    onOpenPluginDetail,
    onSwitchToInstalled,
    onOpenCategories,
    renderAppearanceAction,
  } = props

  const isMobile = useIsMobile()
  const performHaptic = useHaptics()
  const currentFormFactor: PluginFormFactor = isMobile ? "mobile" : "desktop"
  const [searchQuery, setSearchQuery] = useState("")
  const [localSearchOpen, setLocalSearchOpen] = useState(false)
  const [selectedCategory, setSelectedCategory] = useState<PluginCategory | "all">(initialCategory)
  const [hideInstalled, setHideInstalled] = useState(false)
  const [sortMode, setSortMode] = useState<MarketSortMode>("recommended")
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [bundlesExpanded, setBundlesExpanded] = useState(false)
  const [activeBundle, setActiveBundle] = useState<MarketplaceBundle | null>(null)
  const [renderedBundle, setRenderedBundle] = useState<MarketplaceBundle | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const chipScrollRef = useRef<HTMLDivElement>(null)

  const effectiveSearchOpen = (searchOpen ?? localSearchOpen) || searchQuery.length > 0
  const prevSearchOpenRef = useRef(effectiveSearchOpen)

  const closeSearch = useCallback(() => {
    setSearchQuery("")
    if (onSearchOpenChange) {
      onSearchOpenChange(false)
    } else {
      setLocalSearchOpen(false)
    }
  }, [onSearchOpenChange])

  useBackHandler(closeSearch, effectiveSearchOpen)

  useEffect(() => {
    setSelectedCategory(initialCategory)
  }, [initialCategory])

  useEffect(() => {
    const opened = effectiveSearchOpen && !prevSearchOpenRef.current
    prevSearchOpenRef.current = effectiveSearchOpen
    if (!opened) return
    searchInputRef.current?.focus?.()
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo({ top: 0, behavior: "smooth" })
    }
  }, [effectiveSearchOpen])

  if (activeBundle !== null && activeBundle !== renderedBundle) {
    setRenderedBundle(activeBundle)
  }

  const installedById = useMemo(
    () => new Map(installedRows.map((row) => [row.id, row])),
    [installedRows]
  )

  const marketById = useMemo(
    () => new Map((market?.index.plugins ?? []).map((plugin) => [plugin.id, plugin])),
    [market]
  )

  const bundlePluginIds = useMemo(
    () => collectBundlePluginIds(recommendedBundles),
    [recommendedBundles]
  )

  const categories = useMemo(() => resolvePluginCategories(market?.index.categories), [market])

  const allCategoryGroups = useMemo(
    () => groupByPluginCategory(compatiblePlugins, categories),
    [compatiblePlugins, categories]
  )

  const effectiveCategory: PluginCategory | "all" =
    selectedCategory === "all" || allCategoryGroups.some((group) => group.id === selectedCategory)
      ? selectedCategory
      : "all"

  const categoryValues = useMemo(
    () => ["all", ...allCategoryGroups.map((group) => group.id)],
    [allCategoryGroups]
  )

  useEffect(() => {
    if (mode !== "categories") return
    const index = categoryValues.indexOf(effectiveCategory)
    if (index < 0) return
    const container = chipScrollRef.current
    const chipRow = container?.firstElementChild
    const activeChip = chipRow?.children?.[index] as HTMLElement | undefined
    activeChip?.scrollIntoView?.({ behavior: "smooth", block: "nearest", inline: "center" })
  }, [categoryValues, effectiveCategory, mode])

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const isFiltering =
    mode === "categories"
      ? normalizedQuery.length > 0 || effectiveCategory !== "all" || hideInstalled
      : normalizedQuery.length > 0

  const sortOptions = useMemo(
    () => ({
      sortMode: mode === "categories" ? sortMode : ("recommended" as const),
      locale,
      appVersion,
      platform,
      nativeCapabilities,
      currentFormFactor,
      installedById,
      bundlePluginIds,
      pinnedInstalledIds,
    }),
    [
      appVersion,
      bundlePluginIds,
      currentFormFactor,
      installedById,
      locale,
      mode,
      nativeCapabilities,
      pinnedInstalledIds,
      platform,
      sortMode,
    ]
  )

  const categoryChipItems = useMemo(
    () => [
      { value: "all", label: `${t("marketCategoryAll")} ${compatiblePlugins.length}` },
      ...allCategoryGroups.map((group) => ({
        value: group.id,
        label: `${resolveCategoryLabel(group.id, locale, categories)} ${group.plugins.length}`,
      })),
    ],
    [allCategoryGroups, categories, compatiblePlugins.length, locale, t]
  )

  const sortSelectItems = useMemo(
    () => [
      { value: "recommended", label: t("marketSortRecommended") },
      { value: "updated", label: t("marketSortUpdated") },
      { value: "name", label: t("marketSortName") },
    ],
    [t]
  )

  const filteredPlugins = useMemo(() => {
    const matched = compatiblePlugins.filter((plugin) => {
      if (
        mode === "categories" &&
        effectiveCategory !== "all" &&
        pluginCategory(plugin, categories) !== effectiveCategory
      ) {
        return false
      }
      if (
        mode === "categories" &&
        hideInstalled &&
        installedById.has(plugin.id) &&
        !pinnedInstalledIds?.has(plugin.id)
      ) {
        return false
      }
      if (normalizedQuery) {
        const installedKind = installedById.get(plugin.id)?.kind
        if (!matchesMarketSearch(plugin, normalizedQuery, locale, categories, installedKind)) {
          return false
        }
      }
      return true
    })
    return sortMarketPlugins(matched, sortOptions)
  }, [
    categories,
    compatiblePlugins,
    effectiveCategory,
    hideInstalled,
    installedById,
    locale,
    mode,
    normalizedQuery,
    pinnedInstalledIds,
    sortOptions,
  ])

  const filteredGroups = useMemo(
    () => groupByPluginCategory(filteredPlugins, categories),
    [categories, filteredPlugins]
  )

  const recentPlugins = useMemo(
    () =>
      selectRecentMarketPlugins(compatiblePlugins, {
        appVersion,
        platform,
        nativeCapabilities,
        bundlePluginIds,
        locale,
        limit: 5,
      }),
    [appVersion, bundlePluginIds, compatiblePlugins, locale, nativeCapabilities, platform]
  )

  const discoverAppearancePlugins = useMemo(() => {
    const matching = compatiblePlugins.filter(
      (plugin) => pluginCategory(plugin, categories) === "appearance"
    )
    return sortMarketPlugins(matching, sortOptions)
  }, [categories, compatiblePlugins, sortOptions])

  const discoverExplorePlugins = useMemo(() => {
    const matching = compatiblePlugins.filter(
      (plugin) => pluginCategory(plugin, categories) !== "appearance"
    )
    return sortMarketPlugins(matching, sortOptions)
  }, [categories, compatiblePlugins, sortOptions])

  const resetFilters = () => {
    setSearchQuery("")
    setSelectedCategory("all")
    setHideInstalled(false)
    onResetPinnedInstalled?.()
  }

  const toggleGroupExpanded = (groupId: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }

  const getBundleStats = (bundle: MarketplaceBundle) => {
    let enabledCount = 0
    for (const id of bundle.pluginIds) {
      const row = installedById.get(id)
      if (row?.status === "active" || row?.status === "starting") {
        enabledCount += 1
      }
    }
    const totalCount = bundle.pluginIds.length
    const complete = totalCount > 0 && enabledCount === totalCount
    const names = bundle.pluginIds
      .map((id) => installedById.get(id)?.name ?? marketById.get(id)?.name ?? id)
      .join(" · ")
    return { enabledCount, totalCount, complete, names }
  }

  const renderPluginContent = (
    plugin: MarketplacePlugin,
    options: {
      readonly inGrid: boolean
      readonly showFreshTag?: boolean
      readonly cardClassName?: string
    }
  ) => {
    const { inGrid, showFreshTag = false, cardClassName } = options
    const release = selectCompatibleRelease(plugin, appVersion, platform, nativeCapabilities)
    if (!release && !plugin.withdrawn) return null
    const installed = installedById.get(plugin.id)
    const hasUpdate = Boolean(
      installed && release && !plugin.withdrawn && semver.gt(release.version, installed.version)
    )
    const appearanceAction =
      installed && !hasUpdate
        ? renderAppearanceAction(
            plugin.id,
            installed.status,
            plugin.name,
            release?.formFactors ?? installed.formFactors
          )
        : null
    const exclusive = exclusiveFormFactor(release?.formFactors)
    const isPluginInstalling = installing.includes(plugin.id) || busyId === plugin.id
    const category = pluginCategory(plugin, categories)
    const categoryIconName = resolveCategoryIconName(category, categories)
    const roles = pluginAppearanceRoles(plugin, installed?.kind)
    const freshDateLabel = showFreshTag
      ? formatPublishedRelative(release?.publishedAt, t)
      : undefined

    const actionControl = appearanceAction ?? (
      <Button
        size="sm"
        disabled={locked || Boolean(plugin.withdrawn) || (Boolean(installed) && !hasUpdate)}
        onClick={() => onInstallRelease(plugin, hasUpdate)}
      >
        {isPluginInstalling && <Spinner data-icon="inline-start" />}
        {t(
          isPluginInstalling
            ? hasUpdate
              ? "updating"
              : "installing"
            : hasUpdate
              ? "update"
              : installed
                ? "installedBadge"
                : "install"
        )}
      </Button>
    )

    const body = (
      <div className={cn("flex flex-col gap-2 px-4 py-3.5", inGrid && "h-full")}>
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-market-detail={plugin.id}
            onClick={() => onOpenPluginDetail?.(plugin.id)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left transition-opacity hover:opacity-80"
          >
            <PluginIcon icon={plugin.icon} category={category} iconName={categoryIconName} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[15px] leading-snug font-medium text-foreground">
                  {plugin.name}
                </span>
                {showFreshTag && (
                  <Badge
                    variant="secondary"
                    className="h-4.5 shrink-0 bg-primary/12 px-1.5 text-[10px] font-medium text-primary dark:bg-primary/18"
                  >
                    {t(plugin.versions.length <= 1 ? "marketBadgeNew" : "marketBadgeUpdated")}
                  </Badge>
                )}
                {roles.map((role) => (
                  <Badge
                    key={role}
                    variant="secondary"
                    data-market-role={role}
                    className="h-4.5 shrink-0 px-1.5 text-[10px] font-normal"
                  >
                    {t(role === "theme" ? "marketRoleTheme" : "marketRoleShell")}
                  </Badge>
                ))}
                {plugin.trust === "unreviewed" && (
                  <Badge
                    variant="outline"
                    data-plugin-trust="unreviewed"
                    className="h-4.5 shrink-0 border-amber-500/35 bg-amber-500/12 px-1.5 text-[10px] font-medium text-amber-700 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-300"
                  >
                    {t("unreviewedBadge")}
                  </Badge>
                )}
                {plugin.withdrawn && (
                  <Badge
                    variant="outline"
                    data-plugin-withdrawn={plugin.id}
                    className="h-4.5 shrink-0 border-destructive/35 bg-destructive/10 px-1.5 text-[10px] font-medium text-destructive"
                  >
                    {t("withdrawnBadge")}
                  </Badge>
                )}
                {exclusive && (
                  <Badge variant="secondary" className="h-4.5 shrink-0 px-1.5 text-[10px]">
                    {t(exclusive === "desktop" ? "desktopOnly" : "mobileOnly")}
                  </Badge>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 font-mono text-xs text-muted-foreground">
                <span className="truncate">{plugin.author}</span>
                {release && (
                  <>
                    <span>·</span>
                    <span>
                      {hasUpdate && installed
                        ? `v${installed.version} → v${release.version}`
                        : `v${release.version}`}
                    </span>
                  </>
                )}
                {freshDateLabel && (
                  <>
                    <span>·</span>
                    <span className="font-sans">{freshDateLabel}</span>
                  </>
                )}
              </div>
            </div>
          </button>
          <div className="shrink-0">{actionControl}</div>
        </div>
        {plugin.summary && (
          <button
            type="button"
            onClick={() => onOpenPluginDetail?.(plugin.id)}
            className="line-clamp-2 w-full cursor-pointer text-left text-xs leading-relaxed text-muted-foreground transition-opacity hover:opacity-80"
          >
            {plugin.summary}
          </button>
        )}
        {plugin.withdrawn && (
          <WithdrawnNotice
            withdrawn={plugin.withdrawn}
            message={t("withdrawnReasonPrefix", { reason: plugin.withdrawn.reason })}
            t={t}
            onOpenReplacement={onOpenPluginDetail}
            className="py-2"
            dataAttr={{ "data-market-withdrawn-notice": plugin.id }}
          />
        )}
      </div>
    )

    if (inGrid) {
      return (
        <Card key={plugin.id} className={cn("py-0", cardClassName)}>
          <CardContent className="h-full p-0">{body}</CardContent>
        </Card>
      )
    }

    return <div key={plugin.id}>{body}</div>
  }

  const renderCollapsibleGroup = (options: {
    readonly groupId: string
    readonly title: string
    readonly plugins: readonly MarketplacePlugin[]
    readonly canFold: boolean
    readonly headerAction?: ReactNode
    readonly dataAttr?: Record<string, string>
  }) => {
    const { groupId, title, plugins, canFold, headerAction, dataAttr } = options
    if (plugins.length === 0) return null
    const foldLimit = isMobile ? 3 : 4
    const isExpanded = expandedGroups.has(groupId)
    const shouldFold = canFold && plugins.length > foldLimit + 1
    const visiblePlugins = shouldFold && !isExpanded ? plugins.slice(0, foldLimit) : plugins
    const remainingCount = plugins.length - visiblePlugins.length

    const toggleLabel =
      shouldFold && !isExpanded
        ? t("marketExpandGroup", { count: remainingCount })
        : t("marketCollapseGroup")

    const titleNode = headerAction ? (
      <div className="flex items-center justify-between gap-2">
        <span>{title}</span>
        {headerAction}
      </div>
    ) : (
      title
    )

    return (
      <SettingsSection key={groupId} title={titleNode} {...dataAttr}>
        {isMobile ? (
          <GroupedList inset="edge">
            {visiblePlugins.map((plugin) => renderPluginContent(plugin, { inGrid: false }))}
            {shouldFold && (
              <button
                type="button"
                data-market-group-toggle={groupId}
                onClick={() => toggleGroupExpanded(groupId)}
                className="flex w-full cursor-pointer items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-medium text-primary transition-colors active:bg-muted/60"
              >
                <span>{toggleLabel}</span>
                {isExpanded ? (
                  <ChevronUp className="size-3.5" />
                ) : (
                  <ChevronDown className="size-3.5" />
                )}
              </button>
            )}
          </GroupedList>
        ) : (
          <div className="flex flex-col gap-2.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {visiblePlugins.map((plugin) => renderPluginContent(plugin, { inGrid: true }))}
            </div>
            {shouldFold && (
              <div className="flex justify-center">
                <Button
                  size="sm"
                  variant="ghost"
                  data-market-group-toggle={groupId}
                  onClick={() => toggleGroupExpanded(groupId)}
                  className="h-8 rounded-full px-3 text-xs text-muted-foreground hover:text-foreground"
                >
                  <span>{toggleLabel}</span>
                  {isExpanded ? (
                    <ChevronUp className="size-3.5" />
                  ) : (
                    <ChevronDown className="size-3.5" />
                  )}
                </Button>
              </div>
            )}
          </div>
        )}
      </SettingsSection>
    )
  }

  const singleBundle = recommendedBundles.length === 1
  const allBundlesComplete =
    recommendedBundles.length > 0 &&
    recommendedBundles.every((bundle) => getBundleStats(bundle).complete)
  const showCollapsedBundles = allBundlesComplete && !bundlesExpanded

  const modalBundle = activeBundle ?? renderedBundle
  const modalBundleStats = modalBundle ? getBundleStats(modalBundle) : null

  const searchBar =
    market && compatiblePlugins.length > 0 && effectiveSearchOpen ? (
      <div className="flex items-center gap-2" data-market-search-bar="">
        <InputGroup className="h-9 flex-1 rounded-xl bg-card">
          <InputGroupAddon align="inline-start">
            <Search className="size-4" />
          </InputGroupAddon>
          <InputGroupInput
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault()
                closeSearch()
              }
            }}
            placeholder={t("marketSearchPlaceholder")}
            aria-label={t("marketSearchPlaceholder")}
            data-market-search=""
          />
          {searchQuery.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("marketClearSearch")}
                data-market-search-clear=""
                onClick={() => setSearchQuery("")}
              >
                <X className="size-3.5" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-market-search-cancel=""
          onClick={closeSearch}
          className="h-9 shrink-0 rounded-xl px-2.5 text-sm text-muted-foreground hover:text-foreground"
        >
          {t("marketSearchCancel")}
        </Button>
      </div>
    ) : null

  const bundlesSection = !isFiltering && recommendedBundles.length > 0 && (
    <>
      {showCollapsedBundles ? (
        <Card className="py-0" data-market-bundles="" data-market-bundles-collapsed="">
          <CardContent className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden="true"
                className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary/85 dark:bg-primary/14 dark:text-primary/90"
              >
                <Layers className="size-4" />
              </span>
              <span className="truncate text-sm font-medium text-foreground">
                {t("marketBundlesCompleted")}
              </span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              data-market-bundles-toggle=""
              onClick={() => setBundlesExpanded(true)}
              className="h-7 shrink-0 rounded-full px-2.5 text-xs text-muted-foreground"
            >
              {t("marketBundlesExpand")}
              <ChevronDown className="size-3.5" />
            </Button>
          </CardContent>
        </Card>
      ) : (
        <SettingsSection
          title={
            allBundlesComplete ? (
              <div className="flex items-center justify-between gap-2">
                <span>{t("recommendedBundles")}</span>
                <button
                  type="button"
                  data-market-bundles-toggle=""
                  onClick={() => setBundlesExpanded(false)}
                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                >
                  {t("marketBundlesCollapse")}
                  <ChevronUp className="size-3" />
                </button>
              </div>
            ) : (
              t("recommendedBundles")
            )
          }
          data-market-bundles=""
        >
          <div
            data-swipe-ignore={singleBundle ? undefined : ""}
            className={
              singleBundle
                ? "block"
                : "-mx-1 flex touch-auto snap-x snap-mandatory [scrollbar-width:none] gap-3 overflow-x-auto px-1 py-0.5 md:mx-0 md:grid md:grid-cols-2 md:overflow-visible md:px-0 md:py-0 [&::-webkit-scrollbar]:hidden"
            }
          >
            {recommendedBundles.map((bundle) => {
              const { enabledCount, totalCount, complete, names } = getBundleStats(bundle)
              return (
                <Card
                  key={bundle.id}
                  data-market-bundle={bundle.id}
                  className={cn(
                    "py-0",
                    singleBundle
                      ? "w-full"
                      : "max-w-[300px] min-w-[260px] shrink-0 snap-start md:max-w-none md:min-w-0"
                  )}
                >
                  <CardContent className="flex h-full flex-col justify-between gap-3 p-4">
                    <button
                      type="button"
                      data-market-bundle-detail={bundle.id}
                      onClick={() => setActiveBundle(bundle)}
                      className="group flex w-full cursor-pointer items-start gap-3 text-left transition-opacity hover:opacity-85"
                    >
                      <span
                        aria-hidden="true"
                        className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary/85 dark:bg-primary/14 dark:text-primary/90"
                      >
                        <Layers className="size-4.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[15px] font-medium text-foreground">
                            {bundle.name}
                          </span>
                          <Badge
                            variant="secondary"
                            className="h-5 shrink-0 rounded-full px-1.5 text-[10px] font-normal"
                          >
                            {t("bundlePluginCount", { count: totalCount })}
                          </Badge>
                        </div>
                        <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {names}
                        </p>
                      </div>
                      <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground/70 transition-transform group-hover:translate-x-0.5" />
                    </button>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-xs text-muted-foreground">
                        {t("bundleEnabledProgress", {
                          enabled: enabledCount,
                          total: totalCount,
                        })}
                      </span>
                      <Button
                        size="sm"
                        disabled={complete || locked}
                        onClick={() => onEnableBundle(bundle)}
                      >
                        {busyId === bundle.id && <Spinner data-icon="inline-start" />}
                        {t(
                          busyId === bundle.id
                            ? "bundleWorking"
                            : complete
                              ? "bundleComplete"
                              : "enableBundle"
                        )}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )
            })}
          </div>
        </SettingsSection>
      )}
    </>
  )

  const categoryResultsContent = (
    <>
      {market && compatiblePlugins.length > 0 && filteredGroups.length === 0 && (
        <Empty data-market-empty-filter="">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Search />
            </EmptyMedia>
            <EmptyTitle>{t("marketNoMatches")}</EmptyTitle>
            <EmptyDescription>{t("marketNoMatchesDesc")}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="outline" onClick={resetFilters}>
              {t("marketResetFilters")}
            </Button>
          </EmptyContent>
        </Empty>
      )}

      {(mode === "categories" || isFiltering) &&
        filteredGroups.map((group) =>
          renderCollapsibleGroup({
            groupId: group.id,
            title: resolveCategoryLabel(group.id, locale, categories),
            plugins: group.plugins,
            canFold: mode === "categories" && !isFiltering,
            dataAttr: { "data-market-group": group.id },
          })
        )}
    </>
  )

  return (
    <div className="flex flex-col gap-5">
      {market && compatiblePlugins.length > 0 && (searchBar || mode === "categories") && (
        <div className="flex flex-col gap-3">
          {searchBar}
          {mode === "categories" && (
            <>
              {allCategoryGroups.length > 1 && (
                <div
                  ref={chipScrollRef}
                  data-market-category-filter=""
                  data-swipe-ignore=""
                  className="-mx-1 touch-auto [scrollbar-width:none] overflow-x-auto px-1 py-0.5 [&::-webkit-scrollbar]:hidden"
                >
                  <FilterChips
                    items={categoryChipItems}
                    value={effectiveCategory}
                    onChange={(next) => setSelectedCategory(next as PluginCategory | "all")}
                    className="flex-nowrap sm:flex-wrap [&>button]:shrink-0"
                  />
                </div>
              )}
              <div data-market-toolbar="" className="flex items-center justify-between gap-2.5">
                <button
                  type="button"
                  data-market-hide-installed=""
                  aria-pressed={hideInstalled}
                  onClick={() => {
                    onResetPinnedInstalled?.()
                    setHideInstalled((prev) => !prev)
                  }}
                  className={cn(
                    "inline-flex h-8 shrink-0 cursor-pointer items-center rounded-full border px-3 text-xs font-medium transition-colors",
                    hideInstalled
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-foreground active:bg-muted/60"
                  )}
                >
                  {t("marketHideInstalled")}
                </button>
                <div className="min-w-0 shrink-0">
                  <ResponsiveSelect
                    value={sortMode}
                    onValueChange={(next) => setSortMode(next as MarketSortMode)}
                    items={sortSelectItems}
                    title={t("marketSortLabel")}
                    ariaLabel={t("marketSortLabel")}
                    className="h-8 w-auto min-w-[112px] rounded-full px-3 text-xs"
                  />
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {marketOffline && (
        <p className="rounded-xl bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-300">
          {t("staleMarket")}
        </p>
      )}
      {marketError && <p className="text-sm text-destructive">{marketError}</p>}
      {!market && !marketError && <Skeleton className="h-28 w-full rounded-2xl" />}

      {mode === "discover" && !isFiltering && availableUpdatesCount > 0 && onSwitchToInstalled && (
        <div
          data-market-updates-banner=""
          className="flex items-center justify-between gap-3 rounded-2xl bg-primary/10 px-4 py-2.5 text-xs dark:bg-primary/14"
        >
          <span className="font-medium text-primary">
            {t("marketUpdatesAvailable", { count: availableUpdatesCount })}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={onSwitchToInstalled}
            className="h-7 shrink-0 rounded-full px-2.5 text-xs text-primary hover:bg-primary/12 hover:text-primary"
          >
            {t("marketViewUpdates")}
            <ArrowRight className="size-3.5" />
          </Button>
        </div>
      )}

      {bundlesSection}

      {market && compatiblePlugins.length === 0 && (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Store />
            </EmptyMedia>
            <EmptyTitle>{t("noMarket")}</EmptyTitle>
            <EmptyDescription>{t("noMarketDesc")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}

      {mode === "discover" && !isFiltering && market && compatiblePlugins.length > 0 && (
        <>
          {recentPlugins.length > 0 && (
            <SettingsSection title={t("marketDiscoverRecent")} data-market-recent="">
              <div
                data-swipe-ignore=""
                className="-mx-1 flex touch-auto snap-x snap-mandatory [scrollbar-width:none] gap-3 overflow-x-auto px-1 py-0.5 md:mx-0 md:grid md:grid-cols-2 md:overflow-visible md:px-0 md:py-0 [&::-webkit-scrollbar]:hidden"
              >
                {recentPlugins.map((plugin) =>
                  renderPluginContent(plugin, {
                    inGrid: true,
                    showFreshTag: true,
                    cardClassName:
                      "max-w-[300px] min-w-[268px] shrink-0 snap-start md:max-w-none md:min-w-0",
                  })
                )}
              </div>
            </SettingsSection>
          )}

          {renderCollapsibleGroup({
            groupId: "discover-appearance",
            title: t("marketDiscoverAppearance"),
            plugins: discoverAppearancePlugins,
            canFold: true,
            dataAttr: { "data-market-discover-appearance": "" },
            headerAction: onOpenCategories ? (
              <button
                type="button"
                onClick={() => onOpenCategories("appearance")}
                className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] font-medium text-primary hover:opacity-80"
              >
                {t("marketBrowseAll")}
                <ChevronRight className="size-3" />
              </button>
            ) : undefined,
          })}

          {renderCollapsibleGroup({
            groupId: "discover-explore",
            title: t("marketDiscoverExplore"),
            plugins: discoverExplorePlugins,
            canFold: true,
            dataAttr: { "data-market-discover-explore": "" },
            headerAction: onOpenCategories ? (
              <button
                type="button"
                onClick={() => onOpenCategories("all")}
                className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] font-medium text-primary hover:opacity-80"
              >
                {t("marketBrowseAll")}
                <ChevronRight className="size-3" />
              </button>
            ) : undefined,
          })}
        </>
      )}

      {mode === "categories" && market && compatiblePlugins.length > 0 ? (
        <SwipeableTabsPanels
          values={categoryValues}
          value={effectiveCategory}
          onValueChange={(next) => {
            if (next !== effectiveCategory) {
              performHaptic("segmentTick")
              setSelectedCategory(next as PluginCategory | "all")
            }
          }}
          disabled={allCategoryGroups.length <= 1}
          className="min-h-[calc(100dvh-16rem)] md:min-h-0"
        >
          <div className="flex flex-col gap-5">{categoryResultsContent}</div>
        </SwipeableTabsPanels>
      ) : (
        categoryResultsContent
      )}

      <ResponsiveModal
        open={activeBundle !== null}
        onOpenChange={(open) => {
          if (!open) setActiveBundle(null)
        }}
      >
        {modalBundle && modalBundleStats && (
          <ResponsiveModalContent className="sm:max-w-md" data-market-bundle-modal={modalBundle.id}>
            <ResponsiveModalHeader>
              <ResponsiveModalTitle>{modalBundle.name}</ResponsiveModalTitle>
              <ResponsiveModalDescription>
                {t("bundleDetailDesc", { count: modalBundleStats.totalCount })}
              </ResponsiveModalDescription>
            </ResponsiveModalHeader>
            <ResponsiveModalBody>
              <GroupedList inset="icon">
                {modalBundle.pluginIds.map((pluginId) => {
                  const installed = installedById.get(pluginId)
                  const marketPlugin = marketById.get(pluginId)
                  const name = installed?.name ?? marketPlugin?.name ?? pluginId
                  const summary = marketPlugin?.summary
                  const category = marketPlugin
                    ? pluginCategory(marketPlugin, categories)
                    : "general"
                  const categoryIconName = resolveCategoryIconName(category, categories)
                  const statusLabel = installed
                    ? t(STATUS_KEYS[installed.status] ?? "disabled")
                    : t("bundlePluginNotInstalled")
                  const isActive =
                    installed?.status === "active" || installed?.status === "starting"

                  return (
                    <button
                      key={pluginId}
                      type="button"
                      data-bundle-plugin-item={pluginId}
                      onClick={() => {
                        setActiveBundle(null)
                        onOpenPluginDetail?.(pluginId)
                      }}
                      className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/60"
                    >
                      <PluginIcon
                        icon={marketPlugin?.icon}
                        category={category}
                        iconName={categoryIconName}
                        size="sm"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[15px] font-medium text-foreground">
                            {name}
                          </span>
                          <Badge
                            variant={isActive ? "secondary" : "outline"}
                            className="h-4.5 shrink-0 rounded-full px-1.5 text-[10px] font-normal"
                          >
                            {statusLabel}
                          </Badge>
                        </div>
                        {summary && (
                          <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                            {summary}
                          </p>
                        )}
                      </div>
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground/70" />
                    </button>
                  )
                })}
              </GroupedList>
            </ResponsiveModalBody>
            <ResponsiveModalFooter>
              <Button
                disabled={modalBundleStats.complete || locked}
                onClick={() => onEnableBundle(modalBundle)}
              >
                {busyId === modalBundle.id && <Spinner data-icon="inline-start" />}
                {t(
                  busyId === modalBundle.id
                    ? "bundleWorking"
                    : modalBundleStats.complete
                      ? "bundleComplete"
                      : "enableBundle"
                )}
              </Button>
            </ResponsiveModalFooter>
          </ResponsiveModalContent>
        )}
      </ResponsiveModal>
    </div>
  )
}
