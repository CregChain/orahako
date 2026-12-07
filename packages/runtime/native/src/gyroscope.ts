import {
  createGyroscopeShakeDetector,
  createObservableSource,
  definePlugin,
  getGyroscopeCapabilities,
  hasGyroscopeCapability,
  PLUGIN_API_VERSION,
  subscribeNativeGyroscope,
  type GyroscopeCapabilities,
  type GyroscopeReading,
  type GyroscopeShakeEvent,
  type GyroscopeShakeOptions,
  type GyroscopeSourceKind,
  type GyroscopeSubscription,
  type GyroscopeWatchOptions,
  type NativeGyroscopeSubscribeDependencies,
  type PluginGyroscopeService,
  type PluginNativeService,
} from "@orahako/sdk"

export const GYROSCOPE_RUNTIME_PLUGIN_ID = "orahako.runtime.gyroscope"

const DEFAULT_INTERVAL_MS = 20
const MIN_INTERVAL_MS = 16
const MAX_INTERVAL_MS = 1000
const DEG_TO_RAD = Math.PI / 180

interface PermissionAwareDeviceMotionEvent {
  requestPermission?: () => Promise<"granted" | "denied">
}

interface GenericGyroscopeSensorInstance {
  readonly x?: number | null
  readonly y?: number | null
  readonly z?: number | null
  readonly timestamp?: number | null
  addEventListener(type: "reading" | "error", listener: (event: Event) => void): void
  removeEventListener(type: "reading" | "error", listener: (event: Event) => void): void
  start(): void
  stop(): void
}

type GenericGyroscopeSensorConstructor = new (options?: {
  frequency?: number
}) => GenericGyroscopeSensorInstance

interface GyroscopeGlobalScope {
  readonly DeviceMotionEvent?: PermissionAwareDeviceMotionEvent
  readonly Gyroscope?: GenericGyroscopeSensorConstructor
}

function getGyroscopeGlobals(): GyroscopeGlobalScope {
  const scope: object = globalThis
  return {
    DeviceMotionEvent:
      "DeviceMotionEvent" in scope
        ? (scope as { DeviceMotionEvent?: PermissionAwareDeviceMotionEvent }).DeviceMotionEvent
        : undefined,
    Gyroscope:
      "Gyroscope" in scope
        ? (scope as { Gyroscope?: GenericGyroscopeSensorConstructor }).Gyroscope
        : undefined,
  }
}

function normalizeIntervalMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_INTERVAL_MS
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.round(value)))
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

function detectSourceKind(native: PluginNativeService): GyroscopeSourceKind {
  if (hasGyroscopeCapability(native)) return "native"
  const globals = getGyroscopeGlobals()
  if (typeof window !== "undefined" && globals.DeviceMotionEvent !== undefined) {
    return "web-motion"
  }
  if (typeof globals.Gyroscope === "function") {
    return "web-sensor"
  }
  return "none"
}

function requiresWebMotionPermission(): boolean {
  return typeof getGyroscopeGlobals().DeviceMotionEvent?.requestPermission === "function"
}

function subscribeWebDeviceMotion(
  listener: (reading: GyroscopeReading) => void,
  intervalMs: number
): GyroscopeSubscription {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return { ready: Promise.resolve(false), stop() {} }
  }

  let stopped = false
  let lastEmittedAt = Number.NEGATIVE_INFINITY

  const onMotion = (event: Event) => {
    if (stopped) return
    if (!("rotationRate" in event)) return
    const rotation = (
      event as Event & {
        rotationRate?: { alpha?: number | null; beta?: number | null; gamma?: number | null } | null
      }
    ).rotationRate
    if (!rotation) return
    const { alpha, beta, gamma } = rotation
    if (alpha == null && beta == null && gamma == null) return

    const now = Date.now()
    if (now - lastEmittedAt < intervalMs * 0.85) return
    lastEmittedAt = now

    // Map browser deg/s (beta=X, gamma=Y, alpha=Z) to rad/s matching Android TYPE_GYROSCOPE.
    const x = (beta ?? 0) * DEG_TO_RAD
    const y = (gamma ?? 0) * DEG_TO_RAD
    const z = (alpha ?? 0) * DEG_TO_RAD
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return
    listener({
      x,
      y,
      z,
      magnitude: Math.hypot(x, y, z),
      timestamp: now,
    })
  }

  window.addEventListener("devicemotion", onMotion)

  return {
    ready: Promise.resolve(true),
    stop() {
      if (stopped) return
      stopped = true
      window.removeEventListener("devicemotion", onMotion)
    },
  }
}

