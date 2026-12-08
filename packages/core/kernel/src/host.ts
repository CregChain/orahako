import semver from "semver"
import {
  composeApplication,
  CONTEXT_INTERNALS,
  createObservableSource,
  isAppVersionCompatible,
  isCapacitor,
  isLazyDefinedPlugin,
  resolveMarketUrls,
  selectCompatibleRelease,
  validatePluginManifest,
  type AppComposition,
  type CompositionPlugin,
  type CompositionSource,
  type Context,
  type LazyDefinedPlugin,
  type MarketplaceIndex,
  type MarketplaceRelease,
  type PluginAppearanceService,
  type PluginHapticsService,
  type PluginHostPreferences,
  type PluginHostPreferenceSnapshot,
  type PluginI18nRegistryService,
  type PluginI18nService,
  type PluginHttpRegistryService,
  type NetworkTaskHandle,
  type PluginManifest,
  type PluginNativeService,
  type PluginNavigationService,
  type PluginRouterService,
  type PluginSettingsService,
  type PluginSlotRegistryService,
  type PluginTranslations,
  type PluginUIRegistryService,
} from "@orahako/sdk"
import { validateCompositionSource, validatePluginConfig } from "./config"
import {
  createHostModuleRegistry,
  loadExternalPlugin,
  type HostModuleRegistry,
  type LoadedExternalPlugin,
} from "./external-loader"
import {
  PluginPackageStore,
  type PluginPackageInput,
  type PluginPackageSnapshot,
} from "./package-store"
import { parsePluginPackage } from "./plugin-package"
import {
  beginPluginBoot,
  finishPluginBoot,
  markPluginStarted,
  type PluginRecoveryState,
} from "./recovery"
import { PluginRuntime, type RuntimePluginExecutable } from "./runtime"

const DEFAULT_PREFERENCES_KEY = "orahako-plugin-preferences"

const DOWNLOAD_TIMEOUT_MS = 60_000

const NOOP_TASK: NetworkTaskHandle = {
  id: 0,
  report: () => {},
  reportBytes: () => {},
  cancel: () => {},
}

interface StoredHostPreferences {
  disabledPluginIds: string[]
  activeShell?: string
  activeTheme?: string
  startupPage?: string
  marketEnabled?: boolean
  customMarketUrl?: string
}

