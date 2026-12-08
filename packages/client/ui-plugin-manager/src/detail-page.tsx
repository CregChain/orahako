import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Globe,
  Package,
  Power,
  Puzzle,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react"
import { useEffect, useState, type ReactNode } from "react"
import semver from "semver"
import { toast } from "sonner"
import {
  listCompatibleReleases,
  loadCachedPluginMarket,
  loadPluginMarket,
  type DerivedComponentProps,
  type InstalledPluginSummary,
  type MarketplacePlugin,
  type MarketplaceRelease,
  type ObservableSource,
  type PluginFormFactor,
  type PluginHostPreferenceSnapshot,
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
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  GroupedList,
  SettingsSection,
  Skeleton,
  Spinner,
  useIsMobile,
} from "@orahako/ui-primitives"
import { pluginCategory, resolveCategoryIconName, resolvePluginCategories } from "./categories"
import type { PluginManagerActivitySnapshot } from "./controller"
import type { PluginsDictionary } from "./dictionary"
import { PluginIcon } from "./market-section"
import {
  confirmExclusiveFormFactor,
  exclusiveFormFactor,
  InstallConfirmDialog,
  renderPluginAppearanceAction,
  WithdrawnNotice,
} from "./shared"

export interface PluginDetailPageInject {
  readonly enablePlugin: (id: string) => Promise<void>
  readonly disablePlugin: (id: string) => void
  readonly isProtected: (id: string) => boolean
  readonly runAction: (id: string, task: () => Promise<unknown>) => Promise<void>
  readonly uninstallPlugin: (id: string) => Promise<void>
  readonly installFromUrl: (
    url: string,
    sha256: string,
    expected: { id: string; version: string; label?: string }
  ) => Promise<PluginManifest>
  readonly getMarketUrl: () => string | undefined
  readonly getAppVersion: () => string
  readonly getNativeCapabilities: () => readonly string[]
  readonly getLoadErrors: () => ReadonlyMap<string, string>
  readonly getPlatform: () => PluginPlatform
  readonly confirmUninstall?: (message: string) => boolean
  readonly getActiveShell?: () => string | undefined
  readonly setActiveShell?: (shellId: string | undefined) => void
  readonly getDefaultShell?: () => string | undefined
  readonly getActiveTheme?: () => string | undefined
  readonly setActiveTheme?: (themeId: string | undefined) => void
  readonly openThemeSettings?: () => void
  readonly markSessionInstalled?: (id: string) => void
  readonly clearSessionInstalled?: (id?: string) => void
  readonly openPluginDetail: (id: string) => void
  readonly navigateBack: () => void
  readonly hooks: {
    readonly location: ObservableSource<RouteLocation>
    readonly states: ObservableSource<readonly PluginManagerState[]>
    readonly ui: ObservableSource<PluginUIServiceSnapshot>
    readonly preference: ObservableSource<PluginHostPreferenceSnapshot>
    readonly installing: ObservableSource<readonly string[]>
    readonly activity: ObservableSource<PluginManagerActivitySnapshot>
  }
}

export type PluginDetailPageProps = DerivedComponentProps<
  Record<string, never>,
  PluginsDictionary,
  undefined,
  undefined,
  PluginDetailPageInject
>

