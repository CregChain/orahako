import type { PluginListenerHandle } from "@capacitor/core"
import {
  createObservableSource,
  definePlugin,
  getMotionCapabilities,
  hasMotionCapability,
  NATIVE_MOTION_CAPABILITY,
  NATIVE_MOTION_CAPABILITY_ID,
  NATIVE_MOTION_SAMPLE_EVENT,
  normalizeMotionSample,
  onNativeCapabilityEvent,
  PLUGIN_API_VERSION,
  resolveMotionIntervalMs,
  type MotionSample,
  type MotionSensorType,
  type MotionSubscribeOptions,
  type MotionSubscription,
  type NativeMotionCapabilities,
  type PluginMotionService,
  type PluginNativeService,
} from "@orahako/sdk"

export const MOTION_RUNTIME_PLUGIN_ID = "orahako.runtime.motion"

const SENSOR_ORDER: readonly MotionSensorType[] = [
  "gyroscope",
  "accelerometer",
  "gameRotationVector",
]

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

function normalizeSensors(sensors: readonly MotionSensorType[]): MotionSensorType[] {
  const selected = new Set<MotionSensorType>()
  for (const sensor of sensors) {
    if (SENSOR_ORDER.includes(sensor)) {
      selected.add(sensor)
    }
  }
  return SENSOR_ORDER.filter((sensor) => selected.has(sensor))
}

interface SubscriberEntry {
  readonly listener: (sample: MotionSample) => void
  readonly sensors: ReadonlySet<MotionSensorType>
  readonly intervalMs: number
  readonly onError?: (error: Error) => void
}

export interface MotionServiceOptions {
  readonly subscribeEvent?: typeof onNativeCapabilityEvent
}

export interface DisposableMotionService extends PluginMotionService {
  dispose(): void
}

interface NativeStartResponse {
  readonly active?: boolean
  readonly paused?: boolean
}

/**
 * Multiplexed motion service backed by Android `native.motion@1`.
 *
 * Uses a single native capability lease and a serialized reconciliation loop so
 * interval or sensor-set changes never race concurrent `start` and `stop` calls.
 * Streams pause automatically whenever the document becomes hidden.
 */
