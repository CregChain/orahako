import { useMemo, useRef, useState, useEffect, type FormEvent, type ReactNode } from "react"
import { ArrowLeft, ArrowRight, Eye, EyeOff, RefreshCw, ShieldCheck } from "lucide-react"
import { toast } from "sonner"
import type {
  AuthSlice,
  MfaMethod,
  MfaMethodDescriptor,
  QrMfaPollResult,
} from "@orahako/academic-sdk"
import { defineDictionary } from "@orahako/sdk"
import { blurActiveElement, Button, cn, Input, Spinner } from "@orahako/ui-primitives"

export const authFlowDictionary = defineDictionary({
  zh: {
    login: {
      title: "酸橙盒",
      subtitle: "使用校园统一身份认证账号登录",
      heading: "登录账号",
      method: "登录方式",
      methodWeb: "Web",
      usernameLabel: "学号",
      usernamePlaceholder: "请输入学号",
      passwordLabel: "密码",
      passwordPlaceholder: "请输入密码",
      showPassword: "显示密码",
      hidePassword: "隐藏密码",
      captchaLabel: "验证码",
      captchaPlaceholder: "请输入验证码",
      captchaRefreshHint: "点击刷新验证码",
      remember: "记住密码",
      submit: "继续登录",
      loggingIn: "登录中...",
      mfaRequired: "需要完成二次验证",
      mfaHeading: "二次验证",
      mfaDescription: "为保障账号安全，请选择验证方式并完成验证",
      mfaMethod: "验证方式",
      mfaMethodCode: "动态验证码",
      mfaMethodQr: "扫码认证",
      mfaDiscovering: "正在获取可用的验证方式...",
      mfaNoMethods: "当前账号暂无可用的二次验证方式，请联系学校管理员",
      mfaRequest: "获取验证码",
      mfaRequesting: "发送中...",
      mfaResend: "已发送 ({seconds}s)",
      mfaSent: "验证码已发送至",
      mfaSentFallback: "验证设备",
      mfaCodeLabel: "验证码",
      mfaCodePlaceholder: "请输入验证码",
      mfaVerify: "验证并登录",
      mfaVerifying: "验证中...",
      mfaBack: "返回修改账号",
      mfaQrOpen: "获取二维码",
      mfaQrOpening: "正在获取二维码...",
      mfaQrWaiting: "请使用其他设备扫码完成验证",
      mfaQrScanned: "已扫码，请在设备上确认登录",
      mfaQrConfirmed: "扫码认证成功",
      mfaQrFailed: "扫码认证失败",
      mfaQrExpired: "二维码已失效，请重新获取",
      mfaQrRetry: "重新获取",
      errorMfaRequestFailed: "获取验证码失败",
      errorMfaQrFailed: "扫码认证失败，请重试",
      loginSuccess: "登录成功",
      errorMissingCredentials: "请输入学号和密码",
      errorLoginFailed: "登录失败，请检查学号、密码与验证码",
      errorCaptchaRequired: "请输入验证码",
      errorMfaVerifyFailed: "MFA 验证失败",
      errorProviderUnavailable: "当前选择的学校暂无可用登录服务",
      errorRateLimitInterval: "登录过于频繁，请 {seconds} 秒后再试",
      errorRateLimitWindow: "15分钟内登录次数已达上限，请 {minutes}:{seconds} 后再试",
      retryAfter: "{seconds} 秒后可重试",
      skipRateLimit: "仍然登录",
    },
  },
  en: {
    login: {
      title: "Orahako",
      subtitle: "Sign in with your campus identity account",
      heading: "Sign In",
      method: "Sign-in method",
      methodWeb: "Web",
      usernameLabel: "Student ID",
      usernamePlaceholder: "Enter student ID",
      passwordLabel: "Password",
      passwordPlaceholder: "Enter password",
      showPassword: "Show password",
      hidePassword: "Hide password",
      captchaLabel: "Captcha",
      captchaPlaceholder: "Enter captcha",
      captchaRefreshHint: "Click to refresh captcha",
      remember: "Remember password",
      submit: "Continue",
      loggingIn: "Signing in...",
      mfaRequired: "Two-factor verification required",
      mfaHeading: "Verification",
      mfaDescription: "Choose a verification method to complete sign in",
      mfaMethod: "Method",
      mfaMethodCode: "Verification Code",
      mfaMethodQr: "QR Scan",
      mfaDiscovering: "Checking available verification methods...",
      mfaNoMethods: "No two-factor verification method is available. Contact your administrator",
      mfaRequest: "Send Code",
      mfaRequesting: "Sending...",
      mfaResend: "Sent ({seconds}s)",
      mfaSent: "Code sent to",
      mfaSentFallback: "your device",
      mfaCodeLabel: "Verification Code",
      mfaCodePlaceholder: "Enter verification code",
      mfaVerify: "Verify & Sign In",
      mfaVerifying: "Verifying...",
      mfaBack: "Back to account",
      mfaQrOpen: "Generate QR Code",
      mfaQrOpening: "Loading QR code...",
      mfaQrWaiting: "Scan with another device to verify",
      mfaQrScanned: "Scanned. Confirm on your device",
      mfaQrConfirmed: "QR verification succeeded",
      mfaQrFailed: "QR verification failed",
      mfaQrExpired: "QR code expired. Generate a new one",
      mfaQrRetry: "Reload",
      errorMfaRequestFailed: "Failed to request verification code",
      errorMfaQrFailed: "QR verification failed, please retry",
      loginSuccess: "Signed in",
      errorMissingCredentials: "Please enter your student ID and password",
      errorLoginFailed: "Login failed. Check your student ID, password, and captcha",
      errorCaptchaRequired: "Please enter the captcha",
      errorMfaVerifyFailed: "MFA verification failed",
      errorProviderUnavailable: "No login provider is available for the selected school",
      errorRateLimitInterval: "Too many login attempts. Please try again in {seconds}s",
      errorRateLimitWindow:
        "Login limit reached (3 per 15 min). Please try again in {minutes}:{seconds}",
      retryAfter: "Retry in {seconds}s",
      skipRateLimit: "Login anyway",
    },
  },
})