function subscribeWebGenericSensor(
  listener: (reading: GyroscopeReading) => void,
  intervalMs: number,
  onError?: (error: Error) => void
): GyroscopeSubscription {
  const GyroCtor = getGyroscopeGlobals().Gyroscope
  if (typeof GyroCtor !== "function") {
    return { ready: Promise.resolve(false), stop() {} }
  }

  let stopped = false
  let sensor: GenericGyroscopeSensorInstance
  try {
    const frequency = Math.min(60, Math.max(1, Math.round(1000 / intervalMs)))
    sensor = new GyroCtor({ frequency })
  } catch (error) {
    onError?.(error instanceof Error ? error : new Error(String(error)))
    return { ready: Promise.resolve(false), stop() {} }
  }

  const onReading = () => {
    if (stopped) return
    const x = sensor.x
    const y = sensor.y
    const z = sensor.z
    if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") return
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return
    listener({
      x,
      y,
      z,
      magnitude: Math.hypot(x, y, z),
      timestamp: Date.now(),
    })
  }

  const onSensorError = (event: Event) => {
    if (stopped) return
    const detail = "error" in event ? (event as Event & { error?: unknown }).error : undefined
    onError?.(
      detail instanceof Error ? detail : new Error(String(detail ?? "Gyroscope sensor error"))
    )
  }

  sensor.addEventListener("reading", onReading)
  sensor.addEventListener("error", onSensorError)
  try {
    sensor.start()
  } catch (error) {
    sensor.removeEventListener("reading", onReading)
    sensor.removeEventListener("error", onSensorError)
    onError?.(error instanceof Error ? error : new Error(String(error)))
    return { ready: Promise.resolve(false), stop() {} }
  }

  return {
    ready: Promise.resolve(true),
    stop() {
      if (stopped) return
      stopped = true
      sensor.removeEventListener("reading", onReading)
      sensor.removeEventListener("error", onSensorError)
      try {
        sensor.stop()
      } catch {
        // Sensor already stopped.
      }
    },
  }
}

interface SubscriberEntry {
  readonly listener: (reading: GyroscopeReading) => void
  readonly intervalMs: number
  readonly pauseWhenHidden: boolean
  readonly onError?: (error: Error) => void
}

export interface GyroscopeServiceOptions {
  readonly nativeDependencies?: NativeGyroscopeSubscribeDependencies
}

export interface DisposableGyroscopeService extends PluginGyroscopeService {
  dispose(): void
}

/**
 * Multiplexed gyroscope service backed by Android `native.gyroscope@1` with
 * automatic Web fallback (`DeviceMotionEvent` / Generic Sensor `Gyroscope`) and
 * visibility-aware sensor pausing.
 */
