import type {
  ChildrenSpec,
  Context,
  CookieJar,
  DerivedComponentProps,
  HttpRequest,
  HttpResponse,
  ObservableSource,
  PluginIcon,
  SlotComponent,
  ValidInject,
} from "@orahako/sdk"
import type { MfaChallenge, MfaMethod, MfaMethodDescriptor } from "./entities"
import type { ProviderError } from "./errors"
import type { AcademicSliceKey, ProviderReloginOptions, SchoolProvider } from "./slices"

export type { CookieJar } from "@orahako/sdk"

export const WIDGETS_EXAM_CAPABILITY = "widgets.exam@1"
export const REMEMBERED_USERNAME_ARTIFACT = "remembered-username"
export const REMEMBERED_PASSWORD_ARTIFACT = "remembered-password"

export type ProviderFactory = (ctx: Context) => SchoolProvider

export type ProviderExtender = (provider: SchoolProvider, ctx: Context) => SchoolProvider | void

export interface ProviderReloginResult {
  readonly credential: CredentialInput
  readonly artifacts?: Readonly<Record<string, string>>
}

export type ProviderReloginHandler = (
  ctx: Context,
  provider: SchoolProvider
) => Promise<ProviderReloginResult | null | undefined>

export interface ProviderRegistryService {
  registerProvider(schoolId: string, factory: ProviderFactory): () => void
  /**
   * Extends a registered school provider with additional slices or behavior.
   * Automatically revoked when the registering plugin is disposed.
   */
  extendProvider(schoolId: string, extender: ProviderExtender): () => void
  /**
   * Registers an external session-renewal handler for a school (e.g. from a
   * third-party login method plugin). Tried in registration order before the
   * provider's built-in `relogin()`. Automatically revoked on plugin dispose.
   */
  registerReloginHandler(schoolId: string, handler: ProviderReloginHandler): () => void
  runReloginHandlers(
    schoolId: string,
    provider: SchoolProvider
  ): Promise<ProviderReloginResult | null>
  hasProvider(schoolId: string): boolean
  listProviders(): readonly string[]
  createProvider(schoolId: string): SchoolProvider
  subscribe(listener: (schoolId: string) => void): () => void
}

export interface SessionSnapshot {
  readonly activeSchoolId: string | null
  readonly credential: string | null
  readonly username: string | null
  readonly isAuthenticated: boolean
  readonly sessionExpired: boolean
  readonly hasHydrated: boolean
  readonly artifacts: Readonly<Record<string, string>>
}

export interface CredentialInput {
  readonly schoolId: string
  readonly credential: string
  readonly username?: string | null
}

export interface SessionService {
  readonly state: ObservableSource<SessionSnapshot>
  getSnapshot(): SessionSnapshot
  subscribe(listener: () => void): () => void
  setCredential(input: CredentialInput): void
  activateSchool(schoolId: string): void
  clearCredential(schoolId?: string): void
  setSessionExpired(expired: boolean): void
  setArtifact(key: string, value: string | null, schoolId?: string): void
  getArtifact(key: string, schoolId?: string): string | null
  createCookieJar(serialized?: string): CookieJar
  fetchWithJar(jar: CookieJar, request: HttpRequest): Promise<HttpResponse>
}

export type ProviderRuntimeStatus = "unavailable" | "initializing" | "ready" | "error"

export interface ProviderRuntimeSnapshot {
  readonly status: ProviderRuntimeStatus
  readonly schoolId: string | null
  readonly provider: SchoolProvider | null
  readonly error: Error | null
  readonly generation: number
}

export interface ProviderRuntimeService {
  readonly state: ObservableSource<ProviderRuntimeSnapshot>
  getSnapshot(): ProviderRuntimeSnapshot
  subscribe(listener: () => void): () => void
  getActive(): SchoolProvider
  selectSchool(schoolId: string): SchoolProvider
  initialize(): Promise<SchoolProvider>
  reset(): Promise<void>
  logout(): Promise<void>
  relogin(options?: ProviderReloginOptions): Promise<boolean>
}

export interface ProviderQueryPolicy {
  readonly ttl: number
  readonly persist: boolean
}

export interface ProviderQueryIdentity {
  readonly providerId: string
  /** School id plus provider generation; never school protocol fields. */
  readonly providerScope: string
  readonly username: string | null
  readonly feature: string
  readonly params?: unknown
}

export interface PersistentQueryValue<T = unknown> {
  readonly data: T
  readonly updatedAt: number
}

export type QueryStatus = "idle" | "loading" | "success" | "error"

export interface QuerySnapshot<T> {
  readonly status: QueryStatus
  readonly data: T | undefined
  readonly error: ProviderError | Error | null
  readonly isLoading: boolean
  readonly isRefreshing: boolean
  readonly isStale: boolean
  readonly updatedAt: number | null
  refresh(): Promise<T | undefined>
}

export interface QueryDescriptor<T, K extends AcademicSliceKey = AcademicSliceKey> {
  readonly feature: string
  readonly slice?: K
  readonly params?: unknown
  readonly enabled?: boolean | (() => boolean)
  /** Release this source's in-memory handle and record after its last subscriber detaches. */
  readonly releaseOnInactive?: boolean
  /**
   * When true, masks cached data whenever the active session is unauthenticated
   * or marked `sessionExpired` instead of serving stale cached results.
   */
  readonly requireActiveSession?: boolean
  fetcher(provider: SchoolProvider): Promise<T>
}

export interface QueryActivitySnapshot {
  readonly loadingCount: number
  readonly refreshingCount: number
  readonly staleCount: number
}