export function createPluginHostPreferences(
  storageKey = DEFAULT_PREFERENCES_KEY
): PluginHostPreferences {
  let memoryDisabled = new Set<string>()
  let memoryActiveShell: string | undefined
  let memoryActiveTheme: string | undefined
  let memoryStartupPage: string | undefined
  let memoryMarketEnabled = false
  let memoryCustomMarketUrl = ""
  // Read localStorage once on creation and keep the in-memory snapshot
  // authoritative afterwards: avoids repeated synchronous JSON.parse during
  // plugin boot loops and never forks reads from writes if setItem fails.
  let loadedFromStorage = false

  const read = (): StoredHostPreferences => {
    if (!loadedFromStorage) {
      loadedFromStorage = true
      try {
        if (typeof localStorage !== "undefined") {
          const raw = localStorage.getItem(storageKey)
          if (raw) {
            const parsed: unknown = JSON.parse(raw)
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const disabled =
                "disabledPluginIds" in parsed && Array.isArray(parsed.disabledPluginIds)
                  ? parsed.disabledPluginIds.filter((x): x is string => typeof x === "string")
                  : []
              const activeShell =
                "activeShell" in parsed && typeof parsed.activeShell === "string"
                  ? parsed.activeShell
                  : undefined
              const activeTheme =
                "activeTheme" in parsed && typeof parsed.activeTheme === "string"
                  ? parsed.activeTheme
                  : undefined
              const startupPage =
                "startupPage" in parsed && typeof parsed.startupPage === "string"
                  ? parsed.startupPage
                  : undefined
              const marketEnabled =
                "marketEnabled" in parsed && typeof parsed.marketEnabled === "boolean"
                  ? parsed.marketEnabled
                  : false
              const customMarketUrl =
                "customMarketUrl" in parsed && typeof parsed.customMarketUrl === "string"
                  ? parsed.customMarketUrl
                  : ""
              memoryDisabled = new Set(disabled)
              memoryActiveShell = activeShell
              memoryActiveTheme = activeTheme
              memoryStartupPage = startupPage
              memoryMarketEnabled = marketEnabled
              memoryCustomMarketUrl = customMarketUrl
            }
          }
        }
      } catch {
        // Fall back to in-memory state when localStorage is unavailable.
      }
    }
    return {
      disabledPluginIds: Array.from(memoryDisabled),
      ...(memoryActiveShell !== undefined ? { activeShell: memoryActiveShell } : {}),
      ...(memoryActiveTheme !== undefined ? { activeTheme: memoryActiveTheme } : {}),
      ...(memoryStartupPage !== undefined ? { startupPage: memoryStartupPage } : {}),
      ...(memoryMarketEnabled ? { marketEnabled: true } : {}),
      ...(memoryCustomMarketUrl ? { customMarketUrl: memoryCustomMarketUrl } : {}),
    }
  }

  const write = (next: StoredHostPreferences): void => {
    loadedFromStorage = true
    memoryDisabled = new Set(next.disabledPluginIds)
    memoryActiveShell = next.activeShell
    memoryActiveTheme = next.activeTheme
    memoryStartupPage = next.startupPage
    memoryMarketEnabled = Boolean(next.marketEnabled)
    memoryCustomMarketUrl = next.customMarketUrl ?? ""
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(storageKey, JSON.stringify(next))
      }
    } catch {
      // Writes may fail (quota/security); the in-memory snapshot stays authoritative.
    }
  }

  const snapshot = (preferences: StoredHostPreferences): PluginHostPreferenceSnapshot => ({
    ...(preferences.activeShell !== undefined ? { activeShell: preferences.activeShell } : {}),
    ...(preferences.activeTheme !== undefined ? { activeTheme: preferences.activeTheme } : {}),
    ...(preferences.startupPage !== undefined ? { startupPage: preferences.startupPage } : {}),
    ...(preferences.marketEnabled ? { marketEnabled: true } : {}),
    ...(preferences.customMarketUrl ? { customMarketUrl: preferences.customMarketUrl } : {}),
  })
  const stateSource = createObservableSource<PluginHostPreferenceSnapshot>(snapshot(read()))
  const commit = (next: StoredHostPreferences, publish: boolean): void => {
    write(next)
    if (publish) stateSource.set(snapshot(next))
  }

  const rebuild = (
    current: StoredHostPreferences,
    patch: Partial<Omit<StoredHostPreferences, "disabledPluginIds">>
  ): StoredHostPreferences => {
    const activeShell = "activeShell" in patch ? patch.activeShell : current.activeShell
    const activeTheme = "activeTheme" in patch ? patch.activeTheme : current.activeTheme
    const startupPage = "startupPage" in patch ? patch.startupPage : current.startupPage
    const marketEnabled =
      "marketEnabled" in patch ? Boolean(patch.marketEnabled) : Boolean(current.marketEnabled)
    const customMarketUrl =
      "customMarketUrl" in patch ? (patch.customMarketUrl ?? "") : (current.customMarketUrl ?? "")
    return {
      disabledPluginIds: current.disabledPluginIds,
      ...(activeShell !== undefined ? { activeShell } : {}),
      ...(activeTheme !== undefined ? { activeTheme } : {}),
      ...(startupPage !== undefined ? { startupPage } : {}),
      ...(marketEnabled ? { marketEnabled: true } : {}),
      ...(customMarketUrl ? { customMarketUrl } : {}),
    }
  }

  return {
    state: {
      getSnapshot: stateSource.getSnapshot,
      subscribe: stateSource.subscribe,
    },
    isPluginDisabled(id: string): boolean {
      return read().disabledPluginIds.includes(id)
    },
    setPluginDisabled(id: string, disabled: boolean): void {
      const current = read()
      const nextIds = disabled
        ? Array.from(new Set([...current.disabledPluginIds, id]))
        : current.disabledPluginIds.filter((item) => item !== id)
      // Disabling only affects boot policy; the preference snapshot stays stable.
      commit({ ...current, disabledPluginIds: nextIds }, false)
    },
    getActiveShell(): string | undefined {
      return read().activeShell
    },
    setActiveShell(shellId: string | undefined): void {
      commit(rebuild(read(), { activeShell: shellId }), true)
    },
    getActiveTheme(): string | undefined {
      return read().activeTheme
    },
    setActiveTheme(themeId: string | undefined): void {
      commit(rebuild(read(), { activeTheme: themeId }), true)
    },
    getStartupPage(): string | undefined {
      return read().startupPage
    },
    setStartupPage(startupPage: string | undefined): void {
      commit(rebuild(read(), { startupPage }), true)
    },
    getMarketEnabled(): boolean {
      return Boolean(read().marketEnabled)
    },
    setMarketEnabled(marketEnabled: boolean): void {
      commit(rebuild(read(), { marketEnabled }), true)
    },
    getCustomMarketUrl(): string {
      return read().customMarketUrl ?? ""
    },
    setCustomMarketUrl(customMarketUrl: string): void {
      commit(rebuild(read(), { customMarketUrl: customMarketUrl.trim() }), true)
    },
  }
}

export interface PluginHostOptions {
  readonly platformModules?: Readonly<Record<string, object>>
  readonly loadPlatformModules?: () => Promise<Readonly<Record<string, object>>>
  readonly packages?: PluginPackageStore
  readonly preferences?: PluginHostPreferences
  readonly bootFinishDelayMs?: number
  readonly pluginStartTimeoutMs?: number
}

export class PluginHost {
  readonly packages: PluginPackageStore
  readonly preferences: PluginHostPreferences
  readonly runtime = new PluginRuntime()
  readonly appVersion: string
  readonly appBuild: string
  readonly composition: AppComposition
  readonly loadErrors = new Map<string, string>()
  recovery?: PluginRecoveryState
  bootstrapError?: string
  private bootstrapPromise?: Promise<void>
  private disposal?: Promise<void>
  private hostModules?: HostModuleRegistry
  private hostModulesPromise?: Promise<HostModuleRegistry>
  private unsubscribeRuntime?: () => void
  private bootFinishTimer?: ReturnType<typeof globalThis.setTimeout>
  private readonly platformModules?: Readonly<Record<string, object>>
  private readonly loadPlatformModules?: () => Promise<Readonly<Record<string, object>>>
  private readonly bootFinishDelayMs: number
  private readonly pluginStartTimeoutMs: number
  private readonly external = new Map<string, LoadedExternalPlugin>()
  private readonly styleElements = new Map<string, HTMLStyleElement[]>()
  private readonly compositionPlugins: ReadonlyMap<string, CompositionPlugin>
  private readonly resolvedCompositionConfigs: ReadonlyMap<string, Record<string, unknown>>
  private readonly lazyUnactivated = new Map<string, LazyDefinedPlugin>()
  private readonly activatingPlugins = new Map<string, Promise<void>>()
  private readonly installFlights = new Map<string, Promise<PluginManifest>>()
  private readonly installingSource = createObservableSource<readonly string[]>([])
  private readonly environmentSource = createObservableSource<{
    readonly scopeId: string | null
    readonly supportedPlugins?: readonly string[]
  }>({ scopeId: null }, (left, right) => {
    if (left.scopeId !== right.scopeId) return false
    if (left.supportedPlugins === right.supportedPlugins) return true
    if (!left.supportedPlugins || !right.supportedPlugins) return false
    return (
      left.supportedPlugins.length === right.supportedPlugins.length &&
      left.supportedPlugins.every((id, index) => id === right.supportedPlugins![index])
    )
  })
  private environmentToken = 0