export type AuthFlowDictionary = typeof authFlowDictionary
export type AuthFlowTranslator = (
  key: `login.${keyof AuthFlowDictionary["zh"]["login"] & string}`,
  params?: Readonly<Record<string, string | number>>
) => string

export interface AuthCredentialFieldsProps {
  readonly t: AuthFlowTranslator
  readonly idPrefix: string
  readonly username: string
  readonly password: string
  readonly captcha: string
  readonly needsCaptcha: boolean
  readonly captchaUrl: string | null
  readonly disabled?: boolean
  readonly onUsernameChange: (value: string) => void
  readonly onPasswordChange: (value: string) => void
  readonly onCaptchaChange: (value: string) => void
  readonly onUsernameBlur?: () => void
  readonly onCaptchaRefresh?: () => void
}

const focusLine = (
  <span
    aria-hidden="true"
    className="pointer-events-none absolute right-0 -bottom-px left-0 h-[1.5px] origin-left scale-x-0 bg-primary transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] group-focus-within:scale-x-100"
  />
)

export function AuthCredentialFields({
  t,
  idPrefix,
  username,
  password,
  captcha,
  needsCaptcha,
  captchaUrl,
  disabled,
  onUsernameChange,
  onPasswordChange,
  onCaptchaChange,
  onUsernameBlur,
  onCaptchaRefresh,
}: AuthCredentialFieldsProps) {
  const [showPassword, setShowPassword] = useState(false)
  const usernameId = `${idPrefix}-username`
  const passwordId = `${idPrefix}-password`
  const captchaId = `${idPrefix}-captcha`

  return (
    <>
      <div data-login-field="" style={{ animationDelay: "60ms" }} className="group relative">
        <label
          htmlFor={usernameId}
          className="mb-1.5 block text-xs font-medium text-muted-foreground transition-colors group-focus-within:text-foreground"
        >
          {t("login.usernameLabel")}
        </label>
        <div className="relative border-b border-border">
          <Input
            id={usernameId}
            value={username}
            disabled={disabled}
            onChange={(event) => onUsernameChange(event.target.value)}
            placeholder={t("login.usernamePlaceholder")}
            autoComplete="username"
            onBlur={onUsernameBlur}
            className="h-10 rounded-none border-0 bg-transparent px-0 text-base shadow-none focus-visible:ring-0"
          />
          {focusLine}
        </div>
      </div>

      <div data-login-field="" style={{ animationDelay: "120ms" }} className="group relative">
        <label
          htmlFor={passwordId}
          className="mb-1.5 block text-xs font-medium text-muted-foreground transition-colors group-focus-within:text-foreground"
        >
          {t("login.passwordLabel")}
        </label>
        <div className="relative flex items-center border-b border-border">
          <Input
            id={passwordId}
            type={showPassword ? "text" : "password"}
            value={password}
            disabled={disabled}
            onChange={(event) => onPasswordChange(event.target.value)}
            placeholder={t("login.passwordPlaceholder")}
            autoComplete="current-&#112;assword"
            className="h-10 flex-1 rounded-none border-0 bg-transparent px-0 pr-9 text-base shadow-none focus-visible:ring-0"
          />
          <button
            type="button"
            disabled={disabled}
            onClick={() => setShowPassword((previous) => !previous)}
            aria-label={showPassword ? t("login.hidePassword") : t("login.showPassword")}
            className="absolute right-0 flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground"
          >
            {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
          </button>
          {focusLine}
        </div>
      </div>

      {needsCaptcha && captchaUrl && (
        <div data-login-field="" style={{ animationDelay: "160ms" }} className="group relative">
          <label
            htmlFor={captchaId}
            className="mb-2 block text-xs font-medium text-muted-foreground transition-colors group-focus-within:text-foreground"
          >
            {t("login.captchaLabel")}
          </label>
          <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-border p-2.5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={captchaUrl}
              alt={t("login.captchaRefreshHint")}
              className="h-10 cursor-pointer rounded-md object-contain transition-opacity hover:opacity-80"
              onClick={onCaptchaRefresh}
            />
            <button
              type="button"
              disabled={disabled}
              onClick={onCaptchaRefresh}
              aria-label={t("login.captchaRefreshHint")}
              className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground"
            >
              <RefreshCw className="size-4" />
            </button>
          </div>
          <div className="relative border-b border-border">
            <Input
              id={captchaId}
              value={captcha}
              disabled={disabled}
              onChange={(event) => onCaptchaChange(event.target.value)}
              placeholder={t("login.captchaPlaceholder")}
              className="h-10 rounded-none border-0 bg-transparent px-0 text-base shadow-none focus-visible:ring-0"
            />
            {focusLine}
          </div>
        </div>
      )}
    </>
  )
}

export interface AuthSubmitButtonProps {
  readonly t: AuthFlowTranslator
  readonly loading: boolean
  readonly disabled?: boolean
  readonly countdown?: number
}

export function AuthSubmitButton({ t, loading, disabled, countdown = 0 }: AuthSubmitButtonProps) {
  return (
    <Button
      type="submit"
      disabled={disabled || loading || countdown > 0}
      className="group h-12 w-full rounded-xl bg-primary text-primary-foreground transition-all hover:bg-primary/90 active:scale-[0.985]"
    >
      {loading && <Spinner data-icon="inline-start" />}
      <span>
        {loading
          ? t("login.loggingIn")
          : countdown > 0
            ? t("login.retryAfter", { seconds: countdown })
            : t("login.submit")}
      </span>
      {!loading && countdown <= 0 && (
        <ArrowRight
          data-icon="inline-end"
          className="size-4 transition-transform duration-200 group-hover:translate-x-1"
        />
      )}
    </Button>
  )
}

export interface VerificationStepProps {
  readonly t: AuthFlowTranslator
  readonly username: string
  readonly onBack: () => void
  readonly children: ReactNode
  readonly heading?: string
  readonly description?: string
  readonly backLabel?: string
  readonly backDisabled?: boolean
}

export function VerificationStep({
  t,
  username,
  onBack,
  children,
  heading,
  description,
  backLabel,
  backDisabled,
}: VerificationStepProps) {
  return (
    <>
      <div className="mb-6 flex items-center justify-between gap-2 border-b border-border pb-3">
        <button
          type="button"
          onClick={onBack}
          disabled={backDisabled}
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
        >
          <ArrowLeft className="size-3.5" />
          <span>{backLabel ?? t("login.mfaBack")}</span>
        </button>
        <span className="truncate font-mono text-xs text-muted-foreground">{username}</span>
      </div>

      <div className="mb-6">
        <div className="mb-1.5 flex items-center gap-2">
          <ShieldCheck className="size-5 text-foreground" />
          <h1 className="text-2xl font-semibold tracking-tight">
            {heading ?? t("login.mfaHeading")}
          </h1>
        </div>
        <p className="text-sm text-muted-foreground">{description ?? t("login.mfaDescription")}</p>
      </div>
      {children}
    </>
  )
}

const MFA_COUNTDOWN_SECONDS = 120
const MFA_QR_MAX_FAILURES = 5
const MFA_QR_DEFAULT_BACKOFF_MS = 2000

export interface VerificationCodeFormProps {
  readonly t: AuthFlowTranslator
  readonly onRequest?: () => Promise<string | void>
  readonly onSubmit: (code: string) => Promise<void> | void
  readonly onSubmittingChange?: (submitting: boolean) => void
  readonly idPrefix?: string
  readonly submitDisabled?: boolean
  readonly requiresSend?: boolean
  readonly cooldownSeconds?: number
}

export function VerificationCodeForm({
  t,
  onRequest,
  onSubmit,
  onSubmittingChange,
  idPrefix = "orahako-login",
  submitDisabled = false,
  requiresSend = true,
  cooldownSeconds = MFA_COUNTDOWN_SECONDS,
}: VerificationCodeFormProps) {
  const [code, setCode] = useState("")
  const [sentHint, setSentHint] = useState("")
  const [requesting, setRequesting] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [countdown, setCountdown] = useState(0)
  const requestingRef = useRef(false)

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

  async function handleRequest() {
    if (!onRequest || countdown > 0 || requestingRef.current) return
    requestingRef.current = true
    setRequesting(true)
    try {
      const hint = await onRequest()
      setSentHint(hint || "")
      setCountdown(cooldownSeconds)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      toast.error(message || t("login.errorMfaRequestFailed"))
    } finally {
      setRequesting(false)
      requestingRef.current = false
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (!code || submitDisabled || submitting) return
    blurActiveElement()
    setSubmitting(true)
    onSubmittingChange?.(true)
    try {
      await onSubmit(code)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      toast.error(message || t("login.errorMfaVerifyFailed"))
    } finally {
      setSubmitting(false)
      onSubmittingChange?.(false)
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-5">
      {requiresSend && onRequest && (
        <div>
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleRequest()}
            disabled={requesting || countdown > 0}
            className="h-10 w-full rounded-xl"
          >
            {requesting && <Spinner data-icon="inline-start" />}
            {countdown > 0
              ? t("login.mfaResend", { seconds: countdown })
              : requesting
                ? t("login.mfaRequesting")
                : t("login.mfaRequest")}
          </Button>
          {sentHint && (
            <p className="mt-2 text-xs text-muted-foreground">
              {t("login.mfaSent")} {sentHint}
            </p>
          )}
        </div>
      )}

      <div className="group relative">
        <label
          htmlFor={`${idPrefix}-mfa-code`}
          className="mb-1.5 block text-xs font-medium text-muted-foreground transition-colors group-focus-within:text-foreground"
        >
          {t("login.mfaCodeLabel")}
        </label>
        <div className="relative border-b border-border">
          <Input
            id={`${idPrefix}-mfa-code`}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder={t("login.mfaCodePlaceholder")}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            className="h-11 rounded-none border-0 bg-transparent px-0 font-mono text-lg tracking-[0.25em] shadow-none focus-visible:ring-0"
          />
          {focusLine}
        </div>
      </div>

      <Button
        type="submit"
        disabled={!code || submitDisabled || submitting}
        className="group h-12 w-full rounded-xl bg-primary text-primary-foreground transition-all hover:bg-primary/90 active:scale-[0.985]"
      >
        {submitting && <Spinner data-icon="inline-start" />}
        <span>{submitting ? t("login.mfaVerifying") : t("login.mfaVerify")}</span>
        {!submitting && (
          <ArrowRight
            data-icon="inline-end"
            className="size-4 transition-transform duration-200 group-hover:translate-x-1"
          />
        )}
      </Button>
    </form>
  )
}

type QrPollUiStatus = "idle" | "initiating" | "waiting" | "scanned" | "confirmed" | "error"

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  const { promise, resolve } = Promise.withResolvers<void>()
  const onAbort = () => {
    clearTimeout(timer)
    resolve()
  }
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", onAbort)
    resolve()
  }, ms)
  signal.addEventListener("abort", onAbort, { once: true })
  return promise
}

