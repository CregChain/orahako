import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react"
import { toast } from "sonner"
import { AuthCredentialFields, AuthSubmitButton, MfaFlow } from "@orahako/academic-kit"
import {
  getSlice,
  type CredentialInput,
  type MfaMethodDescriptor,
  type ProviderRuntimeSnapshot,
  type SchoolProvider,
  type SessionSnapshot,
} from "@orahako/academic-sdk"
import type {
  DerivedComponentProps,
  ObservableSource,
  PluginSlotRegistrySnapshot,
  SlotComponent,
} from "@orahako/sdk"
import { blurActiveElement, Checkbox, cn, useHaptics } from "@orahako/ui-primitives"
import { type AuthLoginMethodOwner } from "./slots"
import type { AuthUiDictionary } from "./dictionary"
import {
  formatRateLimitMessage,
  type RateLimitResult,
  type RememberedCredentialEntry,
  type RememberedCredentialsStoreInstance,
} from "./stores"

const ONBOARDING_COMPLETING_EVENT = "orahako:onboarding-completing"
const LOGIN_SUCCESS_DURATION_MS = 850

const LOGIN_ANIMATION_STYLE = `
@keyframes orahako-login-frame {
  from {
    opacity: 0;
    transform: translate3d(0, 18px, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
@keyframes orahako-login-handoff {
  from {
    opacity: 0;
    transform: translate3d(0, 26px, 0) scale(0.985);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
  }
}
@keyframes orahako-login-draw {
  from {
    stroke-dashoffset: 100;
    opacity: 0;
  }
  20% {
    opacity: 1;
  }
  to {
    stroke-dashoffset: 0;
    opacity: 1;
  }
}
@keyframes orahako-login-step-forward {
  from {
    opacity: 0;
    transform: translate3d(24px, 0, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
@keyframes orahako-login-step-back {
  from {
    opacity: 0;
    transform: translate3d(-24px, 0, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
@keyframes orahako-login-field {
  from {
    opacity: 0;
    transform: translate3d(0, 10px, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
@keyframes orahako-login-orbit-slow {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
@keyframes orahako-login-spin-cw {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
@keyframes orahako-login-spin-ccw {
  from {
    transform: rotate(45deg);
  }
  to {
    transform: rotate(-315deg);
  }
}
@keyframes orahako-login-pulse {
  0%, 100% {
    transform: rotate(45deg) scale(1);
    opacity: 1;
  }
  50% {
    transform: rotate(45deg) scale(0.76);
    opacity: 0.55;
  }
}
@keyframes orahako-login-loading-enter {
  from {
    opacity: 0;
    transform: scale(0.96);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
@keyframes orahako-login-success-circle {
  0% {
    transform: scale(0.72);
    opacity: 0;
  }
  65% {
    transform: scale(1.04);
    opacity: 1;
  }
  100% {
    transform: scale(1);
    opacity: 1;
  }
}
@keyframes orahako-login-success-ripple {
  0% {
    transform: scale(0.84);
    opacity: 0.45;
  }
  100% {
    transform: scale(1.32);
    opacity: 0;
  }
}
@keyframes orahako-login-success-check {
  from {
    stroke-dashoffset: 100;
  }
  to {
    stroke-dashoffset: 0;
  }
}
@keyframes orahako-login-status-text {
  from {
    opacity: 0;
    transform: translate3d(0, 6px, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
[data-login-frame] {
  animation: orahako-login-frame 460ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
[data-login-frame][data-login-handoff="true"] {
  animation: orahako-login-handoff 560ms cubic-bezier(0.22, 1, 0.36, 1) 140ms both;
}
[data-login-draw] {
  stroke-dasharray: 100;
  stroke-dashoffset: 100;
  animation: orahako-login-draw 1000ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
[data-login-orbit] {
  transform-origin: 160px 160px;
  animation: orahako-login-orbit-slow 64s linear infinite;
}
[data-login-step="credentials"][data-login-direction="back"] {
  animation: orahako-login-step-back 340ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
[data-login-step="mfa"] {
  animation: orahako-login-step-forward 360ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
[data-login-field] {
  animation: orahako-login-field 360ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
[data-login-loading] {
  animation: orahako-login-loading-enter 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
[data-login-loader-outer] {
  transform-origin: 48px 48px;
  animation: orahako-login-spin-cw 6.5s linear infinite;
}
[data-login-loader-inner] {
  transform-origin: 48px 48px;
  animation: orahako-login-spin-ccw 4.8s linear infinite;
}
[data-login-loader-core] {
  transform-origin: 48px 48px;
  animation: orahako-login-pulse 2s ease-in-out infinite;
}
[data-login-success-circle] {
  transform-origin: 48px 48px;
  animation: orahako-login-success-circle 420ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
[data-login-success-ripple] {
  transform-origin: 48px 48px;
  animation: orahako-login-success-ripple 720ms cubic-bezier(0.22, 1, 0.36, 1) 80ms both;
}
[data-login-success-check] {
  stroke-dasharray: 100;
  stroke-dashoffset: 100;
  animation: orahako-login-success-check 360ms cubic-bezier(0.22, 1, 0.36, 1) 180ms forwards;
}
[data-login-status-text] {
  animation: orahako-login-status-text 320ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes orahako-login-exit {
  from {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
  }
  to {
    opacity: 0;
    transform: translate3d(0, -14px, 0) scale(0.97);
  }
}
[data-login-frame][data-login-exiting="true"] {
  animation: orahako-login-exit 280ms cubic-bezier(0.22, 1, 0.36, 1) 560ms forwards;
}
@media (prefers-reduced-motion: reduce) {
  [data-login-frame],
  [data-login-frame][data-login-handoff="true"],
  [data-login-frame][data-login-exiting="true"],
  [data-login-draw],
  [data-login-orbit],
  [data-login-step="credentials"][data-login-direction="back"],
  [data-login-step="mfa"],
  [data-login-field],
  [data-login-loading],
  [data-login-loader-outer],
  [data-login-loader-inner],
  [data-login-loader-core],
  [data-login-success-circle],
  [data-login-success-ripple],
  [data-login-success-check],
  [data-login-status-text] {
    animation: none;
    transition: none;
    stroke-dashoffset: 0;
    opacity: 1;
  }
}
`.trim()