  constructor(source: CompositionSource, options: PluginHostOptions = { platformModules: {} }) {
    this.appVersion = source.appVersion
    this.appBuild = source.appBuild
    this.composition = composeApplication(source.composition, source.layers)
    this.resolvedCompositionConfigs = validateCompositionSource({
      appVersion: source.appVersion,
      appBuild: source.appBuild,
      composition: this.composition,
      plugins: source.plugins,
    })
    this.compositionPlugins = new Map(source.plugins.map((plugin) => [plugin.manifest.id, plugin]))
    this.platformModules = options.platformModules
    this.loadPlatformModules = options.loadPlatformModules
    this.packages = options.packages ?? new PluginPackageStore()
    this.preferences = options.preferences ?? createPluginHostPreferences()
    this.bootFinishDelayMs = options.bootFinishDelayMs ?? 2000
    this.pluginStartTimeoutMs = options.pluginStartTimeoutMs ?? 10_000

    this.runtime.context.set("packageRuntime", {
      installFromUrl: (
        url: string,
        sha256: string,
        expected: { id: string; version: string; label?: string }
      ) => this.installFromUrl(url, sha256, expected),
      applyPluginBundle: (
        pluginIds: readonly string[],
        index: MarketplaceIndex,
        marketBaseUrl: string
      ) => this.applyPluginBundle(pluginIds, index, marketBaseUrl),
      assetUrl: (pluginId: string, path: string) => this.external.get(pluginId)?.assets.get(path),
      nativeCapabilities: () => this.composition.nativeCapabilities ?? [],
      installPackage: (input: Uint8Array | ArrayBuffer | Blob) => this.install(input),
      uninstall: (id: string) => this.uninstall(id),
      listInstalled: () => this.packages.list(),
      marketUrl: () => this.composition.market?.indexUrl,
      appVersion: () => this.appVersion,
      loadErrors: () => this.loadErrors,
      preferenceState: this.preferences.state,
      installing: this.installingSource,
      getActiveShell: () => this.preferences.getActiveShell(),
      setActiveShell: (shellId: string | undefined) => this.preferences.setActiveShell(shellId),
      getActiveTheme: () => this.preferences.getActiveTheme(),
      setActiveTheme: (themeId: string | undefined) => this.preferences.setActiveTheme(themeId),
      getStartupPage: () => this.preferences.getStartupPage(),
      setStartupPage: (route: string | undefined) => this.preferences.setStartupPage(route),
      getMarketEnabled: () => this.preferences.getMarketEnabled(),
      setMarketEnabled: (enabled: boolean) => this.preferences.setMarketEnabled(enabled),
      getCustomMarketUrl: () => this.preferences.getCustomMarketUrl(),
      setCustomMarketUrl: (url: string) => this.preferences.setCustomMarketUrl(url),
      defaultLanding: () => this.composition.defaults.landing,
      defaultShell: () => this.composition.defaults.shell,
      safeMode: () => Boolean(this.recovery?.safeMode),
    })

    this.runtime.context.set("pluginManager", {
      state: this.runtime.state,
      environment: this.environmentSource,
      setEnvironment: (snapshot) => {
        const token = ++this.environmentToken
        this.environmentSource.set(snapshot)
        return () => {
          if (this.environmentToken === token) {
            this.environmentSource.set({ scopeId: null })
          }
        }
      },
      enable: (id: string) => this.enable(id),
      suspend: (id: string) => this.suspend(id),
      disable: (id: string) => this.disable(id),
      isProtected: (id: string) =>
        this.composition.plugins.some((entry) => entry.id === id && entry.protected),
      isUserDisabled: (id: string) => this.preferences.isPluginDisabled(id),
      getSnapshot: () => this.runtime.getSnapshot(),
      subscribe: this.runtime.subscribe,
    })

    this.unsubscribeRuntime = this.runtime.subscribe(() => {
      for (const id of this.external.keys()) {
        if (this.runtime.get(id)?.status === "active") {
          this.applyStyles(id)
        } else {
          this.removeStyles(id)
        }
      }
      for (const id of Array.from(this.styleElements.keys())) {
        if (this.runtime.get(id)?.status !== "active") {
          this.removeStyles(id)
        }
      }
    })
  }

  get ui(): PluginUIRegistryService | undefined {
    return this.runtime.context.get("ui") as PluginUIRegistryService | undefined
  }

  get slots(): PluginSlotRegistryService | undefined {
    return this.runtime.context.get("slots") as PluginSlotRegistryService | undefined
  }

  get settings(): PluginSettingsService | undefined {
    return this.runtime.context.get("settings")
  }

  get i18n(): PluginI18nRegistryService | undefined {
    return this.runtime.context.get("i18n") as PluginI18nRegistryService | undefined
  }

  get navigation(): PluginNavigationService | undefined {
    return this.runtime.context.get("navigation")
  }

  get router(): PluginRouterService | undefined {
    return this.runtime.context.get("router")
  }