function buildCapabilityFallbackMethods(
  auth: Pick<AuthSlice, "requestMfaCode" | "qrMfa">,
  isTablet: boolean,
  t: AuthFlowTranslator
): MfaMethodDescriptor[] {
  const methods: MfaMethodDescriptor[] = []
  if (auth.qrMfa !== undefined && isTablet) {
    methods.push({
      id: "qr",
      kind: "qr",
      label: t("login.mfaMethodQr"),
      defaultSelected: true,
    })
  }
  if (auth.requestMfaCode !== undefined) {
    methods.push({
      id: "code",
      kind: "code",
      label: t("login.mfaMethodCode"),
      requiresSend: true,
      defaultSelected: !isTablet || auth.qrMfa === undefined,
    })
  }
  if (methods.length === 0 && auth.qrMfa !== undefined) {
    methods.push({
      id: "qr",
      kind: "qr",
      label: t("login.mfaMethodQr"),
      defaultSelected: true,
    })
  }
  return methods
}

function filterMethodsForFormFactor(
  methods: readonly MfaMethodDescriptor[],
  isTablet: boolean
): readonly MfaMethodDescriptor[] {
  if (isTablet || methods.length === 0) return methods
  const codeMethods = methods.filter((item) => item.kind !== "qr")
  return codeMethods.length > 0 ? codeMethods : methods
}