export const loginPageChildren = {
  "auth.login.footer": { kind: "list" },
  "auth.login.methods": { kind: "keyed" },
} as const

const WEB_LOGIN_METHOD = "web"

function contributedLoginMethods(snapshot: PluginSlotRegistrySnapshot): readonly string[] {
  return [
    ...new Set(
      snapshot.contributions
        .filter(
          (contribution) =>
            contribution.slot === "auth.login.methods" && typeof contribution.key === "string"
        )
        .map((contribution) => contribution.key!)
    ),
  ]
}

function loginMethodElementId(method: string, part: "tab" | "panel"): string {
  return `orahako-login-method-${part}-${encodeURIComponent(method)}`
}

export interface LoginPageInject {
  readonly hooks: {
    readonly session: ObservableSource<SessionSnapshot>
    readonly provider: ObservableSource<ProviderRuntimeSnapshot>
    readonly rememberHydrated: ObservableSource<boolean>
    readonly loginMethods: ObservableSource<PluginSlotRegistrySnapshot>
  }
  readonly canRemember: boolean
  readonly isTablet?: () => boolean
  /** Resolve the already-selected school provider; login never changes schools. */
  readonly prepareProvider: () => Promise<SchoolProvider | null>
  readonly setCredential: (
    input: CredentialInput,
    remembered: RememberedCredentialEntry | null,
    artifacts?: Readonly<Record<string, string>>
  ) => void
  readonly rememberCredential: (
    schoolId: string,
    remembered: RememberedCredentialEntry | null
  ) => void
  readonly redirectAfterLogin: () => void
  readonly checkRateLimit: () => RateLimitResult
  readonly recordLoginAttempt: () => void
}