  get appearance(): PluginAppearanceService | undefined {
    return this.runtime.context.get("appearance")
  }

  get haptics(): PluginHapticsService | undefined {
    return this.runtime.context.get("haptics")
  }

  get http(): PluginHttpRegistryService | undefined {
    return this.runtime.context.get("http") as PluginHttpRegistryService | undefined
  }

  bootstrap(): Promise<void> {
    this.bootstrapPromise ??= this.bootstrapAll()
    return this.bootstrapPromise
  }

  async install(
    input: PluginPackageInput,
    expectedSha256?: string,
    expected?: { id: string; version: string }
  ): Promise<PluginManifest> {
    if (expectedSha256) await verifyPackageHash(input, expectedSha256)
    const bytes = await packageInputBytes(input)
    const manifest = parsePluginPackage(bytes).manifest
    const missingNativeCapabilities = (manifest.nativeCapabilities ?? []).filter(
      (capability) => !(this.composition.nativeCapabilities ?? []).includes(capability)
    )
    if (missingNativeCapabilities.length > 0) {
      throw new Error(
        `Plugin requires unavailable native capabilities: ${missingNativeCapabilities.join(", ")}`
      )
    }
    if (expected && (manifest.id !== expected.id || manifest.version !== expected.version)) {
      throw new Error("Plugin package identity does not match the market release")
    }
    if (
      this.compositionPlugins.has(manifest.id) ||
      this.runtime.get(manifest.id)?.source === "builtin"
    ) {
      throw new Error(`External plugin cannot shadow a composition module: ${manifest.id}`)
    }
    this.assertAppCompatible(manifest)
    const previousSnapshot = await this.packages.read(manifest.id)
    const wasDisabled = this.preferences.isPluginDisabled(manifest.id)
    const snapshot = await this.packages.install(bytes)
    this.preferences.setPluginDisabled(snapshot.manifest.id, false)
    try {
      await this.load(snapshot.manifest.id, true)
    } catch (error) {
      await this.rollback(snapshot.manifest.id, previousSnapshot, wasDisabled)
      this.loadErrors.set(snapshot.manifest.id, errorMessage(error))
      throw error
    }
    return snapshot.manifest
  }

  installFromUrl(
    url: string,
    sha256: string,
    expected: { id: string; version: string; label?: string }
  ): Promise<PluginManifest> {
    const existing = this.installFlights.get(expected.id)
    if (existing) return existing
    const promise = this.downloadAndInstall(url, sha256, expected).finally(() => {
      if (this.installFlights.get(expected.id) === promise) {
        this.installFlights.delete(expected.id)
        this.publishInstalling()
      }
    })
    this.installFlights.set(expected.id, promise)
    this.publishInstalling()
    return promise
  }

  private publishInstalling(): void {
    this.installingSource.set(Array.from(this.installFlights.keys()))
  }

  /**
   * Downloads outside `ctx.http` on purpose: the kernel must not depend on the
   * runtime HTTP service, the native transport returns bodies in one piece (no
   * byte progress), and market downloads must not carry the academic session's
   * cookies. Progress is reported to the activity recorder by hand instead.
   */
  private async downloadAndInstall(
    url: string,
    sha256: string,
    expected: { id: string; version: string; label?: string }
  ): Promise<PluginManifest> {
    // Runtimes without the HTTP service (minimal tests) simply report nowhere.
    const task =
      this.http?.activity.beginTask({ label: expected.label ?? expected.id, total: 1 }) ?? NOOP_TASK
    try {
      const candidates = resolveMarketUrls(url)
      let bytes: Uint8Array | undefined
      let lastError: unknown
      for (const candidateUrl of candidates) {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
        try {
          const response = await fetch(candidateUrl, { signal: controller.signal })
          if (!response.ok) throw new Error(`Plugin download returned HTTP ${response.status}`)
          bytes = await readResponseBytes(response, (received, total) =>
            task.reportBytes(received, total)
          )
          break
        } catch (error) {
          lastError = error
        } finally {
          clearTimeout(timeout)
        }
      }
      if (!bytes) throw lastError ?? new Error("Plugin download failed")
      const manifest = await this.install(bytes, sha256, expected)
      task.report("ok")
      return manifest
    } catch (error) {
      task.report("error")
      throw error
    }
  }
  async applyPluginBundle(
    pluginIds: readonly string[],
    index: MarketplaceIndex,
    marketBaseUrl: string
  ): Promise<PluginManifest> {
    if (pluginIds.length === 0) throw new Error("Plugin bundle must not be empty")
    const { releases, ordered } = await this.preflightPluginBundle(pluginIds, index)
    for (const id of ordered) {
      const state = this.runtime.get(id)
      if (state?.status === "active" || state?.status === "starting") continue
      if (state) {
        await this.enable(id)
        continue
      }
      const release = releases.get(id)
      if (!release) {
        await this.enable(id)
        continue
      }
      await this.installFromUrl(new URL(release.zipUrl, marketBaseUrl).toString(), release.sha256, {
        id,
        version: release.version,
        label: index.plugins.find((plugin) => plugin.id === id)?.name ?? id,
      })
    }
    const manifest = this.runtime.get(pluginIds[0]!)?.manifest
    if (!manifest) throw new Error(`Plugin was not installed: ${pluginIds[0]}`)
    return manifest
  }