export function createMotionService(
  native: PluginNativeService,
  options: MotionServiceOptions = {}
): DisposableMotionService {
  const subscribeEvent = options.subscribeEvent ?? onNativeCapabilityEvent
  const active = createObservableSource(false)
  const subscribers = new Set<SubscriberEntry>()

  let disposed = false
  let visibilityAttached = false
  let leaseRelease: (() => Promise<void>) | null = null
  let eventHandle: PluginListenerHandle | null = null
  let appliedSensorsKey: string | null = null
  let appliedIntervalMs: number | null = null
  let streamStarted = false

  let reconcileTask: Promise<void> | null = null
  let reconcileDirty = false
  let waiters: Array<(started: boolean) => void> = []

  const setActive = (next: boolean) => {
    if (active.getSnapshot() !== next) {
      active.set(next)
    }
  }

  const dispatchSample = (raw: Record<string, unknown>) => {
    if (disposed || isDocumentHidden()) return
    const sample = normalizeMotionSample(raw)
    if (!sample) return
    for (const entry of [...subscribers]) {
      if (!entry.sensors.has(sample.sensor)) continue
      entry.listener(sample)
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

  const teardownNative = async () => {
    const shouldStop = streamStarted
    streamStarted = false
    appliedSensorsKey = null
    appliedIntervalMs = null
    setActive(false)

    const handle = eventHandle
    eventHandle = null
    const release = leaseRelease
    leaseRelease = null

    if (shouldStop) {
      await native.capabilities.invoke(NATIVE_MOTION_CAPABILITY, "stop").catch(() => {})
    }
    if (handle) {
      await handle.remove().catch(() => {})
    }
    if (release) {
      await release().catch(() => {})
    }
  }

  const computeDesired = (): { sensors: MotionSensorType[]; intervalMs: number } | null => {
    if (disposed || subscribers.size === 0 || isDocumentHidden() || !hasMotionCapability(native)) {
      return null
    }
    const union = new Set<MotionSensorType>()
    let fastest = Number.POSITIVE_INFINITY
    for (const entry of subscribers) {
      for (const sensor of entry.sensors) {
        union.add(sensor)
      }
      if (entry.intervalMs < fastest) {
        fastest = entry.intervalMs
      }
    }
    const sensors = SENSOR_ORDER.filter((sensor) => union.has(sensor))
    if (sensors.length === 0) return null
    return { sensors, intervalMs: fastest }
  }

  const reconcileOnce = async (): Promise<void> => {
    const desired = computeDesired()
    if (disposed || subscribers.size === 0) {
      detachVisibility()
    } else {
      attachVisibility()
    }

    if (!desired) {
      if (streamStarted || eventHandle || leaseRelease) {
        await teardownNative()
      } else {
        setActive(false)
      }
      return
    }

    const desiredKey = desired.sensors.join(",")
    if (
      streamStarted &&
      leaseRelease &&
      eventHandle &&
      appliedSensorsKey === desiredKey &&
      appliedIntervalMs === desired.intervalMs
    ) {
      setActive(true)
      return
    }

    try {
      if (!leaseRelease) {
        leaseRelease = await native.capabilities.acquire(NATIVE_MOTION_CAPABILITY)
        if (reconcileDirty || disposed) return
      }
      if (!eventHandle) {
        eventHandle = await subscribeEvent<Record<string, unknown>>(
          NATIVE_MOTION_CAPABILITY_ID,
          NATIVE_MOTION_SAMPLE_EVENT,
          dispatchSample
        )
        if (reconcileDirty || disposed) return
      }
      const response = await native.capabilities.invoke<NativeStartResponse>(
        NATIVE_MOTION_CAPABILITY,
        "start",
        {
          sensors: desired.sensors,
          intervalMs: desired.intervalMs,
        }
      )
      streamStarted = true
      appliedSensorsKey = desiredKey
      appliedIntervalMs = desired.intervalMs
      setActive(response?.active !== false && response?.paused !== true)
    } catch (error) {
      await teardownNative()
      if (!disposed) {
        dispatchError(error instanceof Error ? error : new Error(String(error)))
      }
    }
  }

  const scheduleReconcile = (): Promise<boolean> => {
    reconcileDirty = true
    const resultPromise = new Promise<boolean>((resolve) => {
      waiters.push(resolve)
    })

    if (!reconcileTask) {
      reconcileTask = (async () => {
        try {
          while (reconcileDirty) {
            reconcileDirty = false
            await reconcileOnce()
          }
        } finally {
          reconcileTask = null
          const isRunning = active.getSnapshot()
          const currentWaiters = waiters
          waiters = []
          for (const resolve of currentWaiters) {
            resolve(isRunning)
          }
          if (reconcileDirty) {
            void scheduleReconcile()
          }
        }
      })()
    }

    return resultPromise
  }

  function onVisibilityChange() {
    void scheduleReconcile()
  }

  const subscribe = (
    listener: (sample: MotionSample) => void,
    watchOptions: MotionSubscribeOptions
  ): MotionSubscription => {
    const normalizedSensors = normalizeSensors(watchOptions.sensors)
    if (disposed || normalizedSensors.length === 0 || !hasMotionCapability(native)) {
      return { ready: Promise.resolve(false), stop() {} }
    }

    const entry: SubscriberEntry = {
      listener,
      sensors: new Set(normalizedSensors),
      intervalMs: resolveMotionIntervalMs(watchOptions),
      onError: watchOptions.onError,
    }
    subscribers.add(entry)
    let stopped = false

    const ready = scheduleReconcile().then((running) => !stopped && running)

    return {
      ready,
      stop() {
        if (stopped) return
        stopped = true
        subscribers.delete(entry)
        void scheduleReconcile()
      },
    }
  }

  return {
    active,
    isAvailable: () => !disposed && hasMotionCapability(native),
    async getCapabilities(): Promise<NativeMotionCapabilities | null> {
      if (disposed || !hasMotionCapability(native)) return null
      try {
        return await getMotionCapabilities(native)
      } catch {
        return null
      }
    },
    subscribe,
    dispose() {
      if (disposed) return
      disposed = true
      subscribers.clear()
      detachVisibility()
      void scheduleReconcile()
    },
  }
}

export const motionRuntimePlugin = definePlugin({
  manifest: {
    id: MOTION_RUNTIME_PLUGIN_ID,
    name: "Motion sensors",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    kind: "runtime",
    entry: "index.js",
    inject: ["native"],
    provides: ["motion"],
    description: "Multiplexed native motion sensors backed by native.motion@1",
  },
  inject: ["native"] as const,
  apply(ctx) {
    const service = createMotionService(ctx.native)
    ctx.effect(() => () => service.dispose())
    ctx.set("motion", service)
  },
})
