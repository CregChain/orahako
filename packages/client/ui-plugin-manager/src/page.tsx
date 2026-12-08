import { Download, Package, Puzzle, RefreshCw, Trash2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import {
  findAvailableUpdates,
  loadCachedPluginMarket,
  loadPluginMarket,
  selectCompatibleRelease,
  type AvailablePluginUpdate,
  type DerivedComponentProps,
  type InstalledPluginSummary,
  type MarketplaceBundle,
  type MarketplaceIndex,
  type MarketplacePlugin,
  type MarketplacePluginWithdrawn,
  type MarketplaceRelease,
  type ObservableSource,
  type PluginEnvironmentSnapshot,
  type PluginFormFactor,
  type PluginHostPreferenceSnapshot,
  type PluginKind,
  type PluginManagerState,
  type PluginManifest,
  type PluginMarketResult,
  type PluginPlatform,
  type PluginUIServiceSnapshot,
  type RouteLocation,
  type SlotComponent,
  type TranslationKeyOf,
} from "@orahako/sdk"
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  GroupedList,
  SettingsSection,
  Spinner,
  Switch,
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
import type { PluginManagerActivitySnapshot, PluginManagerTab } from "./controller"
import { PluginDetailContent } from "./detail-page"
import type { PluginsDictionary } from "./dictionary"
import { MarketSection, PluginIcon } from "./market-section"
import {
  confirmExclusiveFormFactor,
  exclusiveFormFactor,
  InstallConfirmDialog,
  renderPluginAppearanceAction,
  WithdrawnNotice,
} from "./shared"
import type { PluginManagerPreferencesStore } from "./store"

const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

const TAB_ORDER: Readonly<Record<PluginManagerTab, number>> = {
  discover: 0,
  categories: 1,
  installed: 2,
}

const TAB_TRANSITION_STYLE = `
@keyframes orahako-pm-tab-next {
  from {
    opacity: 0;
    transform: translate3d(20px, 0, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
@keyframes orahako-pm-tab-prev {
  from {
    opacity: 0;
    transform: translate3d(-20px, 0, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
[data-plugin-tab-transition="next"] {
  animation: orahako-pm-tab-next 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
[data-plugin-tab-transition="prev"] {
  animation: orahako-pm-tab-prev 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
@media (prefers-reduced-motion: reduce) {
  [data-plugin-tab-transition] {
    animation: none;
  }
}
`.trim()

export interface PluginsPageInject {
  readonly enablePlugin: (id: string) => Promise<void>
  readonly disablePlugin: (id: string) => void
  readonly isProtected: (id: string) => boolean
  readonly refreshPackages: () => Promise<readonly InstalledPluginSummary[]>
  readonly runAction: (id: string, task: () => Promise<unknown>) => Promise<void>
  readonly installPackage: (input: Uint8Array | ArrayBuffer | Blob) => Promise<PluginManifest>
  readonly uninstallPlugin: (id: string) => Promise<void>
  readonly installFromUrl: (
    url: string,
    sha256: string,
    expected: { id: string; version: string; label?: string }
  ) => Promise<PluginManifest>
  readonly applyPluginBundle: (
    pluginIds: readonly string[],
    index: MarketplaceIndex,
    marketBaseUrl: string
  ) => Promise<PluginManifest>
  readonly getMarketUrl: () => string | undefined
  readonly getAppVersion: () => string
  readonly getNativeCapabilities: () => readonly string[]
  readonly getLoadErrors: () => ReadonlyMap<string, string>
  readonly getActiveShell: () => string | undefined
  readonly setActiveShell: (shellId: string | undefined) => void
  readonly getDefaultShell?: () => string | undefined
  readonly getActiveTheme?: () => string | undefined
  readonly setActiveTheme?: (themeId: string | undefined) => void
  readonly openThemeSettings?: () => void
  readonly openPluginDetail?: (id: string) => void
  readonly setActiveTab?: (tab: PluginManagerTab) => void
  readonly setSearchOpen?: (open: boolean) => void
  readonly switchTab?: (tab: PluginManagerTab) => void
  readonly setHasUpdates?: (hasUpdates: boolean) => void
  readonly markSessionInstalled?: (id: string) => void
  readonly clearSessionInstalled?: (id?: string) => void
  readonly isSafeMode: () => boolean
  readonly getPlatform: () => PluginPlatform
  readonly confirmUninstall?: (message: string) => boolean
  readonly registerPullRefresh?: (handler: (() => Promise<void>) | undefined) => void
  readonly hooks: {
    readonly location: ObservableSource<RouteLocation>
    readonly states: ObservableSource<readonly PluginManagerState[]>
    readonly ui: ObservableSource<PluginUIServiceSnapshot>
    readonly environment: ObservableSource<PluginEnvironmentSnapshot>
    readonly preference: ObservableSource<PluginHostPreferenceSnapshot>
    /** Plugin ids with an install in flight, owned by the host so it survives remounts. */
    readonly installing: ObservableSource<readonly string[]>
    /** Plugin-scoped mutation busy state and persisted package summaries. */
    readonly activity: ObservableSource<PluginManagerActivitySnapshot>
  }
}

export type PluginsPageProps = DerivedComponentProps<
  Record<string, never>,
  PluginsDictionary,
  undefined,
  PluginManagerPreferencesStore,
  PluginsPageInject
>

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

function isSupportedFeature(
  supportedPlugins: readonly string[] | undefined,
  manifest: Pick<PluginManifest, "id" | "kind" | "required" | "providerIndependent">
): boolean {
  if (manifest.kind !== "feature") return true
  if (manifest.required || manifest.providerIndependent) return true
  return supportedPlugins === undefined || supportedPlugins.includes(manifest.id)
}

interface InstalledRow {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly kind: PluginKind
  readonly categories?: readonly string[]
  readonly formFactors?: readonly PluginFormFactor[]
  readonly required?: boolean
  readonly source: "builtin" | "external"
  readonly protected: boolean
  readonly supported: boolean
  readonly status: string
  readonly error?: string
  readonly withdrawn?: MarketplacePluginWithdrawn
}

export const PluginsPage: SlotComponent<PluginsPageProps> = (props) => {
  const {
    t,
    locale,
    useStore,
    actions,
    enablePlugin,
    disablePlugin,
    isProtected,
    refreshPackages,
    runAction,
    installPackage,
    uninstallPlugin,
    installFromUrl,
    applyPluginBundle,
    getMarketUrl,
    getAppVersion,
    getNativeCapabilities,
    getLoadErrors,
    getActiveShell,
    setActiveShell,
    getDefaultShell,
    getActiveTheme,
    setActiveTheme,
    openThemeSettings,
    openPluginDetail,
    setActiveTab: setControllerTab,
    setSearchOpen,
    switchTab: injectSwitchTab,
    setHasUpdates,
    markSessionInstalled,
    clearSessionInstalled,
    isSafeMode,
    getPlatform,
    confirmUninstall,
    registerPullRefresh,
    useLocation,
    useStates,
    useUi,
    useEnvironment,
    usePreference,
  } = props

  const location = useLocation()
  const states = useStates()
  const uiSnapshot = useUi()
  const environment = useEnvironment()
  const preference = usePreference()
  const autoCheckUpdates = useStore((s) => s.autoCheckUpdates)
  const lastUpdateCheck = useStore((s) => s.lastUpdateCheck)
  const showSystemPlugins = useStore((s) => s.showSystemPlugins)
  const marketEnabled = preference.marketEnabled ?? false
  const customMarketUrl = preference.customMarketUrl ?? ""
  const [defaultMarketUrl] = useState(() => getMarketUrl())
  const marketUrl = marketEnabled ? customMarketUrl.trim() || defaultMarketUrl : undefined

  const [market, setMarket] = useState<PluginMarketResult | undefined>(() =>
    marketUrl ? loadCachedPluginMarket(marketUrl) : undefined
  )
  // Only show the offline fallback notice when a network request actually failed
  // and fell back to cache — never simply because initial state hydrated from cache.
  const [marketOffline, setMarketOffline] = useState(false)
  const [marketError, setMarketError] = useState<string | undefined>()
  const [checking, setChecking] = useState(false)
  const [fallbackTab, setFallbackTab] = useState<PluginManagerTab>("installed")
  const [categoriesInitialCategory, setCategoriesInitialCategory] = useState<
    PluginCategory | "all"
  >("all")
  const [pendingInstall, setPendingInstall] = useState<{
    plugin: MarketplacePlugin
    release: MarketplaceRelease
    isUpdate: boolean
  } | null>(null)
  const [detailPluginId, setDetailPluginId] = useState<string | null>(null)
  const [renderedDetailId, setRenderedDetailId] = useState<string | null>(null)
  if (detailPluginId !== null && detailPluginId !== renderedDetailId) {
    setRenderedDetailId(detailPluginId)
  }
  const checkingRef = useRef(false)
  const initialFetchUrlRef = useRef<string | undefined>(undefined)

  const {
    busyId,
    packages,
    activeTab: controllerTab,
    searchOpen,
    sessionInstalledIds,
  } = props.useActivity()
  const pinnedInstalledIds = useMemo(() => new Set(sessionInstalledIds), [sessionInstalledIds])
  const onPluginsRoute =
    location.route === "plugins" ||
    (location.pluginId === "orahako.plugin-manager" && (location.pageId ?? "plugins") === "plugins")
  const rawRouteTab = location.params?.tab
  const routeTab: PluginManagerTab | undefined =
    rawRouteTab === "discover" || rawRouteTab === "categories" || rawRouteTab === "installed"
      ? rawRouteTab
      : onPluginsRoute
        ? "installed"
        : undefined
  const activeTab: PluginManagerTab = !marketUrl
    ? "installed"
    : (routeTab ?? (setControllerTab ? controllerTab : fallbackTab))

  const [tabTransition, setTabTransition] = useState<{
    readonly tab: PluginManagerTab
    readonly dir: "next" | "prev" | "none"
  }>({ tab: activeTab, dir: "none" })

  if (tabTransition.tab !== activeTab) {
    const dir = TAB_ORDER[activeTab] > TAB_ORDER[tabTransition.tab] ? "next" : "prev"
    setTabTransition({ tab: activeTab, dir })
  }

  useEffect(() => {
    if (tabTransition.dir === "none") return
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo(0, 0)
    }
  }, [activeTab, tabTransition.dir])

  const switchTab = (next: PluginManagerTab): void => {
    if (injectSwitchTab) {
      injectSwitchTab(next)
    } else if (setControllerTab) {
      setControllerTab(next)
    } else {
      setFallbackTab(next)
    }
  }
  const installing = props.useInstalling()
  // Plugin- and host-owned states survive page remounts while actions are in flight.
  const locked = busyId !== null || installing.length > 0
  const platform = getPlatform()
  const isMobile = useIsMobile()
  const currentFormFactor: PluginFormFactor = isMobile ? "mobile" : "desktop"
  const appVersion = getAppVersion()
  const nativeCapabilities = getNativeCapabilities()
  const loadErrors = getLoadErrors()
  const safeMode = isSafeMode()

  const activeShellId = preference.activeShell ?? getActiveShell() ?? getDefaultShell?.()
  const activeThemeId = preference.activeTheme ?? getActiveTheme?.() ?? ""

  const refreshMarket = useCallback(async () => {
    if (checkingRef.current) return
    checkingRef.current = true
    setChecking(true)
    setMarketError(undefined)
    try {
      if (!marketUrl) {
        throw new Error("The active composition does not provide a plugin market")
      }
      const resolved = await loadPluginMarket(marketUrl)
      setMarket(resolved)
      setMarketOffline(resolved.stale)
      if (!resolved.stale) actions.setLastUpdateCheck(Date.now())
    } catch (error) {
      setMarketOffline(false)
      setMarketError(error instanceof Error ? error.message : String(error))
    } finally {
      checkingRef.current = false
      setChecking(false)
    }
  }, [actions, marketUrl])

  useEffect(() => {
    setMarket(marketUrl ? loadCachedPluginMarket(marketUrl) : undefined)
    setMarketOffline(false)
    setMarketError(undefined)
    if (!marketUrl) {
      setControllerTab?.("installed")
    }
  }, [marketUrl, setControllerTab])

  useEffect(() => {
    void refreshPackages().catch((error) => {
      toast.error(error instanceof Error ? error.message : String(error))
    })
    if (!marketUrl) return
    const needsInitialFetch =
      initialFetchUrlRef.current !== marketUrl && !loadCachedPluginMarket(marketUrl)
    const autoCheckDue = autoCheckUpdates && Date.now() - lastUpdateCheck >= AUTO_CHECK_INTERVAL_MS
    if (needsInitialFetch || autoCheckDue) {
      initialFetchUrlRef.current = marketUrl
      void refreshMarket()
    }
  }, [autoCheckUpdates, lastUpdateCheck, marketUrl, refreshMarket, refreshPackages])

  useEffect(() => {
    if (!registerPullRefresh) return
    registerPullRefresh(async () => {
      await Promise.all([
        refreshPackages().catch((error) => {
          toast.error(error instanceof Error ? error.message : String(error))
        }),
        marketUrl ? refreshMarket() : Promise.resolve(),
      ])
    })
    return () => registerPullRefresh(undefined)
  }, [marketUrl, refreshMarket, refreshPackages, registerPullRefresh])

  const askConfirmFormFactor = (name: string, formFactors?: readonly PluginFormFactor[]): boolean =>
    confirmExclusiveFormFactor({
      name,
      formFactors,
      currentFormFactor,
      t,
      confirmPrompt: confirmUninstall,
    })

  async function executeInstallRelease(
    plugin: MarketplacePlugin,
    release: MarketplaceRelease
  ): Promise<void> {
    if (!marketUrl) return
    await runAction(plugin.id, async () => {
      await installFromUrl(new URL(release.zipUrl, marketUrl).toString(), release.sha256, {
        id: plugin.id,
        version: release.version,
        label: plugin.name,
      })
      markSessionInstalled?.(plugin.id)
      toast.success(t("installedSuccess", { name: plugin.name }))
    })
  }

  async function handleInstallRelease(plugin: MarketplacePlugin, isUpdate = false): Promise<void> {
    if (!marketUrl || plugin.withdrawn) return
    const release = selectCompatibleRelease(plugin, appVersion, platform, nativeCapabilities)
    if (!release) return
    if (!askConfirmFormFactor(plugin.name, release.formFactors)) return
    const hasDeclaredHosts = Boolean(release.hosts && release.hosts.length > 0)
    if (hasDeclaredHosts || Boolean(release.customHosts) || plugin.trust === "unreviewed") {
      setPendingInstall({ plugin, release, isUpdate })
      return
    }
    await executeInstallRelease(plugin, release)
  }

  async function confirmPendingInstall(): Promise<void> {
    const pending = pendingInstall
    if (!pending) return
    setPendingInstall(null)
    await executeInstallRelease(pending.plugin, pending.release)
  }

  async function handleUpdateAll(updates: readonly AvailablePluginUpdate[]): Promise<void> {
    await runAction("update-all", async () => {
      if (!marketUrl) throw new Error("The active composition does not provide a plugin market")
      for (const update of updates) {
        await installFromUrl(
          new URL(update.release.zipUrl, marketUrl).toString(),
          update.release.sha256,
          { id: update.plugin.id, version: update.release.version, label: update.plugin.name }
        )
      }
      toast.success(t("updatedAll", { count: updates.length }))
    })
  }

  async function handleEnableBundle(bundle: MarketplaceBundle): Promise<void> {
    await runAction(bundle.id, async () => {
      if (!marketUrl) throw new Error("The active composition does not provide a plugin market")
      const resolved = market ?? (await loadPluginMarket(marketUrl))
      setMarket(resolved)
      if (!market) setMarketOffline(resolved.stale)
      await applyPluginBundle(bundle.pluginIds, resolved.index, marketUrl)
      for (const id of bundle.pluginIds) {
        markSessionInstalled?.(id)
      }
      toast.success(t("bundleEnabled", { name: bundle.name }))
    })
  }

  const installedIds = new Set(packages.map((pkg) => pkg.manifest.id))
  const externalOnly = packages.filter(
    (pkg) => !states.some((state) => state.manifest.id === pkg.manifest.id)
  )

  const rows: InstalledRow[] = [
    ...states.map((state): InstalledRow => {
      const source: "builtin" | "external" =
        state.source ?? (installedIds.has(state.manifest.id) ? "external" : "builtin")
      const categories =
        state.manifest.categories ??
        market?.index.plugins.find((entry) => entry.id === state.manifest.id)?.categories
      const marketPlugin = market?.index.plugins.find((entry) => entry.id === state.manifest.id)
      const marketRelease = marketPlugin
        ? selectCompatibleRelease(marketPlugin, appVersion, platform, nativeCapabilities)
        : undefined
      const formFactors = state.manifest.formFactors ?? marketRelease?.formFactors
      const error = state.error ?? loadErrors.get(state.manifest.id)
      return {
        id: state.manifest.id,
        name: state.manifest.name,
        version: state.manifest.version,
        kind: state.manifest.kind,
        ...(categories !== undefined ? { categories } : {}),
        ...(formFactors !== undefined ? { formFactors } : {}),
        ...(state.manifest.required !== undefined ? { required: state.manifest.required } : {}),
        source,
        protected: isProtected(state.manifest.id),
        supported: isSupportedFeature(environment.supportedPlugins, state.manifest),
        status: state.status,
        ...(error !== undefined ? { error } : {}),
        ...(marketPlugin?.withdrawn ? { withdrawn: marketPlugin.withdrawn } : {}),
      }
    }),
    ...externalOnly.map((pkg): InstalledRow => {
      const categories =
        pkg.manifest.categories ??
        market?.index.plugins.find((entry) => entry.id === pkg.manifest.id)?.categories
      const marketPlugin = market?.index.plugins.find((entry) => entry.id === pkg.manifest.id)
      const marketRelease = marketPlugin
        ? selectCompatibleRelease(marketPlugin, appVersion, platform, nativeCapabilities)
        : undefined
      const formFactors = pkg.manifest.formFactors ?? marketRelease?.formFactors
      const error = loadErrors.get(pkg.manifest.id)
      return {
        id: pkg.manifest.id,
        name: pkg.manifest.name,
        version: pkg.manifest.version,
        kind: pkg.manifest.kind,
        ...(categories !== undefined ? { categories } : {}),
        ...(formFactors !== undefined ? { formFactors } : {}),
        ...(pkg.manifest.required !== undefined ? { required: pkg.manifest.required } : {}),
        source: "external",
        protected: isProtected(pkg.manifest.id),
        supported: isSupportedFeature(environment.supportedPlugins, pkg.manifest),
        status: error ? "failed" : "disabled",
        ...(error !== undefined ? { error } : {}),
        ...(marketPlugin?.withdrawn ? { withdrawn: marketPlugin.withdrawn } : {}),
      }
    }),
  ]

  const availableUpdates = market
    ? findAvailableUpdates(
        market.index,
        rows.filter((row) => row.source === "external"),
        appVersion,
        platform,
        nativeCapabilities
      )
    : []

  const hasAvailableUpdates = availableUpdates.length > 0
  useEffect(() => {
    setHasUpdates?.(hasAvailableUpdates)
  }, [hasAvailableUpdates, setHasUpdates])

  useEffect(() => {
    setControllerTab?.(activeTab)
    if (activeTab === "installed") {
      setSearchOpen?.(false)
    }
  }, [activeTab, setControllerTab, setSearchOpen])

  const categories = resolvePluginCategories(market?.index.categories)

  // External plugins are always visible so users can manage or uninstall anything they installed.
  const visibleRows = showSystemPlugins
    ? rows
    : rows.filter(
        (row) => row.source === "external" || pluginCategory(row, categories) !== "system"
      )

  const installedGroups = groupByPluginCategory(visibleRows, categories).map((group) => ({
    id: group.id,
    plugins: [...group.plugins].sort((left, right) => {
      if (left.source === right.source) return 0
      return left.source === "external" ? -1 : 1
    }),
  }))

  const compatibleMarketPlugins =
    market?.index.plugins.filter(
      (plugin) =>
        pluginCategory(plugin, categories) !== "provider" &&
        (Boolean(plugin.withdrawn) ||
          Boolean(selectCompatibleRelease(plugin, appVersion, platform, nativeCapabilities)))
    ) ?? []

  const recommendedBundles =
    market?.index.bundles?.filter(
      (bundle) =>
        bundle.schoolId === "*" ||
        (environment.scopeId !== null && bundle.schoolId === environment.scopeId)
    ) ?? []

  const lastCheckText =
    lastUpdateCheck > 0
      ? new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(lastUpdateCheck)
      : undefined

  const defaultShellId = getDefaultShell?.()

  const renderAppearanceAction = (
    pluginId: string,
    status: string,
    pluginName: string,
    formFactors?: readonly PluginFormFactor[]
  ): ReactNode =>
    renderPluginAppearanceAction(
      {
        t,
        uiSnapshot,
        activeShellId,
        defaultShellId,
        activeThemeId,
        locked,
        currentFormFactor,
        confirmPrompt: confirmUninstall,
        setActiveShell,
        setActiveTheme,
        openThemeSettings,
      },
      pluginId,
      status,
      pluginName,
      formFactors
    )

  const handleOpenPluginDetail = (id: string): void => {
    if (isMobile) {
      openPluginDetail?.(id)
    } else {
      setDetailPluginId(id)
    }
  }

  const askConfirmUninstall = (name: string): boolean => {
    const promptText = t("uninstallConfirm", { name })
    if (confirmUninstall) return confirmUninstall(promptText)
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      return window.confirm(promptText)
    }
    return true
  }

  const installedSection = (
    <div className="flex flex-col gap-6">
      {marketUrl && (
        <GroupedList inset="edge" data-plugin-update-section="">
          <div className="flex flex-col gap-3 px-4 py-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium">{t("updateCheck")}</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {lastCheckText
                    ? t("lastUpdateCheck", { time: lastCheckText })
                    : t("neverChecked")}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">{t("autoCheckUpdates")}</span>
                <Switch
                  checked={autoCheckUpdates}
                  onCheckedChange={actions.setAutoCheckUpdates}
                  aria-label={t("autoCheckUpdates")}
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={checking}
                onClick={() => void refreshMarket()}
              >
                <RefreshCw className={checking ? "animate-spin" : undefined} />
                {t(checking ? "checking" : "checkNow")}
              </Button>
              {availableUpdates.length > 0 && (
                <Button
                  size="sm"
                  disabled={locked}
                  onClick={() => void handleUpdateAll(availableUpdates)}
                >
                  {busyId === "update-all" && <Spinner data-icon="inline-start" />}
                  {busyId === "update-all"
                    ? t("updating")
                    : t("updateAll", { count: availableUpdates.length })}
                </Button>
              )}
            </div>
          </div>
          {availableUpdates.map((update) => {
            const isUpdating = installing.includes(update.plugin.id) || busyId === update.plugin.id
            const updateCategory = pluginCategory(update.plugin, categories)
            return (
              <div
                key={update.plugin.id}
                data-plugin-update-item={update.plugin.id}
                className="flex items-center gap-3 px-4 py-3"
              >
                <button
                  type="button"
                  onClick={() => handleOpenPluginDetail(update.plugin.id)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left transition-opacity hover:opacity-80"
                >
                  <PluginIcon
                    icon={update.plugin.icon}
                    category={updateCategory}
                    iconName={resolveCategoryIconName(updateCategory, categories)}
                    size="sm"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[15px] font-medium text-foreground">
                      {update.plugin.name}
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-muted-foreground">
                      v{update.currentVersion} → v{update.release.version}
                    </div>
                  </div>
                </button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked}
                  onClick={() => void handleInstallRelease(update.plugin, true)}
                >
                  {isUpdating && <Spinner data-icon="inline-start" />}
                  {t(isUpdating ? "updating" : "update")}
                </Button>
              </div>
            )
          })}
        </GroupedList>
      )}

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Puzzle className="size-4" />
            {t("installed")}
          </h2>
          <label className="inline-flex cursor-pointer items-center gap-2 pr-1 text-sm text-primary">
            <Download className="size-4" />
            {t("sideload")}
            <input
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              disabled={locked}
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ""
                if (file) {
                  void runAction("sideload", async () => {
                    const manifest = await installPackage(file)
                    toast.success(t("installedSuccess", { name: manifest.name }))
                  })
                }
              }}
            />
          </label>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("trustWarning")}</p>
        {installedGroups.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Package />
              </EmptyMedia>
              <EmptyTitle>{t("noPlugins")}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          installedGroups.map((group) => (
            <SettingsSection
              key={group.id}
              title={resolveCategoryLabel(group.id, locale, categories)}
              data-plugin-group={group.id}
            >
              <GroupedList inset="edge">
                {group.plugins.map((plugin) => {
                  const statusKey = STATUS_KEYS[plugin.status] ?? "disabled"
                  const appearanceAction = renderAppearanceAction(
                    plugin.id,
                    plugin.status,
                    plugin.name,
                    plugin.formFactors
                  )
                  const exclusive = exclusiveFormFactor(plugin.formFactors)
                  return (
                    <div key={plugin.id} className="flex flex-col gap-2.5 px-4 py-3.5">
                      <div className="flex min-w-0 items-center justify-between gap-3">
                        <button
                          type="button"
                          data-plugin-detail={plugin.id}
                          onClick={() => handleOpenPluginDetail(plugin.id)}
                          className="min-w-0 flex-1 cursor-pointer text-left transition-opacity hover:opacity-80"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[15px] font-medium text-foreground">
                              {plugin.name}
                            </span>
                            {plugin.withdrawn && (
                              <Badge
                                variant="outline"
                                data-plugin-withdrawn={plugin.id}
                                className="h-4.5 shrink-0 rounded-full border-destructive/35 bg-destructive/10 px-1.5 text-[10px] font-medium text-destructive"
                              >
                                {t("withdrawnBadge")}
                              </Badge>
                            )}
                            {exclusive && (
                              <Badge
                                variant="secondary"
                                className="h-4.5 shrink-0 rounded-full px-1.5 text-[10px] font-normal"
                              >
                                {t(exclusive === "desktop" ? "desktopOnly" : "mobileOnly")}
                              </Badge>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                            <span className="truncate font-mono">v{plugin.version}</span>
                            <span>·</span>
                            <span>{t(plugin.source)}</span>
                            <span>·</span>
                            <span
                              className={
                                plugin.status === "failed" ? "font-medium text-destructive" : ""
                              }
                            >
                              {t(statusKey)}
                            </span>
                          </div>
                        </button>
                        {!plugin.protected && (
                          <Switch
                            checked={
                              plugin.status === "active" ||
                              plugin.status === "starting" ||
                              plugin.status === "waiting"
                            }
                            disabled={
                              locked ||
                              !plugin.supported ||
                              plugin.status === "registered" ||
                              plugin.status === "starting"
                            }
                            onCheckedChange={(enabled) =>
                              void runAction(plugin.id, async () => {
                                if (enabled) await enablePlugin(plugin.id)
                                else disablePlugin(plugin.id)
                              })
                            }
                            aria-label={t("toggle", { name: plugin.name })}
                          />
                        )}
                      </div>
                      {plugin.withdrawn && (
                        <WithdrawnNotice
                          withdrawn={plugin.withdrawn}
                          message={t("withdrawnInstalledNotice", {
                            reason: plugin.withdrawn.reason,
                          })}
                          t={t}
                          onOpenReplacement={handleOpenPluginDetail}
                          dataAttr={{ "data-plugin-withdrawn-notice": plugin.id }}
                        />
                      )}
                      {plugin.error && (
                        <p className="text-xs break-words text-destructive">{plugin.error}</p>
                      )}
                      {(appearanceAction || plugin.source === "external") && (
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          {appearanceAction}
                          {plugin.source === "external" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 rounded-lg px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                              disabled={locked}
                              onClick={() => {
                                if (askConfirmUninstall(plugin.name)) {
                                  void runAction(plugin.id, async () => {
                                    await uninstallPlugin(plugin.id)
                                    clearSessionInstalled?.(plugin.id)
                                  })
                                }
                              }}
                            >
                              <Trash2 className="size-3.5" />
                              {t("uninstall")}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </GroupedList>
            </SettingsSection>
          ))
        )}
      </section>
    </div>
  )

  const activeMarketView =
    marketUrl && (activeTab === "discover" || activeTab === "categories") ? (
      <MarketSection
        mode={activeTab}
        initialCategory={activeTab === "categories" ? categoriesInitialCategory : "all"}
        searchOpen={searchOpen}
        onSearchOpenChange={(open) => setSearchOpen?.(open)}
        t={t}
        locale={locale}
        market={market}
        marketOffline={marketOffline}
        marketError={marketError}
        compatiblePlugins={compatibleMarketPlugins}
        recommendedBundles={recommendedBundles}
        installedRows={rows}
        availableUpdatesCount={availableUpdates.length}
        appVersion={appVersion}
        platform={platform}
        nativeCapabilities={nativeCapabilities}
        busyId={busyId}
        installing={installing}
        locked={locked}
        pinnedInstalledIds={pinnedInstalledIds}
        onResetPinnedInstalled={() => clearSessionInstalled?.()}
        onInstallRelease={(plugin, isUpdate) => void handleInstallRelease(plugin, isUpdate)}
        onEnableBundle={(bundle) => void handleEnableBundle(bundle)}
        onOpenPluginDetail={handleOpenPluginDetail}
        onSwitchToInstalled={() => switchTab("installed")}
        onOpenCategories={(category) => {
          setCategoriesInitialCategory(category ?? "all")
          switchTab("categories")
        }}
        renderAppearanceAction={renderAppearanceAction}
      />
    ) : null

  return (
    <div
      className="-mx-1 flex flex-col gap-6 overflow-x-clip px-1"
      data-plugin-active-tab={activeTab}
    >
      <style data-plugin-tab-transition="">{TAB_TRANSITION_STYLE}</style>
      {safeMode && (
        <div className="rounded-2xl bg-amber-500/14 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
          {t("safeMode")}
        </div>
      )}

      <div
        key={activeTab}
        data-plugin-tab-panel={activeTab}
        data-plugin-tab-transition={tabTransition.dir === "none" ? undefined : tabTransition.dir}
      >
        {activeMarketView ?? installedSection}
      </div>

      <Dialog
        open={detailPluginId !== null}
        onOpenChange={(open) => {
          if (!open) setDetailPluginId(null)
        }}
      >
        {(detailPluginId ?? renderedDetailId) && (
          <DialogContent
            className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
            data-plugin-detail-dialog={detailPluginId ?? renderedDetailId}
          >
            <DialogHeader className="border-b border-border/60 px-6 py-4">
              <DialogTitle>{t("detailTitle")}</DialogTitle>
              <DialogDescription className="sr-only">{t("detailTitle")}</DialogDescription>
            </DialogHeader>
            <div className="flex-1 overflow-y-auto px-6 py-5">
              <PluginDetailContent
                pluginId={(detailPluginId ?? renderedDetailId)!}
                inDialog
                market={market}
                marketUrl={marketUrl}
                t={t}
                states={states}
                packages={packages}
                installing={installing}
                busyId={busyId}
                appVersion={appVersion}
                platform={platform}
                nativeCapabilities={nativeCapabilities}
                loadErrors={loadErrors}
                enablePlugin={enablePlugin}
                disablePlugin={disablePlugin}
                isProtected={isProtected}
                runAction={runAction}
                uninstallPlugin={uninstallPlugin}
                installFromUrl={installFromUrl}
                confirmUninstall={confirmUninstall}
                renderAppearanceAction={renderAppearanceAction}
                onInstalled={markSessionInstalled}
                onUninstalled={clearSessionInstalled}
                openPluginDetail={(nextId) => setDetailPluginId(nextId)}
                navigateBack={() => setDetailPluginId(null)}
              />
            </div>
          </DialogContent>
        )}
      </Dialog>

      <InstallConfirmDialog
        pending={pendingInstall}
        locked={locked}
        t={t}
        onCancel={() => setPendingInstall(null)}
        onConfirm={() => void confirmPendingInstall()}
      />
    </div>
  )
}