  async uninstall(id: string): Promise<void> {
    const snapshot = await this.packages.read(id)
    if (!snapshot) throw new Error(`External plugin not found: ${id}`)
    const registeredRoutes = new Set<string>()
    for (const page of this.ui?.getSnapshot().pages ?? []) {
      if (page.pluginId === id && page.route !== undefined) registeredRoutes.add(page.route)
    }
    if (this.runtime.get(id)?.source === "external") {
      // Await the plugin's async disposers before revoking its module/asset
      // blob URLs; running cleanup must not observe a revoked entry module.
      await this.runtime.unregisterAndWait(id)
    }
    this.external.get(id)?.dispose()
    this.external.delete(id)

    this.removeStyles(id)
    this.loadErrors.delete(id)
    this.preferences.setPluginDisabled(id, false)
    this.clearOwnedAppearance(id)
    const startupPage = this.preferences.getStartupPage()
    if (startupPage !== undefined && registeredRoutes.has(startupPage)) {
      this.preferences.setStartupPage(undefined)
    }
    await this.packages.remove(id)
  }

  suspend(id: string): void {
    if (this.composition.plugins.some((entry) => entry.id === id && entry.protected)) {
      throw new Error(`Plugin is protected by the active composition: ${id}`)
    }
    this.runtime.stop(id)
    this.removeStyles(id)
  }

  disable(id: string): void {
    if (this.composition.plugins.some((entry) => entry.id === id && entry.protected)) {
      throw new Error(`Plugin is protected by the active composition: ${id}`)
    }
    this.runtime.stop(id)
    this.removeStyles(id)
    this.clearOwnedAppearance(id)
    this.preferences.setPluginDisabled(id, true)
  }

  private clearOwnedAppearance(id: string): void {
    if (this.preferences.getActiveShell()?.startsWith(`${id}:`)) {
      this.preferences.setActiveShell(undefined)
    }
    if (this.preferences.getActiveTheme()?.startsWith(`${id}:`)) {
      this.preferences.setActiveTheme(undefined)
    }
  }

  private reconcileDisabledAppearance(): void {
    for (const reference of [
      this.preferences.getActiveShell(),
      this.preferences.getActiveTheme(),
    ]) {
      if (!reference) continue
      const separator = reference.indexOf(":")
      if (separator <= 0) continue
      const owner = reference.slice(0, separator)
      if (this.preferences.isPluginDisabled(owner)) this.clearOwnedAppearance(owner)
    }
  }

  async enable(id: string): Promise<void> {
    const state = this.runtime.get(id)
    if (!state || (state.source === "external" && !this.external.has(id))) {
      await this.load(id, false, false)
    }
    markPluginStarted(id)
    await this.runtime.startAndWait(id, this.pluginStartTimeoutMs)
    this.applyStyles(id)
    this.loadErrors.delete(id)
    this.preferences.setPluginDisabled(id, false)
  }

  getHostModules(): HostModuleRegistry {
    if (!this.hostModules) {
      this.hostModules = createHostModuleRegistry(this.platformModules ?? {})
    }
    return this.hostModules
  }

  private async resolveHostModules(): Promise<HostModuleRegistry> {
    if (this.hostModules) return this.hostModules
    if (!this.loadPlatformModules) return this.getHostModules()
    if (!this.hostModulesPromise) {
      const pending = this.loadPlatformModules().then((loaded) => {
        if (this.disposal) throw new Error("Plugin host has been disposed")
        if (this.hostModules) return this.hostModules
        this.hostModules = createHostModuleRegistry(loaded)
        return this.hostModules
      })
      this.hostModulesPromise = pending
      void pending.catch(() => {
        if (this.hostModulesPromise === pending) this.hostModulesPromise = undefined
      })
    }
    return this.hostModulesPromise
  }

  activatePlugin(id: string): Promise<void> {
    if (!this.lazyUnactivated.has(id) || this.disposal) return Promise.resolve()
    const inFlight = this.activatingPlugins.get(id)
    if (inFlight) return inFlight

    const task = this.activateLazyPluginInternal(id).finally(() => {
      if (this.activatingPlugins.get(id) === task) {
        this.activatingPlugins.delete(id)
      }
    })
    this.activatingPlugins.set(id, task)
    return task
  }

  private async activateLazyPluginInternal(id: string): Promise<void> {
    const lazyPlugin = this.lazyUnactivated.get(id)
    if (!lazyPlugin || this.disposal) return

    try {
      const definition = await lazyPlugin.load()
      if (this.disposal || !this.lazyUnactivated.has(id)) return

      const prevState = this.runtime.get(id)
      if (!prevState) return
      const shouldKeepActive =
        prevState.status === "active" ||
        prevState.status === "starting" ||
        prevState.status === "waiting"
      const resolvedConfig = this.resolvedCompositionConfigs.get(id)

      const swap = () => {
        this.runtime.batch(() => {
          this.lazyUnactivated.delete(id)
          this.runtime.register(
            definition.manifest,
            definition,
            "builtin",
            resolvedConfig,
            resolvedConfig !== undefined ? { prevalidated: true } : undefined
          )
          if (!shouldKeepActive) {
            this.runtime.stop(id)
          }
        })
      }

      const uiRegistry = this.ui
      if (uiRegistry && "batch" in uiRegistry && typeof uiRegistry.batch === "function") {
        uiRegistry.batch(swap)
      } else {
        swap()
      }

      if (shouldKeepActive && this.runtime.get(id)?.status !== "active") {
        await this.runtime.startAndWait(id, this.pluginStartTimeoutMs)
      }
      this.loadErrors.delete(id)
    } catch (error) {
      this.loadErrors.set(id, errorMessage(error))
    }
  }

