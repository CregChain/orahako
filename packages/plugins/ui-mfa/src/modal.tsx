import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import type {
  DerivedComponentProps,
  ObservableSource,
  SlotComponentOwner,
  Translator,
} from "@orahako/sdk"
import type {
  MfaChallenge,
  MfaMethod,
  MfaMethodDescriptor,
  MfaRequestInput,
  ProviderRuntimeSnapshot,
  QrMfaContext,
  QrMfaPollResult,
} from "@orahako/academic-sdk"
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  Input,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
} from "@orahako/ui-primitives"
import { toast } from "sonner"
import type { MfaDictionary } from "./dictionary"
import type { MfaModalStore } from "./store"

declare module "@orahako/sdk" {
  interface SlotMap {
    "shell.overlay": { kind: "list"; owner: Record<string, never> }
  }
}

export const MFA_COUNTDOWN_SECONDS = 120
export const MFA_QR_MAX_FAILURES = 5
export const MFA_QR_DEFAULT_BACKOFF_MS = 2000

export type QrPollUiStatus = "idle" | "initiating" | "waiting" | "scanned" | "confirmed" | "error"

export interface MfaModalQrAdapter {
  isAvailable(): boolean
  initiateQrMfa(method?: MfaMethod): Promise<QrMfaContext>
  pollQrMfa(uuid: string, lastErrcode?: number, signal?: AbortSignal): Promise<QrMfaPollResult>
  completeQrMfa(code: string, state: string, username: string, method?: MfaMethod): Promise<string>
}

export interface MfaModalInject {
  readonly isTablet: () => boolean
  readonly canRequestMfaCode: () => boolean
  readonly requestMfaCode: (input: MfaRequestInput) => Promise<MfaChallenge>
  readonly canDiscoverMfaMethods?: () => boolean
  readonly discoverMfaMethods?: (signal?: AbortSignal) => Promise<readonly MfaMethodDescriptor[]>
  readonly qrMfa: MfaModalQrAdapter
  readonly qrRetryDelayMs?: number
  readonly hooks: {
    readonly providerState: ObservableSource<ProviderRuntimeSnapshot>
  }
}

export type MFAModalProps = DerivedComponentProps<
  SlotComponentOwner<"shell.overlay">,
  MfaDictionary,
  undefined,
  MfaModalStore,
  MfaModalInject
>

function filterMethodsForFormFactor(
  methods: readonly MfaMethodDescriptor[],
  showQrPreferred: boolean
): readonly MfaMethodDescriptor[] {
  if (showQrPreferred || methods.length === 0) return methods
  const codeMethods = methods.filter((item) => item.kind !== "qr")
  return codeMethods.length > 0 ? codeMethods : methods
}

function buildCapabilityFallbackMethods(
  hasCode: boolean,
  hasQr: boolean,
  isTabletDevice: boolean,
  t: Translator<MfaDictionary>
): MfaMethodDescriptor[] {
  const methods: MfaMethodDescriptor[] = []
  if (hasQr && isTabletDevice) {
    methods.push({
      id: "qr",
      kind: "qr",
      label: t("login.mfaMethodQr"),
      defaultSelected: true,
    })
  }
  if (hasCode) {
    methods.push({
      id: "code",
      kind: "code",
      label: t("login.mfaMethodCode"),
      requiresSend: true,
      defaultSelected: !isTabletDevice || !hasQr,
    })
  }
  if (methods.length === 0 && hasQr) {
    methods.push({
      id: "qr",
      kind: "qr",
      label: t("login.mfaMethodQr"),
      defaultSelected: true,
    })
  }
  return methods
}

