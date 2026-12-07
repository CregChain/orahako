import type { PluginAppearanceService } from "./appearance"
import type { PluginGyroscopeService } from "./gyroscope"
import type { HttpRequest, HttpResponse, PluginHttpService } from "./http"
import type { PluginI18nService } from "./i18n"
import type { PluginManifest } from "./manifest"
import type { MarketplaceIndex } from "./market"
import type { LocalMediaNativeFs } from "./media"
import type { PluginHapticsService, PluginNativeService } from "./native"
import type { PluginNavigationService } from "./navigation"
import type { ObservableSource } from "./observable"
import type { PluginRouterService } from "./router"
import type { ScheduleService } from "./schedule"
import type { PluginSettingsService } from "./settings"
import type { PluginSlotService } from "./slots"
import type { PluginUIService } from "./ui"
import type { PluginWidgetService } from "./widgets"

export interface PluginKeyValueStorage {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

export interface PluginStorageService {
  readonly local: PluginKeyValueStorage
  readonly secure: PluginKeyValueStorage
  /** Optional host-provided native filesystem adapter for binary media storage. */
  readonly mediaFs?: LocalMediaNativeFs
}

export interface PluginAssetService {
  url(path: string): string | undefined
}

/** Observable host preference values shared by the kernel and UI runtimes. */
export interface PluginHostPreferenceSnapshot {
  readonly activeShell?: string
  readonly activeTheme?: string
  readonly startupPage?: string
  readonly marketEnabled?: boolean
  readonly customMarketUrl?: string
}

/** Host-owned, persisted preference facade exposed to the app runtime. */
export interface PluginHostPreferences {
  readonly state: ObservableSource<PluginHostPreferenceSnapshot>
  isPluginDisabled(id: string): boolean
  setPluginDisabled(id: string, disabled: boolean): void
  getActiveShell(): string | undefined
  setActiveShell(shellId: string | undefined): void
  getActiveTheme(): string | undefined
  setActiveTheme(themeId: string | undefined): void
  getStartupPage(): string | undefined
  setStartupPage(route: string | undefined): void
  getMarketEnabled(): boolean
  setMarketEnabled(enabled: boolean): void
  getCustomMarketUrl(): string
  setCustomMarketUrl(url: string): void
}

export interface InstalledPluginSummary {
  readonly manifest: PluginManifest
  readonly installedAt: number
  readonly fileCount: number
  readonly byteSize: number
}

export interface PluginInstallerService {
  installFromMarket(pluginId: string): Promise<PluginManifest>
}

export interface PluginManagerState {
  readonly manifest: PluginManifest
  readonly source?: "builtin" | "external"
  readonly status: string
  readonly error?: string
}

export interface PluginEnvironmentSnapshot {
  /** Active host/domain scope id (e.g. a school id in academic apps) for bundle matching. */
  readonly scopeId: string | null
  /** Optional allowlist of supported feature plugin ids; undefined allows all plugins. */
  readonly supportedPlugins?: readonly string[]
}

export interface PluginManagerService {
  readonly state: ObservableSource<readonly PluginManagerState[]>
  /** Optional host-managed environment context (e.g. active provider scope & support allowlist). */
  readonly environment?: ObservableSource<PluginEnvironmentSnapshot>
  /** Updates the shared environment snapshot and returns a disposer that resets it when still active. */
  setEnvironment?(snapshot: PluginEnvironmentSnapshot): () => void
  enable(id: string): Promise<void>
  /** Policy-only stop; unlike disable(), this never changes user preferences. */
  suspend(id: string): void
  /** Stops a plugin and resets active Shell/theme preferences owned by it. */
  disable(id: string): void
  isProtected(id: string): boolean
  /** True when the user explicitly disabled the plugin, independent of runtime status. */
  isUserDisabled(id: string): boolean
  getSnapshot(): readonly PluginManagerState[]
  subscribe(listener: () => void): () => void
}

export interface PluginPackageRuntime {
  /** `label` names the install in the host's network activity task list. */
  installFromUrl(
    url: string,
    sha256: string,
    expected: { id: string; version: string; label?: string }
  ): Promise<PluginManifest>
  applyPluginBundle(
    pluginIds: readonly string[],
    index: MarketplaceIndex,
    marketBaseUrl: string
  ): Promise<PluginManifest>
  assetUrl(pluginId: string, path: string): string | undefined
  nativeCapabilities(): readonly string[]
  /** Optional on minimal test/embedded runtimes; always provided by PluginHost. */
  installPackage?(input: Uint8Array | ArrayBuffer | Blob): Promise<PluginManifest>
  uninstall?(id: string): Promise<void>
  listInstalled?(): Promise<readonly InstalledPluginSummary[]>
  marketUrl?(): string | undefined
  appVersion?(): string
  loadErrors?(): ReadonlyMap<string, string>
  getActiveShell?(): string | undefined
  setActiveShell?(shellId: string | undefined): void
  /** Plugin ids with an install in flight. Lives in the host so it survives page remounts. */
  installing?: ObservableSource<readonly string[]>
  /** Optional on minimal test/embedded runtimes; always provided by PluginHost. */
  preferenceState?: ObservableSource<PluginHostPreferenceSnapshot>
  getActiveTheme?(): string | undefined
  setActiveTheme?(themeId: string | undefined): void
  getStartupPage?(): string | undefined
  setStartupPage?(route: string | undefined): void
  getMarketEnabled?(): boolean
  setMarketEnabled?(enabled: boolean): void
  getCustomMarketUrl?(): string
  setCustomMarketUrl?(url: string): void
  defaultLanding?(): string | undefined
  defaultShell?(): string | undefined
  safeMode?(): boolean
}

export interface OrahakoServiceMap {
  router: PluginRouterService
  navigation: PluginNavigationService
  ui: PluginUIService
  appearance: PluginAppearanceService
  slots: PluginSlotService
  settings: PluginSettingsService
  i18n: PluginI18nService
  storage: PluginStorageService
  http: PluginHttpService
  native: PluginNativeService
  haptics: PluginHapticsService
  gyroscope: PluginGyroscopeService
  widgets: PluginWidgetService
  assets: PluginAssetService
  plugins: PluginInstallerService
  packageRuntime: PluginPackageRuntime
  pluginManager: PluginManagerService
  schedule: ScheduleService
}

export interface OrahakoEventMap {
  dispose(): void | Promise<void>
  "http/request"(
    request: HttpRequest
  ): HttpRequest | void | undefined | Promise<HttpRequest | void | undefined>
  "http/response"(
    response: HttpResponse,
    request: HttpRequest
  ): HttpResponse | void | undefined | Promise<HttpResponse | void | undefined>
}