  private createLazyStubExecutable(lazyPlugin: LazyDefinedPlugin): RuntimePluginExecutable {
    const pluginId = lazyPlugin.manifest.id
    const stubComponent = () => null
    return {
      inject: ["ui"],
      optionalInject: ["i18n"],
      apply: (ctx: Context) => {
        const i18n = ctx.get("i18n") as PluginI18nService | undefined
        for (const page of lazyPlugin.pages) {
          if (i18n && isBilingualDictionary(page.dictionary)) {
            i18n.register(page.dictionary)
          }
          ctx.ui.registerPage(
            {
              ...page,
              inject: () => {
                queueMicrotask(() => {
                  void this.activatePlugin(pluginId)
                })
                return {}
              },
            },
            stubComponent
          )
        }
        for (const nav of lazyPlugin.navigation) {
          ctx.ui.registerNavigation(nav)
        }
      },
    }
  }

  dispose(): Promise<void> {
    this.disposal ??= this.disposeInternal()
    return this.disposal
  }

  private async disposeInternal(): Promise<void> {
    if (this.bootFinishTimer !== undefined) {
      globalThis.clearTimeout(this.bootFinishTimer)
      this.bootFinishTimer = undefined
    }
    this.unsubscribeRuntime?.()
    this.unsubscribeRuntime = undefined
    try {
      // Runtime scopes may own async native cleanup; finish it before the
      // plugin module and host-module URLs disappear.
      await this.runtime.dispose()
    } finally {
      try {
        for (const id of Array.from(this.styleElements.keys())) {
          this.removeStyles(id)
        }
        for (const loaded of this.external.values()) {
          loaded.dispose()
        }
        this.external.clear()
        this.hostModules?.dispose()
        this.hostModules = undefined
      } finally {
        this.packages.close()
      }
    }
  }

  private assertAppCompatible(manifest: PluginManifest): void {
    const minimum = manifest.minAppVersion
    if (minimum === undefined) return
    if (!semver.valid(this.appVersion)) {
      throw new Error(`Host app version is not valid SemVer: ${this.appVersion}`)
    }
    if (!isAppVersionCompatible(this.appVersion, minimum)) {
      throw new Error(
        `Plugin ${manifest.id}@${manifest.version} requires app ${minimum} or newer (current ${this.appVersion})`
      )
    }
  }

  private availableNativeCapabilities(): readonly string[] {
    const native = this.runtime.context.get("native") as PluginNativeService | undefined
    if (!native?.isNative) return []
    return native.capabilities.list().map((capability) => `${capability.id}@${capability.version}`)
  }

  private validateNativeCapabilityProfile(): void {
    const native = this.runtime.context.get("native") as PluginNativeService | undefined
    if (!native?.isNative) return
    const available = new Set(this.availableNativeCapabilities())
    const missing = (this.composition.nativeCapabilities ?? []).filter(
      (capability) => !available.has(capability)
    )
    if (missing.length > 0) {
      throw new Error(`Composition native capabilities are not implemented: ${missing.join(", ")}`)
    }
  }

  private async preflightPluginBundle(
    pluginIds: readonly string[],
    index: MarketplaceIndex
  ): Promise<{ releases: Map<string, MarketplaceRelease>; ordered: string[] }> {
    const installed = new Map<string, PluginManifest>()
    for (const summary of await this.packages.list()) {
      installed.set(summary.manifest.id, summary.manifest)
    }
    const platform = isCapacitor() ? "android" : "web"
    const releases = new Map<string, MarketplaceRelease>()
    const ordered: string[] = []
    const visiting = new Set<string>()
    const resolved = new Set<string>()

    const visit = (id: string): void => {
      if (resolved.has(id)) return
      if (visiting.has(id)) throw new Error(`Plugin dependency cycle detected: ${id}`)
      visiting.add(id)
      const manifest = this.runtime.get(id)?.manifest ?? installed.get(id)

      let release: MarketplaceRelease | undefined
      if (!manifest) {
        const plugin = index.plugins.find((entry) => entry.id === id)
        if (!plugin) throw new Error(`Plugin not found in market: ${id}`)
        release = selectCompatibleRelease(
          plugin,
          this.appVersion,
          platform,
          this.composition.nativeCapabilities ?? []
        )
        if (!release) {
          throw new Error(
            `No compatible release for plugin ${id} (app ${this.appVersion}, platform ${platform})`
          )
        }
      }
      for (const [dependency, range] of Object.entries(
        manifest?.requires ?? release?.requires ?? {}
      )) {
        visit(dependency)
        const dependencyVersion =
          this.runtime.get(dependency)?.manifest.version ??
          installed.get(dependency)?.version ??
          releases.get(dependency)?.version
        if (dependencyVersion && !semver.satisfies(dependencyVersion, range)) {
          throw new Error(
            `Plugin dependency ${dependency}@${dependencyVersion} does not satisfy ${range}`
          )
        }
      }
      for (const service of manifest?.inject ?? release?.inject ?? []) {
        if (this.runtime.context.get(service) != null) continue
        if ((manifest?.provides ?? release?.provides ?? []).includes(service)) continue
        const installedProvider = Array.from(installed.values()).find((candidate) =>
          candidate.provides?.includes(service)
        )
        if (installedProvider) {
          visit(installedProvider.id)
          continue
        }
        const compositionProvider = Array.from(this.compositionPlugins.values()).find((plugin) =>
          plugin.manifest.provides?.includes(service)
        )
        if (compositionProvider) {
          visit(compositionProvider.manifest.id)
          continue
        }
        const marketProvider = index.plugins.find((plugin) =>
          selectCompatibleRelease(
            plugin,
            this.appVersion,
            platform,
            this.composition.nativeCapabilities ?? []
          )?.provides?.includes(service)
        )
        if (!marketProvider) throw new Error(`No provider for required service ${service}: ${id}`)
        visit(marketProvider.id)
      }
      if (release) releases.set(id, release)
      visiting.delete(id)
      resolved.add(id)
      ordered.push(id)
    }

    for (const id of new Set(pluginIds)) visit(id)
    return { releases, ordered }
  }