export interface MfaFlowProps {
  readonly auth: Pick<
    AuthSlice,
    "requestMfaCode" | "submitMfaCode" | "qrMfa" | "discoverMfaMethods"
  >
  readonly username: string
  readonly isTablet: boolean
  readonly t: AuthFlowTranslator
  readonly methods?: readonly MfaMethodDescriptor[]
  readonly onBack: () => void
  readonly onComplete: (credential: string) => Promise<void> | void
  readonly onSubmittingChange?: (submitting: boolean) => void
}

export function MfaFlow({
  auth,
  username,
  isTablet,
  t,
  methods: providedMethods,
  onBack,
  onComplete,
  onSubmittingChange,
}: MfaFlowProps) {
  const hasProvidedMethods = Boolean(providedMethods && providedMethods.length > 0)
  const [discoveredMethods, setDiscoveredMethods] = useState<readonly MfaMethodDescriptor[] | null>(
    null
  )
  const [discovering, setDiscovering] = useState(
    () => !hasProvidedMethods && typeof auth.discoverMfaMethods === "function"
  )
  const [selectedMethodId, setSelectedMethodId] = useState<MfaMethod>("")
  const [mfaMethodCode, setMfaMethodCode] = useState("")
  const [mfaHint, setMfaHint] = useState("")
  const [mfaSubmitting, setMfaSubmitting] = useState(false)
  const [qrStatus, setQrStatus] = useState<QrPollUiStatus>("idle")
  const [qrError, setQrError] = useState("")
  const [qrImageUrl, setQrImageUrl] = useState("")
  const pollGenRef = useRef(0)
  const pollAbortRef = useRef<AbortController | null>(null)

  const capabilityFallback = useMemo(
    () => buildCapabilityFallbackMethods(auth, isTablet, t),
    [auth, isTablet, t]
  )

  const resolvedMethods = useMemo<readonly MfaMethodDescriptor[]>(() => {
    if (hasProvidedMethods && providedMethods) {
      return filterMethodsForFormFactor(providedMethods, isTablet)
    }
    if (discovering) return []
    if (discoveredMethods && discoveredMethods.length > 0) {
      return filterMethodsForFormFactor(discoveredMethods, isTablet)
    }
    return capabilityFallback
  }, [
    capabilityFallback,
    discoveredMethods,
    discovering,
    hasProvidedMethods,
    isTablet,
    providedMethods,
  ])

  const activeMethod: MfaMethodDescriptor | undefined = useMemo(() => {
    if (resolvedMethods.length === 0) return undefined
    return (
      resolvedMethods.find((item) => item.id === selectedMethodId) ??
      resolvedMethods.find((item) => item.defaultSelected) ??
      resolvedMethods[0]
    )
  }, [resolvedMethods, selectedMethodId])

  const isQrMethod = activeMethod?.kind === "qr"

  function stopQrPolling(): void {
    pollGenRef.current += 1
    pollAbortRef.current?.abort()
    pollAbortRef.current = null
  }

  useEffect(() => {
    return () => stopQrPolling()
  }, [])

  useEffect(() => {
    if (!isQrMethod) stopQrPolling()
  }, [isQrMethod])

  useEffect(() => {
    if (hasProvidedMethods) {
      setDiscovering(false)
      return
    }
    const discover = auth.discoverMfaMethods
    if (!discover) {
      setDiscovering(false)
      return
    }
    const controller = new AbortController()
    setDiscovering(true)
    discover(controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) {
          setDiscoveredMethods(items)
          setDiscovering(false)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setDiscoveredMethods([])
          setDiscovering(false)
        }
      })
    return () => {
      controller.abort()
    }
  }, [auth.discoverMfaMethods, hasProvidedMethods])

  function handleBack() {
    stopQrPolling()
    onBack()
  }

  function handleMfaMethodChange(nextMethodId: MfaMethod) {
    if (nextMethodId === activeMethod?.id) return
    stopQrPolling()
    setSelectedMethodId(nextMethodId)
    setMfaMethodCode("")
    setMfaHint("")
    setQrStatus("idle")
    setQrError("")
    setQrImageUrl("")
  }

  async function handleRequestMfaCode(): Promise<string> {
    if (!activeMethod || !auth.requestMfaCode) throw new Error(t("login.errorMfaRequestFailed"))
    const challenge = await auth.requestMfaCode({ username, method: activeMethod.id })
    setMfaHint(challenge.mobileHint)
    setMfaMethodCode(challenge.methodCode)
    return challenge.mobileHint || activeMethod.sentTargetFallback || t("login.mfaSentFallback")
  }

  async function handleMfaSubmit(code: string) {
    if (!activeMethod || activeMethod.kind !== "code" || !auth.submitMfaCode) {
      throw new Error(t("login.errorMfaVerifyFailed"))
    }
    const requiresSend = activeMethod.requiresSend !== false
    const methodCode = requiresSend ? mfaMethodCode : mfaMethodCode || activeMethod.id
    if (!methodCode) {
      throw new Error(t("login.errorMfaVerifyFailed"))
    }
    const credential = await auth.submitMfaCode({
      challenge: {
        method: activeMethod.id,
        methodCode,
        mobileHint: mfaHint,
        username,
      },
      code,
    })
    await onComplete(credential)
  }

  function handleSubmittingChange(submitting: boolean) {
    setMfaSubmitting(submitting)
    onSubmittingChange?.(submitting)
  }

  async function handleQrOpen() {
    if (!username || !activeMethod || activeMethod.kind !== "qr") return
    const qrMfa = auth.qrMfa
    if (!qrMfa) {
      setQrStatus("error")
      setQrError(t("login.errorMfaQrFailed"))
      return
    }

    setQrStatus("initiating")
    setQrError("")

    const gen = ++pollGenRef.current
    const abort = new AbortController()
    pollAbortRef.current = abort

    try {
      const ctx = await qrMfa.initiateQrMfa(activeMethod.id)
      if (gen !== pollGenRef.current) return

      setQrImageUrl(ctx.qrImageUrl)
      setQrStatus("waiting")

      let lastErrcode: number | undefined
      let consecutiveFailures = 0

      while (gen === pollGenRef.current) {
        let result: QrMfaPollResult
        try {
          result = await qrMfa.pollQrMfa(ctx.uuid, lastErrcode, abort.signal)
        } catch {
          if (gen !== pollGenRef.current || abort.signal.aborted) return
          consecutiveFailures += 1
          if (consecutiveFailures >= MFA_QR_MAX_FAILURES) {
            setQrStatus("error")
            setQrError(t("login.errorMfaQrFailed"))
            return
          }
          await delayWithAbort(MFA_QR_DEFAULT_BACKOFF_MS, abort.signal)
          continue
        }

        if (gen !== pollGenRef.current) return
        consecutiveFailures = 0

        if (result.status === "confirmed" && result.code) {
          setQrStatus("confirmed")
          stopQrPolling()

          try {
            const credential = await qrMfa.completeQrMfa(result.code, ctx.state, activeMethod.id)
            await onComplete(credential)
          } catch (error) {
            const message = error instanceof Error ? error.message : ""
            setQrStatus("error")
            setQrError(message || t("login.errorMfaQrFailed"))
          }
          return
        }

        if (result.status === "expired") {
          setQrStatus("error")
          setQrError(t("login.mfaQrExpired"))
          stopQrPolling()
          return
        }

        if (result.status === "scanned") {
          setQrStatus("scanned")
          lastErrcode = result.errcode ?? 404
        } else {
          setQrStatus("waiting")
          if (result.errcode === 403) lastErrcode = 403
        }
      }
    } catch (error) {
      if (gen !== pollGenRef.current) return
      const message = error instanceof Error ? error.message : ""
      setQrStatus("error")
      setQrError(message || t("login.errorMfaQrFailed"))
    }
  }

  function handleQrRetry() {
    stopQrPolling()
    setQrStatus("idle")
    setQrError("")
    setQrImageUrl("")
  }

  return (
    <VerificationStep
      t={t}
      username={username}
      onBack={handleBack}
      backDisabled={mfaSubmitting}
      description={
        activeMethod?.description ??
        (resolvedMethods.length === 1 ? activeMethod?.label : undefined)
      }
    >
      {discovering ? (
        <div
          data-mfa-discovering=""
          className="flex items-center justify-center gap-2.5 rounded-2xl border border-border px-4 py-8 text-xs text-muted-foreground"
        >
          <Spinner className="size-4" />
          <span>{t("login.mfaDiscovering")}</span>
        </div>
      ) : !activeMethod ? (
        <p className="rounded-xl border border-destructive/40 px-3 py-2.5 text-xs text-destructive">
          {t("login.mfaNoMethods")}
        </p>
      ) : (
        <>
          {resolvedMethods.length > 1 && (
            <div className="mb-6">
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                {t("login.mfaMethod")}
              </p>
              <div
                role="radiogroup"
                aria-label={t("login.mfaMethod")}
                className="grid gap-1 rounded-xl border border-border p-1"
                style={{
                  gridTemplateColumns: `repeat(${resolvedMethods.length}, minmax(0, 1fr))`,
                }}
              >
                {resolvedMethods.map((methodItem) => {
                  const active = activeMethod.id === methodItem.id
                  return (
                    <button
                      key={methodItem.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => handleMfaMethodChange(methodItem.id)}
                      className={cn(
                        "h-9 truncate rounded-lg px-2 text-xs font-medium transition-colors",
                        active
                          ? "bg-primary text-primary-foreground"
                          : "bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      )}
                    >
                      {methodItem.label}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {activeMethod.kind === "qr" ? (
            <div className="space-y-4">
              {qrStatus === "idle" && (
                <Button
                  type="button"
                  onClick={() => void handleQrOpen()}
                  className="h-11 w-full rounded-xl bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  {t("login.mfaQrOpen")}
                </Button>
              )}

              {qrStatus === "initiating" && (
                <Button type="button" disabled className="h-11 w-full rounded-xl">
                  <Spinner data-icon="inline-start" />
                  {t("login.mfaQrOpening")}
                </Button>
              )}

              {(qrStatus === "waiting" || qrStatus === "scanned") && (
                <div className="flex flex-col items-center gap-4 rounded-2xl border border-border p-5">
                  {qrImageUrl && (
                    <div className="rounded-xl border border-border bg-white p-2.5">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={qrImageUrl}
                        alt={activeMethod.label}
                        className="size-40 rounded-md"
                      />
                    </div>
                  )}
                  <p className="text-center text-xs text-muted-foreground">
                    {qrStatus === "scanned" ? t("login.mfaQrScanned") : t("login.mfaQrWaiting")}
                  </p>
                </div>
              )}

              {qrStatus === "confirmed" && (
                <p className="rounded-xl border border-border px-3 py-2.5 text-center text-xs text-foreground">
                  {t("login.mfaQrConfirmed")}
                </p>
              )}

              {qrStatus === "error" && (
                <div className="space-y-3">
                  <p className="rounded-xl border border-destructive/40 px-3 py-2 text-xs text-destructive">
                    {qrError || t("login.mfaQrFailed")}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleQrRetry}
                    className="h-10 w-full rounded-xl"
                  >
                    {t("login.mfaQrRetry")}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <VerificationCodeForm
              key={activeMethod.id}
              t={t}
              onRequest={activeMethod.requiresSend !== false ? handleRequestMfaCode : undefined}
              onSubmit={handleMfaSubmit}
              onSubmittingChange={handleSubmittingChange}
              requiresSend={activeMethod.requiresSend !== false}
              cooldownSeconds={activeMethod.cooldownSeconds}
              submitDisabled={activeMethod.requiresSend !== false && !mfaMethodCode}
            />
          )}
        </>
      )}
    </VerificationStep>
  )
}