const DEFAULT_VISIBLE_VERSIONS = 3

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`
  return `${(kb / 1024).toFixed(1)} MB`
}

function formatDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toISOString().slice(0, 10)
}

type TranslateFn = (
  key: TranslationKeyOf<PluginsDictionary>,
  params?: Record<string, string | number>
) => string

export interface PluginDetailContentProps {
  readonly pluginId: string
  readonly inDialog?: boolean
  readonly market?: PluginMarketResult
  readonly marketUrl?: string
  readonly t: TranslateFn
  readonly states: readonly PluginManagerState[]
  readonly packages: readonly InstalledPluginSummary[]
  readonly installing: readonly string[]
  readonly busyId: string | null
  readonly appVersion: string
  readonly platform: PluginPlatform
  readonly nativeCapabilities: readonly string[]
  readonly loadErrors: ReadonlyMap<string, string>
  readonly enablePlugin: (id: string) => Promise<void>
  readonly disablePlugin: (id: string) => void
  readonly isProtected: (id: string) => boolean
  readonly runAction: (id: string, task: () => Promise<unknown>) => Promise<void>
  readonly uninstallPlugin: (id: string) => Promise<void>
  readonly installFromUrl: (
    url: string,
    sha256: string,
    expected: { id: string; version: string; label?: string }
  ) => Promise<PluginManifest>
  readonly confirmUninstall?: (message: string) => boolean
  readonly renderAppearanceAction?: (
    pluginId: string,
    status: string,
    pluginName: string,
    formFactors?: readonly PluginFormFactor[]
  ) => ReactNode
  readonly onInstalled?: (pluginId: string) => void
  readonly onUninstalled?: (pluginId: string) => void
  readonly openPluginDetail: (id: string) => void
  readonly navigateBack: () => void
}

export function PluginDetailContent(props: PluginDetailContentProps) {
  const {
    pluginId,
    inDialog = false,
    market: initialMarket,
    marketUrl,
    t,
    states,
    packages,
    installing,
    busyId,
    appVersion,
    platform,
    nativeCapabilities,
    loadErrors,
    enablePlugin,
    disablePlugin,
    isProtected,
    runAction,
    uninstallPlugin,
    installFromUrl,
    confirmUninstall,
    renderAppearanceAction,
    onInstalled,
    onUninstalled,
    openPluginDetail,
    navigateBack,
  } = props

  const [fetchedMarket, setFetchedMarket] = useState<PluginMarketResult | undefined>(() =>
    !initialMarket && marketUrl ? loadCachedPluginMarket(marketUrl) : undefined
  )
  const market = initialMarket ?? fetchedMarket
  const [loadingMarket, setLoadingMarket] = useState(() => Boolean(marketUrl && !market))
  const [pendingRelease, setPendingRelease] = useState<{
    plugin: MarketplacePlugin
    release: MarketplaceRelease
    mode: "install" | "update" | "switch"
  } | null>(null)
  const [activeVersionTarget, setActiveVersionTarget] = useState<string | null>(null)
  const [expandedVersionsFor, setExpandedVersionsFor] = useState<string | null>(null)
  const versionsExpanded = expandedVersionsFor === pluginId

  const isMobile = useIsMobile()
  const currentFormFactor: PluginFormFactor = isMobile ? "mobile" : "desktop"
  const locked = busyId !== null || installing.length > 0

  useEffect(() => {
    if (initialMarket || !marketUrl) {
      setLoadingMarket(false)
      return
    }
    let cancelled = false
    setLoadingMarket(true)
    void loadPluginMarket(marketUrl)
      .then((result) => {
        if (!cancelled) setFetchedMarket(result)
      })
      .catch(() => {
        // Keep cached market index if available; installed metadata still renders offline.
      })
      .finally(() => {
        if (!cancelled) setLoadingMarket(false)
      })
    return () => {
      cancelled = true
    }
  }, [initialMarket, marketUrl])

  const stateEntry = states.find((entry) => entry.manifest.id === pluginId)
  const packageEntry = packages.find((entry) => entry.manifest.id === pluginId)
  const installedManifest = stateEntry?.manifest ?? packageEntry?.manifest
  const marketPlugin = market?.index.plugins.find((entry) => entry.id === pluginId)
  const compatibleReleases = marketPlugin
    ? listCompatibleReleases(marketPlugin, appVersion, platform, nativeCapabilities)
    : []
  const latestRelease = compatibleReleases[0]

  const isInstalled = Boolean(installedManifest)
  const installedVersion = installedManifest?.version
  const source: "builtin" | "external" | undefined = installedManifest
    ? (stateEntry?.source ?? (packageEntry ? "external" : "builtin"))
    : undefined
  const status =
    stateEntry?.status ??
    (packageEntry ? (loadErrors.has(pluginId) ? "failed" : "disabled") : undefined)
  const error = stateEntry?.error ?? loadErrors.get(pluginId)
  const protectedPlugin = pluginId ? isProtected(pluginId) : false

  const displayName = marketPlugin?.name ?? installedManifest?.name ?? pluginId
  const displayDescription = marketPlugin?.summary ?? installedManifest?.description
  const displayAuthor = marketPlugin?.author ?? installedManifest?.author
  const displayHomepage = marketPlugin?.homepage ?? installedManifest?.homepage
  const displayHosts =
    installedManifest?.hosts && installedManifest.hosts.length > 0
      ? installedManifest.hosts
      : (latestRelease?.hosts ?? [])
  const displayCustomHosts = installedManifest?.customHosts ?? latestRelease?.customHosts ?? false
  const displayFormFactors = installedManifest?.formFactors ?? latestRelease?.formFactors
  const exclusive = exclusiveFormFactor(displayFormFactors)

  const askConfirmFormFactor = (name: string, formFactors?: readonly PluginFormFactor[]): boolean =>
    confirmExclusiveFormFactor({
      name,
      formFactors,
      currentFormFactor,
      t,
      confirmPrompt: confirmUninstall,
    })

  async function executeInstall(
    plugin: MarketplacePlugin,
    release: MarketplaceRelease,
    mode: "install" | "update" | "switch"
  ): Promise<void> {
    if (!marketUrl) return
    setActiveVersionTarget(release.version)
    try {
      await runAction(plugin.id, async () => {
        await installFromUrl(new URL(release.zipUrl, marketUrl).toString(), release.sha256, {
          id: plugin.id,
          version: release.version,
          label: plugin.name,
        })
        onInstalled?.(plugin.id)
        if (mode === "switch") {
          toast.success(t("detailSwitchedSuccess", { name: plugin.name, version: release.version }))
        } else {
          toast.success(t("installedSuccess", { name: plugin.name }))
        }
      })
    } finally {
      setActiveVersionTarget(null)
    }
  }

  async function requestInstall(
    plugin: MarketplacePlugin,
    release: MarketplaceRelease,
    mode: "install" | "update" | "switch"
  ): Promise<void> {
    if (plugin.withdrawn) return
    if (!askConfirmFormFactor(plugin.name, release.formFactors)) return
    const hasDeclaredHosts = Boolean(release.hosts && release.hosts.length > 0)
    if (hasDeclaredHosts || Boolean(release.customHosts) || plugin.trust === "unreviewed") {
      setPendingRelease({ plugin, release, mode })
      return
    }
    await executeInstall(plugin, release, mode)
  }

  async function confirmPendingRelease(): Promise<void> {
    const pending = pendingRelease
    if (!pending) return
    setPendingRelease(null)
    await executeInstall(pending.plugin, pending.release, pending.mode)
  }

  async function handleUninstall(): Promise<void> {
    if (!installedManifest) return
    const promptText = t("uninstallConfirm", { name: displayName })
    const accepted = confirmUninstall
      ? confirmUninstall(promptText)
      : typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(promptText)
        : true
    if (!accepted) return
    await runAction(installedManifest.id, () => uninstallPlugin(installedManifest.id))
    onUninstalled?.(installedManifest.id)
    if (!marketPlugin) {
      navigateBack()
    }
  }

  if (!pluginId || (!installedManifest && !marketPlugin)) {
    if (loadingMarket) {
      return <Skeleton className="h-44 w-full" />
    }
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Puzzle />
          </EmptyMedia>
          <EmptyTitle>{t("detailNotFound")}</EmptyTitle>
          <EmptyDescription>{t("detailNotFoundDesc")}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" onClick={navigateBack}>
            {t("detailBackToPlugins")}
          </Button>
        </EmptyContent>
      </Empty>
    )
  }

  const isPluginBusy = installing.includes(pluginId) || busyId === pluginId
  const withdrawn = marketPlugin?.withdrawn
  const hasLatestUpdate = Boolean(
    installedVersion &&
    latestRelease &&
    !withdrawn &&
    semver.gt(latestRelease.version, installedVersion)
  )
  const canToggle = Boolean(
    isInstalled && !protectedPlugin && !installedManifest?.required && status !== undefined
  )
  const canUninstall = Boolean(source === "external" && !protectedPlugin)
  const isEnabled = status === "active" || status === "starting" || status === "waiting"
  const appearanceAction =
    isInstalled && !hasLatestUpdate && status && renderAppearanceAction
      ? renderAppearanceAction(pluginId, status, displayName, displayFormFactors)
      : null

  const requiresEntries = Object.entries(
    installedManifest?.requires ?? latestRelease?.requires ?? {}
  )
  const declaredCapabilities =
    installedManifest?.nativeCapabilities ?? latestRelease?.nativeCapabilities ?? []
  const minAppVersion = installedManifest?.minAppVersion ?? latestRelease?.minAppVersion
  const platforms = latestRelease?.platforms ?? []

  const categories = resolvePluginCategories(market?.index.categories)
  const category = pluginCategory(
    marketPlugin ??
      installedManifest ?? {
        kind: "feature",
      },
    categories
  )

  const summaryContent = (
    <div className={inDialog ? "flex flex-col gap-4" : "flex flex-col gap-4 px-1 pt-1"}>
      <div className="flex items-start gap-3.5">
        <PluginIcon
          icon={marketPlugin?.icon}
          category={category}
          iconName={resolveCategoryIconName(category, categories)}
          size="lg"
        />
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="text-lg leading-snug font-semibold text-foreground">{displayName}</h2>
            {marketPlugin?.trust === "unreviewed" && (
              <Badge
                variant="outline"
                data-plugin-trust="unreviewed"
                className="h-5 border-amber-500/35 bg-amber-500/12 px-1.5 text-[10px] font-medium text-amber-700 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-300"
              >
                {t("unreviewedBadge")}
              </Badge>
            )}
            {withdrawn && (
              <Badge
                variant="outline"
                data-plugin-withdrawn={pluginId}
                className="h-5 border-destructive/35 bg-destructive/10 px-1.5 text-[10px] font-medium text-destructive"
              >
                {t("withdrawnBadge")}
              </Badge>
            )}
            {source === "builtin" && (
              <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                {t("builtin")}
              </Badge>
            )}
            {exclusive && (
              <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                {t(exclusive === "desktop" ? "desktopOnly" : "mobileOnly")}
              </Badge>
            )}
          </div>
          <p className="mt-1 font-mono text-xs text-muted-foreground">
            {pluginId}
            {installedVersion ? ` · v${installedVersion}` : ""}
          </p>
        </div>
      </div>

      {displayDescription && (
        <p className="text-sm leading-relaxed text-muted-foreground">{displayDescription}</p>
      )}

      {marketPlugin?.trust === "unreviewed" && (
        <div
          data-detail-unreviewed-warning
          className="flex items-start gap-2 rounded-xl bg-amber-500/12 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:text-amber-200"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>{t("unreviewedWarning")}</span>
        </div>
      )}

      {withdrawn && (
        <WithdrawnNotice
          withdrawn={withdrawn}
          message={t(isInstalled ? "withdrawnInstalledNotice" : "withdrawnReasonPrefix", {
            reason: withdrawn.reason,
          })}
          t={t}
          dataAttr={{ "data-detail-withdrawn-notice": true }}
        />
      )}

      {error && (
        <p className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {withdrawn && !isInstalled && (
          <Button size="sm" disabled>
            {t("install")}
          </Button>
        )}
        {withdrawn?.replacedBy && (
          <Button
            size="sm"
            variant="outline"
            data-plugin-replacement={withdrawn.replacedBy}
            onClick={() => openPluginDetail(withdrawn.replacedBy!)}
          >
            {t("viewReplacement")}
            <ArrowRight data-icon="inline-end" className="size-3.5" />
          </Button>
        )}
        {!withdrawn && marketPlugin && latestRelease && (!isInstalled || hasLatestUpdate) && (
          <Button
            size="sm"
            disabled={locked}
            onClick={() =>
              void requestInstall(
                marketPlugin,
                latestRelease,
                hasLatestUpdate ? "update" : "install"
              )
            }
          >
            {isPluginBusy && <Spinner data-icon="inline-start" />}
            {t(
              isPluginBusy
                ? hasLatestUpdate
                  ? "updating"
                  : "installing"
                : hasLatestUpdate
                  ? "update"
                  : "install"
            )}
          </Button>
        )}
        {appearanceAction}
        {canToggle && (
          <Button
            size="sm"
            variant={isEnabled ? "outline" : "default"}
            disabled={locked}
            data-plugin-detail-toggle={pluginId}
            onClick={() => {
              if (isEnabled) {
                disablePlugin(pluginId)
              } else {
                void runAction(pluginId, () => enablePlugin(pluginId))
              }
            }}
          >
            {isPluginBusy ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Power data-icon="inline-start" className="size-3.5" />
            )}
            {t(isEnabled ? "disable" : "enable")}
          </Button>
        )}
        {displayHomepage && (
          <Button asChild size="sm" variant="outline">
            <a href={displayHomepage} target="_blank" rel="noreferrer">
              <ExternalLink data-icon="inline-start" className="size-3.5" />
              {t("detailSource")}
            </a>
          </Button>
        )}
        {canUninstall && (
          <Button
            size="sm"
            variant="outline"
            disabled={locked}
            className="text-destructive hover:text-destructive"
            onClick={() => void handleUninstall()}
          >
            <Trash2 data-icon="inline-start" className="size-3.5" />
            {t("uninstall")}
          </Button>
        )}
      </div>
    </div>
  )

  return (
    <div className={inDialog ? "flex flex-col gap-5" : "flex flex-col gap-6"}>
      {summaryContent}

      {(displayHosts.length > 0 || displayCustomHosts) && (
        <SettingsSection title={t("detailSectionHosts")}>
          {displayHosts.length > 0 && (
            <GroupedList inset="edge">
              {displayHosts.map((host) => (
                <div key={host} className="flex items-center gap-2.5 px-4 py-3">
                  <Globe className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate font-mono text-xs text-foreground">{host}</span>
                </div>
              ))}
            </GroupedList>
          )}
          {displayCustomHosts && (
            <div
              data-detail-custom-hosts=""
              className="flex items-start gap-2.5 rounded-2xl bg-primary/10 px-4 py-3 dark:bg-primary/14"
            >
              <Server className="mt-0.5 size-4 shrink-0 text-primary" />
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-medium text-foreground">{t("customHostsLabel")}</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("customHostsHint")}
                </p>
              </div>
            </div>
          )}
          <p className="px-1 text-xs leading-relaxed text-muted-foreground">
            {t("installDialogHostsNote")}
          </p>
        </SettingsSection>
      )}

      {marketPlugin && compatibleReleases.length > 0 && (
        <SettingsSection title={t("detailSectionVersions")}>
          <GroupedList inset="edge">
            {(versionsExpanded
              ? compatibleReleases
              : compatibleReleases.slice(0, DEFAULT_VISIBLE_VERSIONS)
            ).map((release, index) => {
              const isCurrent = installedVersion === release.version
              const isLatest = index === 0
              const releaseHosts =
                release.hosts && release.hosts.length > 0
                  ? release.hosts
                  : isCurrent
                    ? installedManifest?.hosts
                    : undefined
              const releaseCustomHosts =
                release.customHosts ?? (isCurrent ? installedManifest?.customHosts : undefined)
              const mode: "install" | "update" | "switch" = !installedVersion
                ? "install"
                : semver.gt(release.version, installedVersion)
                  ? "update"
                  : "switch"
              const isThisBusy = isPluginBusy && activeVersionTarget === release.version
              return (
                <div
                  key={release.version}
                  data-plugin-version={release.version}
                  className="flex items-start justify-between gap-3 px-4 py-3.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-sm font-medium text-foreground">
                        v{release.version}
                      </span>
                      {isCurrent && (
                        <Badge variant="default" className="h-5 px-1.5 text-[10px]">
                          {t("detailVersionCurrent")}
                        </Badge>
                      )}
                      {isLatest && (
                        <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                          {t("detailVersionLatest")}
                        </Badge>
                      )}
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground">
                      {formatDate(release.publishedAt)} · {formatBytes(release.size)}
                    </p>
                    {release.changelog && (
                      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                        {release.changelog}
                      </p>
                    )}
                    {((releaseHosts && releaseHosts.length > 0) || releaseCustomHosts) && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {releaseHosts?.map((host) => (
                          <span
                            key={host}
                            className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                          >
                            <Globe className="size-3" />
                            {host}
                          </span>
                        ))}
                        {releaseCustomHosts && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary dark:bg-primary/16">
                            <Server className="size-3" />
                            {t("customHostsLabel")}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant={isCurrent ? "outline" : mode === "switch" ? "secondary" : "default"}
                    disabled={locked || isCurrent || Boolean(withdrawn)}
                    onClick={() => void requestInstall(marketPlugin, release, mode)}
                  >
                    {isThisBusy && <Spinner data-icon="inline-start" />}
                    {t(
                      isCurrent
                        ? "detailVersionCurrent"
                        : isThisBusy
                          ? mode === "update"
                            ? "updating"
                            : mode === "switch"
                              ? "detailSwitching"
                              : "installing"
                          : mode === "update"
                            ? "update"
                            : mode === "switch"
                              ? "detailSwitchVersion"
                              : "install"
                    )}
                  </Button>
                </div>
              )
            })}
            {compatibleReleases.length > DEFAULT_VISIBLE_VERSIONS && (
              <button
                type="button"
                data-plugin-versions-toggle=""
                onClick={() => setExpandedVersionsFor(versionsExpanded ? null : pluginId)}
                className="flex w-full cursor-pointer items-center justify-center gap-1.5 px-4 py-3 text-xs font-medium text-primary transition-colors active:bg-muted/60"
              >
                {versionsExpanded
                  ? t("detailCollapseVersions")
                  : t("detailShowAllVersions", { count: compatibleReleases.length })}
                {versionsExpanded ? (
                  <ChevronUp className="size-3.5" />
                ) : (
                  <ChevronDown className="size-3.5" />
                )}
              </button>
            )}
          </GroupedList>
        </SettingsSection>
      )}

      <SettingsSection title={t("detailSectionInfo")}>
        <GroupedList inset="edge">
          {marketPlugin?.trust === "verified" && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
              <span className="text-muted-foreground">{t("detailTrust")}</span>
              <span
                title={t("verifiedTooltip")}
                data-plugin-trust="verified"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400"
              >
                <ShieldCheck className="size-3.5 shrink-0" />
                {t("verifiedLabel")}
              </span>
            </div>
          )}
          {displayAuthor && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
              <span className="text-muted-foreground">{t("detailAuthor")}</span>
              <span className="font-mono text-xs text-foreground">{displayAuthor}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
            <span className="text-muted-foreground">{t("detailPluginId")}</span>
            <span className="font-mono text-xs text-foreground">{pluginId}</span>
          </div>
          {installedManifest && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
              <span className="text-muted-foreground">{t("detailKind")}</span>
              <span className="inline-flex items-center gap-1 font-mono text-xs text-foreground">
                <Package className="size-3.5 text-muted-foreground" />
                {installedManifest.kind}
              </span>
            </div>
          )}
          {minAppVersion && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
              <span className="text-muted-foreground">{t("detailMinAppVersion")}</span>
              <span className="font-mono text-xs text-foreground">≥ v{minAppVersion}</span>
            </div>
          )}
          {platforms.length > 0 && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
              <span className="text-muted-foreground">{t("detailPlatforms")}</span>
              <span className="font-mono text-xs text-foreground">{platforms.join(", ")}</span>
            </div>
          )}
          {requiresEntries.length > 0 && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
              <span className="text-muted-foreground">{t("detailRequires")}</span>
              <span className="font-mono text-xs text-foreground">
                {requiresEntries.map(([id, range]) => `${id} (${range})`).join(", ")}
              </span>
            </div>
          )}
          {declaredCapabilities.length > 0 && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
              <span className="text-muted-foreground">{t("detailNativeCapabilities")}</span>
              <span className="font-mono text-xs text-foreground">
                {declaredCapabilities.join(", ")}
              </span>
            </div>
          )}
        </GroupedList>
      </SettingsSection>

      <InstallConfirmDialog
        pending={
          pendingRelease
            ? {
                plugin: pendingRelease.plugin,
                release: pendingRelease.release,
                isUpdate: pendingRelease.mode === "update",
              }
            : null
        }
        locked={locked}
        t={t}
        onCancel={() => setPendingRelease(null)}
        onConfirm={() => void confirmPendingRelease()}
      />
    </div>
  )
}

export const PluginDetailPage: SlotComponent<PluginDetailPageProps> = (props) => {
  const {
    t,
    enablePlugin,
    disablePlugin,
    isProtected,
    runAction,
    uninstallPlugin,
    installFromUrl,
    getMarketUrl,
    getAppVersion,
    getNativeCapabilities,
    getLoadErrors,
    getPlatform,
    confirmUninstall,
    getActiveShell,
    setActiveShell,
    getDefaultShell,
    getActiveTheme,
    setActiveTheme,
    openThemeSettings,
    markSessionInstalled,
    clearSessionInstalled,
    openPluginDetail,
    navigateBack,
    useLocation,
    useStates,
    useUi,
    usePreference,
    useInstalling,
    useActivity,
  } = props

  const location = useLocation()
  const states = useStates()
  const uiSnapshot = useUi()
  const preference = usePreference()
  const installing = useInstalling()
  const { busyId, packages } = useActivity()
  const isMobile = useIsMobile()
  const currentFormFactor: PluginFormFactor = isMobile ? "mobile" : "desktop"
  const locked = busyId !== null || installing.length > 0

  const pluginId = location.params.id?.trim() ?? ""
  const marketEnabled = preference.marketEnabled ?? false
  const customMarketUrl = preference.customMarketUrl ?? ""
  const [defaultMarketUrl] = useState(() => getMarketUrl())
  const marketUrl = marketEnabled ? customMarketUrl.trim() || defaultMarketUrl : undefined

  const activeShellId = preference.activeShell ?? getActiveShell?.() ?? getDefaultShell?.()
  const activeThemeId = preference.activeTheme ?? getActiveTheme?.() ?? ""

  const renderAppearanceAction = uiSnapshot
    ? (
        targetId: string,
        status: string,
        pluginName: string,
        formFactors?: readonly PluginFormFactor[]
      ) =>
        renderPluginAppearanceAction(
          {
            t,
            uiSnapshot,
            activeShellId,
            defaultShellId: getDefaultShell?.(),
            activeThemeId,
            locked,
            currentFormFactor,
            confirmPrompt: confirmUninstall,
            setActiveShell,
            setActiveTheme,
            openThemeSettings,
          },
          targetId,
          status,
          pluginName,
          formFactors
        )
    : undefined

  return (
    <PluginDetailContent
      pluginId={pluginId}
      marketUrl={marketUrl}
      t={t}
      states={states}
      packages={packages}
      installing={installing}
      busyId={busyId}
      appVersion={getAppVersion()}
      platform={getPlatform()}
      nativeCapabilities={getNativeCapabilities()}
      loadErrors={getLoadErrors()}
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
      openPluginDetail={openPluginDetail}
      navigateBack={navigateBack}
    />
  )
}