  private async rollback(
    id: string,
    previous: PluginPackageSnapshot | undefined,
    wasDisabled: boolean
  ): Promise<void> {
    this.preferences.setPluginDisabled(id, wasDisabled)
    if (this.runtime.get(id)?.source === "external") await this.runtime.unregisterAndWait(id)
    this.external.get(id)?.dispose()
    this.external.delete(id)
    this.removeStyles(id)
    if (!previous) {
      await this.packages.remove(id)
      return
    }
    await this.packages.restore(previous)
    await this.load(id, true)
    if (wasDisabled) {
      this.runtime.stop(id)
      this.removeStyles(id)
    }
  }

  private orderByPackageRequires(ids: readonly string[]): string[] {
    const tier0: string[] = []
    const tier1: string[] = []
    for (const id of ids) {
      const manifest = this.runtime.get(id)?.manifest
      const isDownstreamAcademicFeature =
        manifest?.kind === "feature" &&
        !manifest.provides?.length &&
        Boolean(manifest.inject?.includes("provider") || manifest.inject?.includes("query"))
      if (isDownstreamAcademicFeature) tier1.push(id)
      else tier0.push(id)
    }
    const prioritized = [...tier0, ...tier1]

    const targetSet = new Set(prioritized)
    const ordered: string[] = []
    const visited = new Set<string>()
    const visiting = new Set<string>()

    const visit = (id: string) => {
      if (visited.has(id) || !targetSet.has(id)) return
      if (visiting.has(id)) return
      visiting.add(id)
      const manifest = this.runtime.get(id)?.manifest
      for (const dep of Object.keys(manifest?.requires ?? {})) {
        visit(dep)
      }
      visiting.delete(id)
      visited.add(id)
      ordered.push(id)
    }

    for (const id of prioritized) visit(id)
    return ordered
  }