function resolveInitialMethodId(
  methods: readonly MfaMethodDescriptor[],
  requestedMethod: MfaMethod | undefined,
  challengeMethod: MfaMethod | undefined
): MfaMethod {
  for (const candidate of [challengeMethod, requestedMethod]) {
    if (candidate && methods.some((item) => item.id === candidate)) return candidate
  }
  return (methods.find((item) => item.defaultSelected) ?? methods[0])?.id ?? ""
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

export function MFAModal(props: MFAModalProps): ReactNode {
  const {
    t,
    useStore,
    actions,
    isTablet,
    canRequestMfaCode,
    requestMfaCode,
    canDiscoverMfaMethods,
    discoverMfaMethods,
    qrMfa,
    qrRetryDelayMs = MFA_QR_DEFAULT_BACKOFF_MS,
    useProviderState,
  } = props

  const open = useStore((state) => state.open)
  const requestId = useStore((state) => state.requestId)
  const username = useStore((state) => state.username)
  const requestedMethod = useStore((state) => state.method)
  const requestedMethods = useStore((state) => state.methods)
  const preChallenge = useStore((state) => state.challenge)

  const providerQrAvailable = useProviderState(
    (snapshot) => snapshot.provider?.slices.auth?.qrMfa !== undefined
  )
  const providerCanRequestCode = useProviderState(
    (snapshot) => typeof snapshot.provider?.slices.auth?.requestMfaCode === "function"
  )
  const providerCanDiscover = useProviderState(
    (snapshot) => typeof snapshot.provider?.slices.auth?.discoverMfaMethods === "function"
  )

  const isTabletDevice = isTablet()
  const hasCodeCapability = providerCanRequestCode || canRequestMfaCode()
  const hasQrCapability = providerQrAvailable || qrMfa.isAvailable()
  const hasDiscoverCapability = Boolean(
    discoverMfaMethods && (providerCanDiscover || canDiscoverMfaMethods?.())
  )
  const hasRequestedMethods = Boolean(requestedMethods && requestedMethods.length > 0)

  const [discoveredMethods, setDiscoveredMethods] = useState<readonly MfaMethodDescriptor[] | null>(
    null
  )
  const [discovering, setDiscovering] = useState(false)
  const [selectedMethodId, setSelectedMethodId] = useState<MfaMethod>("")
  const [code, setCode] = useState("")
  const [loading, setLoading] = useState(false)
  const [localHint, setLocalHint] = useState(() => preChallenge?.mobileHint ?? "")
  const [localMethodCode, setLocalMethodCode] = useState(() => preChallenge?.methodCode ?? "")
  const [countdown, setCountdown] = useState(() =>
    preChallenge?.methodCode ? MFA_COUNTDOWN_SECONDS : 0
  )
  const requestingRef = useRef(false)

  const [qrStatus, setQrStatus] = useState<QrPollUiStatus>("idle")
  const [qrError, setQrError] = useState("")
  const [qrImageUrl, setQrImageUrl] = useState("")
  const qrCtxRef = useRef<{ uuid: string; state: string } | null>(null)
  const pollGenRef = useRef(0)
  const pollAbortRef = useRef<AbortController | null>(null)

  const capabilityFallback = useMemo(
    () => buildCapabilityFallbackMethods(hasCodeCapability, hasQrCapability, isTabletDevice, t),
    [hasCodeCapability, hasQrCapability, isTabletDevice, t]
  )

  const availableMethods = useMemo<readonly MfaMethodDescriptor[]>(() => {
    if (hasRequestedMethods && requestedMethods) {
      return filterMethodsForFormFactor(requestedMethods, isTabletDevice)
    }
    if (discovering) return []
    if (discoveredMethods && discoveredMethods.length > 0) {
      return filterMethodsForFormFactor(discoveredMethods, isTabletDevice)
    }
    return capabilityFallback
  }, [
    capabilityFallback,
    discoveredMethods,
    discovering,
    hasRequestedMethods,
    isTabletDevice,
    requestedMethods,
  ])

  const activeMethod = useMemo<MfaMethodDescriptor | undefined>(() => {
    if (availableMethods.length === 0) return undefined
    const matched = availableMethods.find((item) => item.id === selectedMethodId)
    if (matched) return matched
    const initialId = resolveInitialMethodId(
      availableMethods,
      requestedMethod,
      preChallenge?.method
    )
    return availableMethods.find((item) => item.id === initialId) ?? availableMethods[0]
  }, [availableMethods, preChallenge?.method, requestedMethod, selectedMethodId])

  const isQr = activeMethod?.kind === "qr"

  function stopQrPolling(): void {
    pollGenRef.current += 1
    pollAbortRef.current?.abort()
    pollAbortRef.current = null
  }

  useEffect(() => {
    return () => {
      stopQrPolling()
    }
  }, [])

  useEffect(() => {
    if (countdown <= 0) return
    const timer = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer)
          return 0
        }
        return prev - 1
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [countdown])

  useEffect(() => {
    if (!open) {
      stopQrPolling()
      setDiscovering(false)
      setDiscoveredMethods(null)
      return
    }
    const preMethodCode = preChallenge?.methodCode ?? ""
    const preHint = preChallenge?.mobileHint ?? ""
    setCode("")
    setSelectedMethodId("")
    setLocalMethodCode(preMethodCode)
    setLocalHint(preHint)
    setCountdown(preMethodCode ? MFA_COUNTDOWN_SECONDS : 0)
    setQrStatus("idle")
    setQrError("")
    setQrImageUrl("")
    qrCtxRef.current = null
    stopQrPolling()

    if (hasRequestedMethods || !hasDiscoverCapability || !discoverMfaMethods) {
      setDiscovering(false)
      setDiscoveredMethods(null)
      return
    }

    const controller = new AbortController()
    setDiscovering(true)
    discoverMfaMethods(controller.signal)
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
  }, [
    open,
    requestId,
    preChallenge,
    hasRequestedMethods,
    hasDiscoverCapability,
    discoverMfaMethods,
  ])

  useEffect(() => {
    if (!open || !isQr) {
      stopQrPolling()
    }
  }, [open, isQr])

  async function handleRequestCode(): Promise<void> {
    if (!activeMethod || !username || countdown > 0 || requestingRef.current) return
    if (!hasCodeCapability) {
      toast.error(t("login.errorMfaRequestFailed"))
      return
    }
    requestingRef.current = true
    setLoading(true)
    try {
      const challenge = await requestMfaCode({
        username,
        method: activeMethod.id,
      })
      setLocalHint(challenge.mobileHint)
      setLocalMethodCode(challenge.methodCode)
      setCountdown(activeMethod.cooldownSeconds ?? MFA_COUNTDOWN_SECONDS)
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      toast.error(message || t("login.errorMfaRequestFailed"))
    } finally {
      setLoading(false)
      requestingRef.current = false
    }
  }

  function handleSubmit(event: FormEvent): void {
    event.preventDefault()
    if (!activeMethod || activeMethod.kind !== "code" || !code) return
    const requiresSend = activeMethod.requiresSend !== false
    const methodCode = requiresSend ? localMethodCode : localMethodCode || activeMethod.id
    if (!methodCode) return
    actions.submitCode({
      method: activeMethod.id,
      methodCode,
      code,
    })
    setCode("")
  }

  function handleCancel(): void {
    stopQrPolling()
    actions.cancel("cancelled")
    setCode("")
  }

  async function handleQrOpen(): Promise<void> {
    if (!username || !activeMethod || activeMethod.kind !== "qr") return
    if (!hasQrCapability) {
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
      qrCtxRef.current = { uuid: ctx.uuid, state: ctx.state }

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
          await delayWithAbort(qrRetryDelayMs, abort.signal)
          continue
        }

        if (gen !== pollGenRef.current) return
        consecutiveFailures = 0

        if (result.status === "confirmed" && result.code) {
          setQrStatus("confirmed")
          stopQrPolling()

          try {
            await qrMfa.completeQrMfa(result.code, ctx.state, username, activeMethod.id)
            actions.completeQr(activeMethod.id)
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
          if (result.errcode === 403) {
            lastErrcode = 403
          }
        }
      }
    } catch (error) {
      if (gen !== pollGenRef.current) return
      const message = error instanceof Error ? error.message : ""
      setQrStatus("error")
      setQrError(message || t("login.errorMfaQrFailed"))
    }
  }

  function handleQrRetry(): void {
    stopQrPolling()
    setQrStatus("idle")
    setQrError("")
    setQrImageUrl("")
    qrCtxRef.current = null
  }

  function handleMethodChange(nextValue: string): void {
    if (!nextValue || nextValue === activeMethod?.id) return
    stopQrPolling()
    setSelectedMethodId(nextValue)
    setLocalMethodCode("")
    setLocalHint("")
    setCountdown(0)
    setQrStatus("idle")
    setQrError("")
    setQrImageUrl("")
    qrCtxRef.current = null
  }

  const requiresSend = activeMethod?.requiresSend !== false
  const canSubmitCode = Boolean(
    code && activeMethod?.kind === "code" && (!requiresSend || localMethodCode)
  )

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && handleCancel()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("login.mfaTitle")}</DialogTitle>
          <DialogDescription>
            {activeMethod?.description ||
              (availableMethods.length === 1 && activeMethod
                ? activeMethod.label
                : t("autoLogin.mfaDescription"))}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit}>
          <FieldGroup>
            {discovering ? (
              <div
                data-mfa-discovering=""
                className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground"
              >
                <Spinner className="size-4" />
                <span>{t("login.mfaDiscovering")}</span>
              </div>
            ) : !activeMethod ? (
              <FieldDescription className="text-destructive">
                {t("login.mfaNoMethods")}
              </FieldDescription>
            ) : (
              <>
                {availableMethods.length > 1 && (
                  <FieldSet>
                    <FieldLegend variant="label">{t("login.mfaMethod")}</FieldLegend>
                    <ToggleGroup
                      type="single"
                      value={activeMethod.id}
                      onValueChange={handleMethodChange}
                      className="justify-start"
                    >
                      {availableMethods.map((methodItem) => (
                        <ToggleGroupItem key={methodItem.id} value={methodItem.id}>
                          {methodItem.label}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  </FieldSet>
                )}

                {isQr ? (
                  <FieldGroup>
                    {qrStatus === "idle" && (
                      <Button type="button" onClick={() => void handleQrOpen()}>
                        {t("login.mfaQrOpen")}
                      </Button>
                    )}
                    {qrStatus === "initiating" && (
                      <Button type="button" disabled>
                        <Spinner data-icon="inline-start" />
                        {t("login.mfaQrOpening")}
                      </Button>
                    )}
                    {(qrStatus === "waiting" || qrStatus === "scanned") && (
                      <FieldGroup>
                        {qrImageUrl && (
                          <div className="flex justify-center">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={qrImageUrl} alt={activeMethod.label} className="size-40" />
                          </div>
                        )}
                        <FieldDescription>
                          {qrStatus === "scanned"
                            ? t("login.mfaQrScanned")
                            : t("login.mfaQrWaiting")}
                        </FieldDescription>
                      </FieldGroup>
                    )}
                    {qrStatus === "confirmed" && (
                      <FieldDescription>{t("login.mfaQrConfirmed")}</FieldDescription>
                    )}
                    {qrStatus === "error" && (
                      <FieldGroup>
                        <FieldDescription className="text-destructive">
                          {qrError || t("login.mfaQrFailed")}
                        </FieldDescription>
                        <Button type="button" variant="outline" onClick={handleQrRetry}>
                          {t("login.mfaQrRetry")}
                        </Button>
                      </FieldGroup>
                    )}
                  </FieldGroup>
                ) : (
                  <>
                    {requiresSend && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => void handleRequestCode()}
                          disabled={loading || countdown > 0}
                        >
                          {loading && <Spinner data-icon="inline-start" />}
                          {countdown > 0
                            ? t("login.mfaResend", { seconds: countdown })
                            : loading
                              ? t("login.mfaRequesting")
                              : t("login.mfaRequest")}
                        </Button>
                        {localMethodCode && (
                          <FieldDescription>
                            {t("login.mfaSent")}{" "}
                            {localHint ||
                              activeMethod.sentTargetFallback ||
                              t("login.mfaSentFallback")}
                          </FieldDescription>
                        )}
                      </>
                    )}
                    <Field>
                      <FieldLabel htmlFor="mfa-modal-code">{t("login.mfaCodeLabel")}</FieldLabel>
                      <Input
                        id="mfa-modal-code"
                        value={code}
                        onChange={(event) => setCode(event.target.value)}
                        placeholder={t("login.mfaCodePlaceholder")}
                        autoFocus
                      />
                    </Field>
                    <Button type="submit" disabled={!canSubmitCode}>
                      {t("login.mfaVerify")}
                    </Button>
                  </>
                )}
              </>
            )}

            <Button type="button" variant="ghost" onClick={handleCancel}>
              {t("login.back")}
            </Button>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  )
}