export type LoginPageProps = DerivedComponentProps<
  Record<string, never>,
  AuthUiDictionary,
  typeof loginPageChildren,
  RememberedCredentialsStoreInstance,
  LoginPageInject
>

function isCaptchaError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("code" in error && typeof error.code === "string") {
    return error.code === "NEED_CAPTCHA" || error.code === "AUTH_CAPTCHA_REQUIRED"
  }
  return false
}

function GeometricBrandMark({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={cn("size-5 shrink-0 text-foreground", className)}
      fill="none"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="4" stroke="currentColor" strokeWidth="1.5" />
      <rect
        x="8.2"
        y="8.2"
        width="7.6"
        height="7.6"
        transform="rotate(45 12 12)"
        fill="currentColor"
      />
    </svg>
  )
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  try {
    return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches)
  } catch {
    return false
  }
}

function AuthenticatingStage({
  phase,
  label,
}: {
  readonly phase: "loading" | "success"
  readonly label: string
}) {
  return (
    <div
      data-login-loading={phase}
      role="status"
      aria-live="polite"
      className="flex min-h-72 flex-col items-center justify-center gap-6 py-10 text-center"
    >
      <svg viewBox="0 0 96 96" className="size-24 text-foreground" fill="none" aria-hidden="true">
        {phase === "loading" ? (
          <>
            <g data-login-loader-outer="">
              <circle
                cx="48"
                cy="48"
                r="38"
                stroke="currentColor"
                strokeOpacity="0.28"
                strokeWidth="1"
                strokeDasharray="4 6"
              />
              <circle cx="48" cy="10" r="2.2" fill="currentColor" />
            </g>
            <circle
              cx="48"
              cy="48"
              r="28"
              stroke="currentColor"
              strokeOpacity="0.45"
              strokeWidth="1"
            />
            <g data-login-loader-inner="">
              <rect
                x="29"
                y="29"
                width="38"
                height="38"
                rx="7"
                stroke="currentColor"
                strokeWidth="1.25"
              />
            </g>
            <g data-login-loader-core="">
              <rect x="42" y="42" width="12" height="12" rx="2" fill="currentColor" />
            </g>
          </>
        ) : (
          <>
            <circle
              cx="48"
              cy="48"
              r="34"
              stroke="currentColor"
              strokeWidth="1"
              data-login-success-ripple=""
            />
            <circle cx="48" cy="48" r="28" fill="currentColor" data-login-success-circle="" />
            <path
              d="M36 48.5 L44.5 57 L61 39.5"
              pathLength={100}
              stroke="var(--background)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              data-login-success-check=""
            />
          </>
        )}
      </svg>
      <p
        key={phase}
        data-login-status-text=""
        className={cn(
          "text-sm font-medium tracking-wide",
          phase === "success" ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {label}
      </p>
    </div>
  )
}

function AmbientGeometry({ handoffKey }: { readonly handoffKey: number }) {
  return (
    <div
      key={handoffKey}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {/* Subtle monochrome architectural grid */}
      <div
        className="absolute inset-0 opacity-[0.04] dark:opacity-[0.06]"
        style={{
          backgroundImage:
            "linear-gradient(to right, currentColor 1px, transparent 1px), linear-gradient(to bottom, currentColor 1px, transparent 1px)",
          backgroundSize: "56px 56px",
          maskImage: "radial-gradient(circle at 50% 45%, black 12%, transparent 74%)",
          WebkitMaskImage: "radial-gradient(circle at 50% 45%, black 12%, transparent 74%)",
        }}
      />

      {/* Top-right geometric wireframe motif — positioned below header with clear breathing room */}
      <svg
        viewBox="0 0 320 320"
        className="absolute top-4 -right-14 size-64 text-foreground opacity-20 sm:top-6 sm:-right-8 sm:size-80"
        fill="none"
      >
        <g data-login-orbit="">
          <circle
            cx="160"
            cy="160"
            r="128"
            stroke="currentColor"
            strokeWidth="1"
            strokeDasharray="3 8"
          />
        </g>
        <circle
          cx="160"
          cy="160"
          r="92"
          pathLength={100}
          stroke="currentColor"
          strokeWidth="1"
          data-login-draw=""
          style={{ animationDelay: "120ms" }}
        />
        <rect
          x="96"
          y="96"
          width="128"
          height="128"
          rx="16"
          pathLength={100}
          transform="rotate(45 160 160)"
          stroke="currentColor"
          strokeWidth="1"
          data-login-draw=""
          style={{ animationDelay: "220ms" }}
        />
        <line
          x1="20"
          y1="160"
          x2="300"
          y2="160"
          pathLength={100}
          stroke="currentColor"
          strokeWidth="0.75"
          strokeOpacity="0.5"
          data-login-draw=""
          style={{ animationDelay: "80ms" }}
        />
        <line
          x1="160"
          y1="20"
          x2="160"
          y2="300"
          pathLength={100}
          stroke="currentColor"
          strokeWidth="0.75"
          strokeOpacity="0.5"
          data-login-draw=""
          style={{ animationDelay: "140ms" }}
        />
      </svg>

      {/* Bottom-left diagonal hairline accent */}
      <svg
        viewBox="0 0 240 240"
        className="absolute bottom-4 -left-14 hidden size-56 text-foreground opacity-15 sm:bottom-6 sm:-left-8 sm:block"
        fill="none"
      >
        <rect
          x="36"
          y="36"
          width="168"
          height="168"
          rx="20"
          pathLength={100}
          stroke="currentColor"
          strokeWidth="1"
          data-login-draw=""
          style={{ animationDelay: "180ms" }}
        />
        <line
          x1="0"
          y1="240"
          x2="240"
          y2="0"
          pathLength={100}
          stroke="currentColor"
          strokeWidth="1"
          data-login-draw=""
          style={{ animationDelay: "260ms" }}
        />
      </svg>
    </div>
  )
}

export const LoginPage: SlotComponent<LoginPageProps> = (props) => {
  const { t, useStore, renderSlot } = props
  const session = props.useSession()
  const providerSnap = props.useProvider()
  const rememberHydrated = props.useRememberHydrated()
  const loginMethodsSnapshot = props.useLoginMethods()

  const activeSchoolId = session.activeSchoolId ?? providerSnap.schoolId ?? ""
  const schoolDisplayName = providerSnap.provider?.name ?? ""
  const loginMethods = useMemo(
    () => contributedLoginMethods(loginMethodsSnapshot),
    [loginMethodsSnapshot]
  )

  // Step & transition state
  const [step, setStep] = useState<"credentials" | "mfa">("credentials")
  const [stepDirection, setStepDirection] = useState<"initial" | "forward" | "back">("initial")
  const [handoffTick, setHandoffTick] = useState(0)
  const [loginMethod, setLoginMethod] = useState<string>(WEB_LOGIN_METHOD)
  const [methodBusy, setMethodBusy] = useState(false)

  // Step 1: Credentials state
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [remember, setRemember] = useState(false)
  const [captcha, setCaptcha] = useState("")
  const [captchaUrl, setCaptchaUrl] = useState<string | null>(null)
  const [needsCaptcha, setNeedsCaptcha] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loginSucceeded, setLoginSucceeded] = useState(false)
  const [countdown, setCountdown] = useState(0)

  // Step 2: Inline MFA coordination
  const [mfaProvider, setMfaProvider] = useState<SchoolProvider | null>(null)
  const [mfaMethods, setMfaMethods] = useState<readonly MfaMethodDescriptor[] | undefined>(
    undefined
  )
  const [mfaSubmitting, setMfaSubmitting] = useState(false)

  const rememberedForSchool = useStore((state) =>
    activeSchoolId ? state.bySchool[activeSchoolId] : undefined
  )

  const performHaptic = useHaptics()
  const completeLoginWithTransition = useCallback(() => {
    performHaptic("confirm")
    if (prefersReducedMotion()) {
      props.redirectAfterLogin()
      return
    }
    setLoginSucceeded(true)
  }, [performHaptic, props])

  const selectLoginMethod = useCallback(
    (method: string): void => {
      if (method === loginMethod || loading || methodBusy || mfaSubmitting) return
      setStep("credentials")
      setStepDirection("initial")
      setLoginMethod(method)
    },
    [loading, loginMethod, methodBusy, mfaSubmitting]
  )

  const completeContributedLogin = useCallback(
    (
      method: string,
      credential: CredentialInput,
      artifacts?: Readonly<Record<string, string>>,
      remembered: RememberedCredentialEntry | null = null
    ): void => {
      if (loginMethod !== method || activeSchoolId !== credential.schoolId) return
      setMethodBusy(false)
      props.setCredential(
        credential,
        props.canRemember && remembered ? remembered : null,
        artifacts
      )
      completeLoginWithTransition()
    },
    [activeSchoolId, completeLoginWithTransition, loginMethod, props]
  )

  const loginMethodOwner = useCallback(
    (method: string, view: "tab" | "panel"): AuthLoginMethodOwner => ({
      schoolId: activeSchoolId || null,
      schoolName: schoolDisplayName,
      view,
      active: loginMethod === method,
      disabled: loading || methodBusy || mfaSubmitting,
      tabId: loginMethodElementId(method, "tab"),
      panelId: loginMethodElementId(method, "panel"),
      canRemember: props.canRemember,
      rememberedCredential: rememberedForSchool ?? null,
      select: () => selectLoginMethod(method),
      setStage: (stage) => setStep(stage === "verification" ? "mfa" : "credentials"),
      setBusy: setMethodBusy,
      complete: (credential, artifacts, remembered) =>
        completeContributedLogin(method, credential, artifacts, remembered),
    }),
    [
      activeSchoolId,
      completeContributedLogin,
      loading,
      loginMethod,
      methodBusy,
      mfaSubmitting,
      props.canRemember,
      rememberedForSchool,
      schoolDisplayName,
      selectLoginMethod,
    ]
  )

  useEffect(() => {
    setStep("credentials")
    setStepDirection("initial")
    setLoginMethod(WEB_LOGIN_METHOD)
    setMethodBusy(false)
  }, [activeSchoolId])

  useEffect(() => {
    if (loginMethod !== WEB_LOGIN_METHOD && !loginMethods.includes(loginMethod)) {
      setLoginMethod(WEB_LOGIN_METHOD)
      setMethodBusy(false)
    }
  }, [loginMethod, loginMethods])

  useEffect(() => {
    if (!loginSucceeded) return
    const timer = setTimeout(props.redirectAfterLogin, LOGIN_SUCCESS_DURATION_MS)
    return () => clearTimeout(timer)
  }, [loginSucceeded, props.redirectAfterLogin])

  // Synchronized entrance handoff when onboarding finishes
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return
    const onOnboardingCompleting = () => {
      setHandoffTick((tick) => tick + 1)
    }
    window.addEventListener(ONBOARDING_COMPLETING_EVENT, onOnboardingCompleting)
    return () => {
      window.removeEventListener(ONBOARDING_COMPLETING_EVENT, onOnboardingCompleting)
    }
  }, [])

  useEffect(() => {
    if (!props.canRemember || !rememberHydrated || !activeSchoolId) return
    if (rememberedForSchool) {
      setUsername(rememberedForSchool.username)
      setPassword(rememberedForSchool.password)
      setRemember(true)
    }
  }, [props.canRemember, rememberHydrated, rememberedForSchool, activeSchoolId])

  useEffect(() => {
    if (countdown <= 0) return
    const timer = setInterval(() => {
      setCountdown((current) => {
        if (current <= 1) {
          clearInterval(timer)
          return 0
        }
        return current - 1
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [countdown])

  const activeMfaProvider = mfaProvider ?? providerSnap.provider
  const activeMfaAuth = getSlice(activeMfaProvider, "auth")

  async function resolveActiveProvider(): Promise<SchoolProvider | null> {
    if (providerSnap.provider) return providerSnap.provider
    return props.prepareProvider()
  }

  function rememberedEntry(user: string, pass: string): RememberedCredentialEntry | null {
    return props.canRemember && remember ? { username: user, password: pass } : null
  }

  function refreshCaptchaDisplay(activeProvider: SchoolProvider) {
    const auth = getSlice(activeProvider, "auth")
    const rawUrl = auth?.getCaptchaUrl?.() ?? null
    setNeedsCaptcha(true)
    setCaptchaUrl(rawUrl?.startsWith("data:") ? rawUrl : rawUrl ? `${rawUrl}?${Date.now()}` : null)
  }

  async function handleCheckCaptcha() {
    if (!username || !activeSchoolId) return
    const activeProvider = await resolveActiveProvider()
    const auth = getSlice(activeProvider, "auth")
    if (!activeProvider || !auth) return
    try {
      await auth.resetLoginSession()
      await auth.prepareLogin()
      const captchaNeeded = (await auth.checkCaptchaNeeded?.(username)) ?? false
      if (captchaNeeded) {
        refreshCaptchaDisplay(activeProvider)
      } else {
        setNeedsCaptcha(false)
        setCaptcha("")
        setCaptchaUrl(null)
      }
    } catch {
      // Ignore background captcha probe failures until explicit submit.
    }
  }

  function enterMfaStep(activeProvider: SchoolProvider, methods?: readonly MfaMethodDescriptor[]) {
    setMfaProvider(activeProvider)
    setMfaMethods(methods)
    setStepDirection("forward")
    setStep("mfa")
  }

  function handleBackToCredentials() {
    setMfaMethods(undefined)
    setStepDirection("back")
    setStep("credentials")
  }

  async function doLogin(skipRateLimitCheck: boolean) {
    const activeProvider = activeSchoolId ? await resolveActiveProvider() : null
    const auth = getSlice(activeProvider, "auth")
    if (!activeProvider || !auth) {
      toast.error(t("login.errorProviderUnavailable"))
      return
    }

    setLoading(true)
    try {
      if (!skipRateLimitCheck) {
        props.recordLoginAttempt()
      }
      if (!needsCaptcha) {
        await auth.resetLoginSession()
        await auth.prepareLogin()
      }

      const res = await auth.loginStep1({
        username,
        password,
        ...(needsCaptcha ? { captcha } : {}),
        skipRateLimit: skipRateLimitCheck,
      })

      if (res.authenticated && res.credential) {
        props.setCredential(
          {
            schoolId: activeProvider.id,
            credential: res.credential,
            username,
          },
          rememberedEntry(username, password)
        )
        completeLoginWithTransition()
        return
      }

      if (res.needsMfa) {
        toast.info(t("login.mfaRequired"))
        enterMfaStep(activeProvider, res.mfaMethods)
        return
      }

      performHaptic("reject")
      toast.error(t("login.errorLoginFailed"))
    } catch (err) {
      performHaptic("reject")
      if (isCaptchaError(err)) {
        toast.error(t("login.errorCaptchaRequired"))
        await handleCheckCaptcha()
      } else {
        const message = err instanceof Error ? err.message : ""
        toast.error(message || t("login.errorLoginFailed"))
      }
    } finally {
      setLoading(false)
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (!username || !password) {
      performHaptic("reject")
      toast.error(t("login.errorMissingCredentials"))
      return
    }
    blurActiveElement()

    const limit = props.checkRateLimit()
    if (!limit.allowed) {
      toast.error(
        formatRateLimitMessage(
          limit,
          t,
          "login.errorRateLimitWindow",
          "login.errorRateLimitInterval"
        ),
        {
          action: {
            label: t("login.skipRateLimit"),
            onClick: () => {
              void doLogin(true)
            },
          },
        }
      )
      setCountdown(Math.ceil(limit.retryAfterMs / 1000))
      return
    }

    await doLogin(false)
  }

  async function completeMfaLogin(credential: string) {
    const activeProvider = activeMfaProvider ?? (await resolveActiveProvider())
    if (!activeProvider) throw new Error(t("login.errorProviderUnavailable"))
    if (credential) {
      props.setCredential(
        {
          schoolId: activeProvider.id,
          credential,
          username,
        },
        rememberedEntry(username, password)
      )
    } else {
      props.rememberCredential(activeProvider.id, rememberedEntry(username, password))
    }
    completeLoginWithTransition()
  }

  const showStatusStage = loginSucceeded || (loginMethod === WEB_LOGIN_METHOD && loading)
  const statusPhase: "loading" | "success" = loginSucceeded ? "success" : "loading"
  const statusLabel = loginSucceeded
    ? t("login.loginSuccess")
    : mfaSubmitting
      ? t("login.mfaVerifying")
      : t("login.loggingIn")

  function renderLoginMethodTabs() {
    if (loginMethods.length === 0 || step !== "credentials") return null
    return (
      <div
        role="tablist"
        aria-label={t("login.method")}
        className="mb-6 grid gap-1 rounded-xl bg-muted/75 p-1"
        style={{ gridTemplateColumns: `repeat(${loginMethods.length + 1}, minmax(0, 1fr))` }}
      >
        <button
          type="button"
          role="tab"
          id={loginMethodElementId(WEB_LOGIN_METHOD, "tab")}
          aria-controls={loginMethodElementId(WEB_LOGIN_METHOD, "panel")}
          aria-selected={loginMethod === WEB_LOGIN_METHOD}
          disabled={loading || methodBusy || mfaSubmitting}
          onClick={() => selectLoginMethod(WEB_LOGIN_METHOD)}
          className={cn(
            "h-9 rounded-lg px-2 text-xs font-medium transition-all disabled:opacity-50",
            loginMethod === WEB_LOGIN_METHOD
              ? "bg-card text-primary shadow-[0_1px_2px_oklch(0_0_0/0.06)] dark:bg-primary/16 dark:shadow-none"
              : "bg-transparent text-muted-foreground hover:text-foreground"
          )}
        >
          {t("login.methodWeb")}
        </button>
        {loginMethods.map((method) => (
          <div key={method} className="contents">
            {renderSlot("auth.login.methods", loginMethodOwner(method, "tab"), { key: method })}
          </div>
        ))}
      </div>
    )
  }

  return (
    <div
      data-auth-login-page=""
      className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-x-hidden overflow-y-auto bg-background px-5 py-10 text-foreground sm:px-8"
    >
      <style data-login-animations="">{LOGIN_ANIMATION_STYLE}</style>
      <AmbientGeometry handoffKey={handoffTick} />

      <div
        key={handoffTick}
        data-login-frame=""
        data-login-handoff={handoffTick > 0 ? "true" : undefined}
        data-login-exiting={loginSucceeded ? "true" : undefined}
        className="relative z-10 w-full max-w-md"
      >
        {showStatusStage ? (
          <AuthenticatingStage phase={statusPhase} label={statusLabel} />
        ) : (
          <>
            {mfaSubmitting && <AuthenticatingStage phase={statusPhase} label={statusLabel} />}
            <div className={mfaSubmitting ? "hidden" : undefined}>
              {/* Top bar: brand mark + clean hairline divider */}
              <div className="mb-8 flex flex-col gap-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <GeometricBrandMark />
                    <span className="truncate text-sm font-semibold tracking-wide">
                      {t("login.title")}
                    </span>
                  </div>
                </div>
                <div className="h-px w-full bg-border" aria-hidden="true">
                  {step === "mfa" && (
                    <div className="h-full w-full bg-primary transition-all duration-300" />
                  )}
                </div>
              </div>

              {renderLoginMethodTabs()}

              {/* Main stage */}
              <div>
                {loginMethod !== WEB_LOGIN_METHOD ? (
                  <section
                    role="tabpanel"
                    id={loginMethodElementId(loginMethod, "panel")}
                    aria-labelledby={loginMethodElementId(loginMethod, "tab")}
                  >
                    {renderSlot("auth.login.methods", loginMethodOwner(loginMethod, "panel"), {
                      key: loginMethod,
                    })}
                  </section>
                ) : step === "credentials" ? (
                  <section
                    key="credentials"
                    role="tabpanel"
                    id={loginMethodElementId(WEB_LOGIN_METHOD, "panel")}
                    aria-labelledby={
                      loginMethods.length > 0
                        ? loginMethodElementId(WEB_LOGIN_METHOD, "tab")
                        : undefined
                    }
                    data-login-step="credentials"
                    data-login-direction={stepDirection}
                  >
                    <div className="mb-7">
                      {schoolDisplayName && (
                        <p className="mb-2 inline-flex items-center gap-2 text-xs text-muted-foreground">
                          <span
                            className="inline-block size-1.5 rounded-full bg-primary"
                            aria-hidden="true"
                          />
                          <span>{schoolDisplayName}</span>
                        </p>
                      )}
                      <h1 className="text-2xl font-semibold tracking-tight">
                        {t("login.heading")}
                      </h1>
                      <p className="mt-1.5 text-sm text-muted-foreground">{t("login.subtitle")}</p>
                    </div>

                    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-6">
                      <AuthCredentialFields
                        t={t}
                        idPrefix="orahako-login"
                        username={username}
                        password={password}
                        captcha={captcha}
                        needsCaptcha={needsCaptcha}
                        captchaUrl={captchaUrl}
                        disabled={loading}
                        onUsernameChange={setUsername}
                        onPasswordChange={setPassword}
                        onCaptchaChange={setCaptcha}
                        onUsernameBlur={() => void handleCheckCaptcha()}
                        onCaptchaRefresh={() => void handleCheckCaptcha()}
                      />

                      {/* Remember password */}
                      {props.canRemember && (
                        <div
                          data-login-field=""
                          style={{ animationDelay: "180ms" }}
                          className="flex items-center gap-2.5 pt-1"
                        >
                          <Checkbox
                            id="orahako-login-remember"
                            checked={remember}
                            onCheckedChange={(checked) => setRemember(checked === true)}
                          />
                          <label
                            htmlFor="orahako-login-remember"
                            className="cursor-pointer text-sm text-muted-foreground select-none hover:text-foreground"
                          >
                            {t("login.remember")}
                          </label>
                        </div>
                      )}

                      {/* Submit button */}
                      <div data-login-field="" style={{ animationDelay: "220ms" }} className="pt-2">
                        <AuthSubmitButton
                          t={t}
                          loading={loading}
                          disabled={loading || countdown > 0}
                          countdown={countdown}
                        />
                      </div>

                      {renderSlot("auth.login.footer", {
                        schoolId: activeSchoolId ?? null,
                        disabled: loading,
                      })}
                    </form>
                  </section>
                ) : (
                  <section key="mfa" data-login-step="mfa">
                    {activeMfaAuth && (
                      <MfaFlow
                        auth={activeMfaAuth}
                        username={username}
                        isTablet={props.isTablet?.() ?? false}
                        t={t}
                        methods={mfaMethods}
                        onBack={handleBackToCredentials}
                        onComplete={completeMfaLogin}
                        onSubmittingChange={setMfaSubmitting}
                      />
                    )}
                  </section>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