  private async mountGroup(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    const ordered = this.orderByPackageRequires(ids)
    const pendingIds: string[] = []
    const batchEnds: Array<() => void> = []
    const tryEnterBatch = (candidate: unknown) => {
      if (
        typeof candidate === "object" &&
        candidate !== null &&
        "beginBatch" in candidate &&
        typeof candidate.beginBatch === "function"
      ) {
        const end: unknown = candidate.beginBatch()
        if (typeof end === "function") batchEnds.push(end as () => void)
      }
    }
    for (const name of ["slots", "ui", "settings"]) {
      tryEnterBatch(this.runtime.context.get(name))
    }
    const stopObserving = this.runtime.context[CONTEXT_INTERNALS].observeServices(
      (name, nextValue) => {
        if (name === "slots" || name === "ui" || name === "settings") {
          tryEnterBatch(nextValue)
        }
      }
    )

    try {
      this.runtime.batch(() => {
        for (const id of ordered) {
          if (this.runtime.get(id)?.source === "external") {
            markPluginStarted(id)
          }
          try {
            this.runtime.start(id)
            if (this.runtime.get(id)?.status !== "active") {
              pendingIds.push(id)
            }
          } catch (error) {
            this.loadErrors.set(id, errorMessage(error))
          }
        }
      })
      const results = await Promise.allSettled(
        pendingIds.map((id) => this.runtime.startAndWait(id, this.pluginStartTimeoutMs))
      )
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") {
          this.loadErrors.set(pendingIds[index]!, errorMessage(result.reason))
        }
      }
      for (const id of ordered) {
        if (this.loadErrors.has(id)) continue
        const state = this.runtime.get(id)
        if (!state) continue
        if (state.status === "failed") {
          this.loadErrors.set(id, state.error ?? `Plugin failed: ${id}`)
        } else if (state.status === "waiting") {
          const missing = this.runtime.missingServices(id)
          this.loadErrors.set(
            id,
            missing.length > 0
              ? `Missing required services: ${missing.join(", ")}`
              : "Plugin dependencies could not be satisfied"
          )
        }
      }
    } finally {
      stopObserving()
      for (let i = batchEnds.length - 1; i >= 0; i -= 1) {
        batchEnds[i]?.()
      }
    }
  }

  private async bootstrapAll(): Promise<void> {
    this.reconcileDisabledAppearance()
    this.recovery = beginPluginBoot(this.appBuild)
    const enabledIds: string[] = []

    this.runtime.batch(() => {
      for (const entry of this.composition.plugins) {
        const plugin = this.compositionPlugins.get(entry.id)
        if (!plugin) throw new Error(`Composition module is not available: ${entry.id}`)
        if (!this.runtime.get(entry.id)) {
          const resolvedConfig = this.resolvedCompositionConfigs.get(entry.id) ?? entry.config
          if (isLazyDefinedPlugin(plugin)) {
            this.lazyUnactivated.set(entry.id, plugin)
            const stubInject = plugin.pages.length > 0 || plugin.navigation.length > 0 ? ["ui"] : []
            this.runtime.register(
              plugin.manifest,
              this.createLazyStubExecutable(plugin),
              "builtin",
              resolvedConfig,
              {
                ...(resolvedConfig !== undefined ? { prevalidated: true } : {}),
                overrideInject: stubInject,
              }
            )
          } else {
            this.runtime.register(
              plugin.manifest,
              plugin,
              "builtin",
              resolvedConfig,
              resolvedConfig !== undefined ? { prevalidated: true } : undefined
            )
          }
        }
        if (entry.protected && this.preferences.isPluginDisabled(plugin.manifest.id)) {
          this.preferences.setPluginDisabled(plugin.manifest.id, false)
        }
        const disabled =
          entry.disabled ||
          (!entry.protected && this.preferences.isPluginDisabled(plugin.manifest.id))
        if (disabled) this.runtime.stop(plugin.manifest.id)
        else enabledIds.push(entry.id)
      }
    })

    await this.mountGroup(enabledIds)
    if (this.recovery.safeMode) {
      try {
        this.validateNativeCapabilityProfile()
      } catch (error) {
        this.bootstrapError = errorMessage(error)
      }
    } else {
      this.validateNativeCapabilityProfile()
    }

    if (!this.recovery.safeMode) {
      try {
        await this.loadInstalled()
      } catch (error) {
        this.bootstrapError = errorMessage(error)
      }
    }

    if (typeof globalThis.setTimeout === "function" && !this.disposal) {
      const handle = globalThis.setTimeout(() => {
        this.bootFinishTimer = undefined
        if (!this.disposal) finishPluginBoot()
      }, this.bootFinishDelayMs)
      this.bootFinishTimer = handle
      if (typeof handle === "object" && handle !== null && "unref" in handle) {
        const unref = (handle as { unref?: unknown }).unref
        if (typeof unref === "function") unref.call(handle)
      }
    }
  }

  private async loadInstalled(): Promise<void> {
    const installed = await this.packages.listSnapshots()
    const enabled = installed.filter(
      (snapshot) => !this.preferences.isPluginDisabled(snapshot.manifest.id)
    )
    if (enabled.length === 0) return
    const loadedIds: string[] = []
    const results = await Promise.allSettled(
      enabled.map(async (snapshot) => {
        await this.loadSnapshot(snapshot, false, false)
        return snapshot.manifest.id
      })
    )
    for (const [index, result] of results.entries()) {
      const id = enabled[index]!.manifest.id
      if (result.status === "fulfilled") {
        loadedIds.push(result.value)
      } else {
        this.loadErrors.set(id, errorMessage(result.reason))
      }
    }
    await this.mountGroup(loadedIds)
  }

  private async load(id: string, replaceActive: boolean, start = true): Promise<void> {
    this.loadErrors.delete(id)
    const snapshot = await this.packages.read(id)
    if (!snapshot) throw new Error(`Installed plugin not found: ${id}`)
    await this.loadSnapshot(snapshot, replaceActive, start)
  }

  private async loadSnapshot(
    snapshot: PluginPackageSnapshot,
    replaceActive: boolean,
    start = true
  ): Promise<void> {
    const id = snapshot.manifest.id
    this.loadErrors.delete(id)
    if (this.compositionPlugins.has(id) || this.runtime.get(id)?.source === "builtin") {
      throw new Error(`External plugin cannot shadow a composition module: ${id}`)
    }
    // Re-validate on every load so packages written for an older host API can
    // never bypass the current manifest contract after a host upgrade.
    const manifest = validatePluginManifest(snapshot.manifest)
    this.assertAppCompatible(manifest)
    const loaded = await loadExternalPlugin(snapshot, {
      hostModules: await this.resolveHostModules(),
    })
    const previous = this.external.get(id)
    const shouldStart = start && (replaceActive || !previous)
    this.external.set(id, loaded)
    this.removeStyles(id)
    try {
      this.runtime.register(
        manifest,
        loaded.definition as RuntimePluginExecutable,
        "external",
        validatePluginConfig(manifest)
      )
      if (shouldStart) {
        markPluginStarted(id)
        await this.runtime.startAndWait(id, this.pluginStartTimeoutMs)
        this.applyStyles(id)
      }
    } catch (error) {
      if (previous) this.external.set(id, previous)
      else this.external.delete(id)
      loaded.dispose()
      throw error
    }
    this.loadErrors.delete(id)
    if (previous && previous !== loaded) previous.dispose()
  }

  private applyStyles(id: string): void {
    if (this.styleElements.has(id)) return
    if (typeof document === "undefined" || !document.head) return
    const loaded = this.external.get(id)
    if (!loaded || loaded.styles.length === 0) return
    const elements = loaded.styles.map((style) => {
      const element = document.createElement("style")
      element.dataset.pluginStyle = `${id}:${style.path}`
      element.textContent = style.text
      document.head.append(element)
      return element
    })
    this.styleElements.set(id, elements)
  }

  private removeStyles(id: string): void {
    for (const element of this.styleElements.get(id) ?? []) element.remove()
    this.styleElements.delete(id)
  }
}

async function readResponseBytes(
  response: Response,
  onProgress: (received: number, total: number | undefined) => void
): Promise<Uint8Array> {
  const length = Number(response.headers.get("content-length"))
  const total = Number.isSafeInteger(length) && length > 0 ? length : undefined
  const reader = response.body?.getReader()
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    onProgress(bytes.byteLength, total)
    return bytes
  }

  onProgress(0, total)
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      chunks.push(value)
      received += value.byteLength
      onProgress(received, total)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  }

  const bytes = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

async function packageInputBytes(input: PluginPackageInput): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  return new Uint8Array(await input.arrayBuffer())
}

async function verifyPackageHash(input: PluginPackageInput, expected: string): Promise<void> {
  const bytes = await packageInputBytes(input)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer)
  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")
  if (actual !== expected.toLowerCase()) throw new Error("Plugin package SHA-256 mismatch")
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isBilingualDictionary(value: unknown): value is PluginTranslations {
  return isPlainRecord(value) && (isPlainRecord(value.zh) || isPlainRecord(value.en))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