export function createGyroscopeService(
  native: PluginNativeService,
  options: GyroscopeServiceOptions = {}
): DisposableGyroscopeService {
  const active = createObservableSource(false)
  const subscribers = new Set<SubscriberEntry>()
  let disposed = false
  let transport: GyroscopeSubscription | null = null
  let transportIntervalMs: number | null = null
  let transportGeneration = 0
  let visibilityAttached = false

  const stopTransport = () => {
    transportGeneration += 1
    const current = transport
    transport = null
    transportIntervalMs = null
    if (current) current.stop()
    if (active.getSnapshot()) active.set(false)
  }

  const dispatchReading = (reading: GyroscopeReading) => {
    if (disposed) return
    const hidden = isDocumentHidden()
    for (const entry of [...subscribers]) {
      if (hidden && entry.pauseWhenHidden) continue
      entry.listener(reading)
    }
  }

  const dispatchError = (error: Error) => {
    for (const entry of [...subscribers]) {
      entry.onError?.(error)
    }
  }

  const detachVisibility = () => {
    if (!visibilityAttached || typeof document === "undefined") return
    document.removeEventListener("visibilitychange", onVisibilityChange)
    visibilityAttached = false
  }

  const attachVisibility = () => {
    if (visibilityAttached || typeof document === "undefined") return
    document.addEventListener("visibilitychange", onVisibilityChange)
    visibilityAttached = true
  }

  function reconcileTransport(): Promise<boolean> {
    if (disposed || subscribers.size === 0) {
      stopTransport()
      detachVisibility()
      return Promise.resolve(false)
    }

    attachVisibility()

    const hidden = isDocumentHidden()
    let fastestInterval = Number.POSITIVE_INFINITY
    let activeCount = 0
    for (const entry of subscribers) {
      if (hidden && entry.pauseWhenHidden) continue
      activeCount += 1
      if (entry.intervalMs < fastestInterval) fastestInterval = entry.intervalMs
    }

    if (activeCount === 0) {
      stopTransport()
      return Promise.resolve(false)
    }

    if (transport && transportIntervalMs === fastestInterval) {
      return transport.ready
    }

    stopTransport()
    const source = detectSourceKind(native)
    if (source === "none") {
      return Promise.resolve(false)
    }

    const generation = ++transportGeneration
    const nextTransport =
      source === "native"
        ? subscribeNativeGyroscope(
            native,
            dispatchReading,
            { intervalMs: fastestInterval, onError: dispatchError },
            options.nativeDependencies
          )
        : source === "web-motion"
          ? subscribeWebDeviceMotion(dispatchReading, fastestInterval)
          : subscribeWebGenericSensor(dispatchReading, fastestInterval, dispatchError)

    transport = nextTransport
    transportIntervalMs = fastestInterval

    return nextTransport.ready.then((started) => {
      if (generation !== transportGeneration || disposed) return false
      if (started) {
        active.set(true)
      } else if (transport === nextTransport) {
        transport = null
        transportIntervalMs = null
        active.set(false)
      }
      return started
    })
  }

  function onVisibilityChange() {
    void reconcileTransport()
  }

  const subscribe = (
    listener: (reading: GyroscopeReading) => void,
    watchOptions: GyroscopeWatchOptions = {}
  ): GyroscopeSubscription => {
    if (disposed || detectSourceKind(native) === "none") {
      return { ready: Promise.resolve(false), stop() {} }
    }

    const entry: SubscriberEntry = {
      listener,
      intervalMs: normalizeIntervalMs(watchOptions.intervalMs),
      pauseWhenHidden: watchOptions.pauseWhenHidden ?? true,
      onError: watchOptions.onError,
    }
    subscribers.add(entry)
    let stopped = false

    const ready = reconcileTransport().then((started) => !stopped && started)

    return {
      ready,
      stop() {
        if (stopped) return
        stopped = true
        subscribers.delete(entry)
        void reconcileTransport()
      },
    }
  }

  const watchShake = (
    onShake: (event: GyroscopeShakeEvent) => void,
    shakeOptions: GyroscopeShakeOptions = {}
  ): GyroscopeSubscription => {
    const detector = createGyroscopeShakeDetector(shakeOptions)
    let handle: GyroscopeSubscription | null = null
    handle = subscribe((reading) => {
      const event = detector.feed(reading)
      shakeOptions.onProgress?.(detector.getProgress(), reading)
      if (!event) return
      if (shakeOptions.once) {
        handle?.stop()
      }
      onShake(event)
    }, shakeOptions)
    return handle
  }

  return {
    active,
    isSupported: () => detectSourceKind(native) !== "none",
    async getCapabilities(): Promise<GyroscopeCapabilities> {
      const source = detectSourceKind(native)
      if (source === "native") {
        try {
          const info = await getGyroscopeCapabilities(native)
          return {
            ...(info ?? { available: false }),
            source: "native",
            requiresPermission: false,
          }
        } catch {
          return { available: false, source: "native", requiresPermission: false }
        }
      }
      if (source === "web-motion") {
        return {
          available: true,
          source: "web-motion",
          requiresPermission: requiresWebMotionPermission(),
        }
      }
      if (source === "web-sensor") {
        return {
          available: true,
          source: "web-sensor",
          requiresPermission: false,
        }
      }
      return {
        available: false,
        source: "none",
        requiresPermission: false,
      }
    },
    async requestPermission(): Promise<boolean> {
      const source = detectSourceKind(native)
      if (source === "native") return true
      if (source === "web-motion") {
        const request = getGyroscopeGlobals().DeviceMotionEvent?.requestPermission
        if (typeof request !== "function") return true
        try {
          return (await request()) === "granted"
        } catch {
          return false
        }
      }
      return source === "web-sensor"
    },
    subscribe,
    watchShake,
    dispose() {
      if (disposed) return
      disposed = true
      subscribers.clear()
      stopTransport()
      detachVisibility()
    },
  }
}

export const gyroscopeRuntimePlugin = definePlugin({
  manifest: {
    id: GYROSCOPE_RUNTIME_PLUGIN_ID,
    name: "Gyroscope sensor",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    kind: "runtime",
    entry: "index.js",
    inject: ["native"],
    provides: ["gyroscope"],
    description:
      "Cross-platform gyroscope readings and shake detection backed by native.gyroscope@1",
  },
  inject: ["native"] as const,
  apply(ctx) {
    const service = createGyroscopeService(ctx.native)
    ctx.effect(() => () => service.dispose())
    ctx.set("gyroscope", service)
  },
})