export interface QueryService {
  source<T, K extends AcademicSliceKey = AcademicSliceKey>(
    descriptor: QueryDescriptor<T, K>
  ): ObservableSource<QuerySnapshot<T>>
  readonly activity: ObservableSource<QueryActivitySnapshot>
  policy(feature: string): ProviderQueryPolicy
  registerPolicy(feature: string, policy: ProviderQueryPolicy): () => void
  invalidate(identity?: Partial<ProviderQueryIdentity>): void
  key(identity: ProviderQueryIdentity): readonly unknown[]
  cacheKey(identity: ProviderQueryIdentity & { username: string }): string
  readPersistent<T>(key: string): PersistentQueryValue<T> | null
  writePersistent<T>(key: string, value: PersistentQueryValue<T>): void
  /**
   * Clear persistent query data. Without an identity filter every entry is
   * removed; provided fields are matched with AND semantics and clear every
   * provider generation for the matching provider/user.
   */
  clearPersistent(identity?: {
    readonly providerId?: string
    readonly username?: string | null
  }): void
}

export type PollingFlagMapping =
  string | ((enabled: boolean) => boolean | Readonly<Record<string, boolean>>)

export interface AcademicNotificationChannelSpec {
  readonly id: string
  readonly order?: number
  readonly slice?: AcademicSliceKey
  readonly toPollingFlag?: PollingFlagMapping
  onDisable?(): void | Promise<void>
  onEnable?(): void | Promise<void>
}

export interface AcademicNotificationChannel extends AcademicNotificationChannelSpec {
  readonly pluginId: string
}

export interface AcademicNotificationService {
  readonly state: ObservableSource<readonly AcademicNotificationChannel[]>
  registerChannel(channel: AcademicNotificationChannelSpec): () => void
  getSnapshot(): readonly AcademicNotificationChannel[]
  subscribe(listener: () => void): () => void
}

export interface MfaRequest {
  readonly username: string
  readonly method?: MfaMethod
  readonly methods?: readonly MfaMethodDescriptor[]
  readonly challenge?: Partial<MfaChallenge>
}

export type MfaResult =
  | {
      readonly type: "code"
      readonly method: string
      readonly methodCode: string
      readonly code: string
    }
  | {
      readonly type: "qr"
      readonly method?: MfaMethod
    }

export interface MfaService {
  show(request: MfaRequest): Promise<MfaResult>
}

export type OverviewWidgetRegion = "summary" | "content"

export interface OverviewWidgetSpec<
  Dict = undefined,
  Children extends ChildrenSpec | undefined = undefined,
  Store = undefined,
  I = undefined,
> {
  readonly id: string
  readonly title?: string
  readonly titleKey?: string
  readonly description?: string
  readonly descriptionKey?: string
  readonly icon?: PluginIcon
  readonly region: OverviewWidgetRegion
  readonly defaultVisible?: boolean
  readonly wide?: boolean
  readonly order?: number
  readonly slice?: AcademicSliceKey
  readonly capability?: string
  readonly dictionary?: Dict
  readonly children?: Children
  readonly store?: Store
  readonly inject?: () => ValidInject<I>
}

export interface OverviewWidgetContribution {
  readonly id: string
  readonly pluginId: string
  readonly providerIndependent?: boolean
  readonly title?: string
  readonly titleKey?: string
  readonly description?: string
  readonly descriptionKey?: string
  readonly icon: PluginIcon
  readonly region: OverviewWidgetRegion
  readonly defaultVisible: boolean
  readonly wide?: boolean
  readonly order?: number
  readonly slice?: AcademicSliceKey
  readonly capability?: string
  readonly dictionary?: unknown
  readonly children?: ChildrenSpec
  readonly store?: unknown
  readonly inject?: () => unknown
  readonly component: SlotComponent<never>
}

export type OverviewRefreshHandler = () => void | Promise<void>

export interface OverviewService {
  readonly state: ObservableSource<readonly OverviewWidgetContribution[]>
  getSnapshot(): readonly OverviewWidgetContribution[]
  subscribe(listener: () => void): () => void
  onRefresh(handler: OverviewRefreshHandler): () => void
  registerWidget<
    Dict = undefined,
    const Children extends ChildrenSpec | undefined = undefined,
    Store = undefined,
    I = undefined,
  >(
    spec: OverviewWidgetSpec<Dict, Children, Store, I>,
    Component: SlotComponent<
      NoInfer<DerivedComponentProps<Record<string, never>, Dict, Children, Store, I>>
    >
  ): () => void
  registerWidget<
    Dict = undefined,
    const Children extends ChildrenSpec | undefined = undefined,
    Store = undefined,
    I = undefined,
  >(
    spec: OverviewWidgetSpec<Dict, Children, Store, I> & {
      readonly component: SlotComponent<
        NoInfer<DerivedComponentProps<Record<string, never>, Dict, Children, Store, I>>
      >
    }
  ): () => void
}

export interface AcademicServiceMap {
  providers: ProviderRegistryService
  session: SessionService
  provider: ProviderRuntimeService
  query: QueryService
  notifications: AcademicNotificationService
  mfa: MfaService
  overview: OverviewService
}

declare module "@orahako/sdk" {
  interface OrahakoServiceMap extends AcademicServiceMap {}

  interface OrahakoEventMap {
    "session/changed"(snapshot: SessionSnapshot): void
    "session/expired"(snapshot: SessionSnapshot): void
    "provider/changed"(snapshot: ProviderRuntimeSnapshot): void
    "provider/ready"(snapshot: ProviderRuntimeSnapshot): void
    "query/invalidate"(identity: Partial<ProviderQueryIdentity> | undefined): void
  }
}
