import type { PluginListenerHandle } from "@capacitor/core"
import { onNativeCapabilityEvent, type PluginNativeService } from "./native"
import type { ObservableSource } from "./observable"

export const NATIVE_GYROSCOPE_CAPABILITY = "native.gyroscope@1"
export const NATIVE_GYROSCOPE_CAPABILITY_ID = "native.gyroscope"
export const NATIVE_GYROSCOPE_READING_EVENT = "reading"

const RAD_TO_DEG = 180 / Math.PI

export type GyroscopeSourceKind = "native" | "web-sensor" | "web-motion" | "none"
export type GyroscopeShakeAxis = "x" | "y" | "z"

/** Single angular velocity sample around the device axes in radians per second. */
export interface GyroscopeReading {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly magnitude: number
  readonly timestamp: number
}

/** Hardware metadata reported by Android's `native.gyroscope@1` capability. */
export interface NativeGyroscopeCapabilities {
  readonly available: boolean
  readonly name?: string
  readonly vendor?: string
  readonly maxRange?: number
  readonly resolution?: number
  readonly minDelayUs?: number
  readonly maxDelayUs?: number
}

/** Cross-platform gyroscope capability snapshot returned by `ctx.gyroscope`. */
export interface GyroscopeCapabilities extends NativeGyroscopeCapabilities {
  readonly source: GyroscopeSourceKind
  readonly requiresPermission: boolean
}

export interface GyroscopeWatchOptions {
  /** Target sampling interval in milliseconds. Defaults to 20 ms (~50 Hz). */
  readonly intervalMs?: number
  /** Pause the underlying sensor while the document is hidden. Defaults to true. */
  readonly pauseWhenHidden?: boolean
  /** Optional error callback when starting or streaming fails. */
  readonly onError?: (error: Error) => void
}

/** Synchronous, idempotent handle for stopping a gyroscope subscription. */
export interface GyroscopeSubscription {
  /** Resolves to true when the stream started, or false if unavailable/stopped early. */
  readonly ready: Promise<boolean>
  /** Immediately stops listening and releases underlying sensor resources. */
  stop(): void
}

export interface GyroscopeShakeDetectorOptions {
  /** Peak angular velocity threshold in rad/s. Defaults to 3.5 rad/s (~200 deg/s). */
  readonly thresholdRadPerSec?: number
  /** Minimum cumulative rotation angle in degrees within `windowMs`. Defaults to 35 deg. */
  readonly minRotationDeg?: number
  /** Sliding time window in milliseconds for integrating rotation. Defaults to 400 ms. */
  readonly windowMs?: number
  /** Minimum cooldown in milliseconds between consecutive shake triggers. Defaults to 1000 ms. */
  readonly cooldownMs?: number
  /** Maximum inter-sample gap in milliseconds used for angle integration. Defaults to 250 ms. */
  readonly maxSampleGapMs?: number
}

export interface GyroscopeShakeOptions
  extends GyroscopeWatchOptions, GyroscopeShakeDetectorOptions {
  /** Automatically stop listening after the first detected shake (ideal for splash screens). */
  readonly once?: boolean
  /** Optional progress callback in [0, 1] for driving shake UI animations. */
  readonly onProgress?: (progress: number, reading: GyroscopeReading) => void
}

export interface GyroscopeShakeEvent {
  readonly reading: GyroscopeReading
  readonly peakRadPerSec: number
  readonly rotationDeg: number
  readonly dominantAxis: GyroscopeShakeAxis
  readonly timestamp: number
}

export interface GyroscopeShakeDetector {
  feed(reading: GyroscopeReading): GyroscopeShakeEvent | null
  getProgress(): number
  reset(): void
}

/** Shared gyroscope service providing multiplexed native/Web streams and shake detection. */
export interface PluginGyroscopeService {
  /** Whether the underlying gyroscope stream is currently running. */
  readonly active: ObservableSource<boolean>
  /** Fast synchronous check for native or browser gyroscope support. */
  isSupported(): boolean
  /** Queries hardware/browser support and whether an explicit permission prompt is required. */
  getCapabilities(): Promise<GyroscopeCapabilities>
  /** Requests browser motion permission when required (e.g. iOS Safari); returns true on Android. */
  requestPermission(): Promise<boolean>
  /** Subscribes to angular velocity readings in rad/s. */
  subscribe(
    listener: (reading: GyroscopeReading) => void,
    options?: GyroscopeWatchOptions
  ): GyroscopeSubscription
  /** Watches for shake/twist gestures built on gyroscope angular velocity and rotation angle. */
  watchShake(
    onShake: (event: GyroscopeShakeEvent) => void,
    options?: GyroscopeShakeOptions
  ): GyroscopeSubscription
}

interface RawGyroscopeEventPayload {
  readonly x?: unknown
  readonly y?: unknown
  readonly z?: unknown
  readonly timestamp?: unknown
}

/** Normalizes a raw angular-velocity payload into a typed reading, returning null if invalid. */
export function normalizeGyroscopeReading(
  raw: RawGyroscopeEventPayload | null | undefined,
  fallbackTimestamp: () => number = Date.now
): GyroscopeReading | null {
  if (!raw) return null
  const x = typeof raw.x === "number" ? raw.x : Number.NaN
  const y = typeof raw.y === "number" ? raw.y : Number.NaN
  const z = typeof raw.z === "number" ? raw.z : Number.NaN
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null
  const timestamp =
    typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : fallbackTimestamp()
  return {
    x,
    y,
    z,
    magnitude: Math.hypot(x, y, z),
    timestamp,
  }
}

/** Returns whether the current Android host exposes `native.gyroscope@1`. */
export function hasGyroscopeCapability(native: PluginNativeService): boolean {
  return native.isNative && native.capabilities.has(NATIVE_GYROSCOPE_CAPABILITY)
}

/** Reads Android gyroscope hardware metadata, returning null when unavailable. */
export async function getGyroscopeCapabilities(
  native: PluginNativeService
): Promise<NativeGyroscopeCapabilities | null> {
  if (!hasGyroscopeCapability(native)) return null
  return native.capabilities.invoke<NativeGyroscopeCapabilities>(
    NATIVE_GYROSCOPE_CAPABILITY,
    "getCapabilities"
  )
}

export interface NativeGyroscopeSubscribeDependencies {
  readonly subscribeEvent?: typeof onNativeCapabilityEvent
}

/**
 * Acquires `native.gyroscope@1`, subscribes to `reading` events, and starts
 * streaming. Calling `stop()` is synchronous and safe at any point during
 * startup or active streaming.
 */
export function subscribeNativeGyroscope(
  native: PluginNativeService,
  listener: (reading: GyroscopeReading) => void,
  options: GyroscopeWatchOptions = {},
  dependencies: NativeGyroscopeSubscribeDependencies = {}
): GyroscopeSubscription {
  if (!hasGyroscopeCapability(native)) {
    return {
      ready: Promise.resolve(false),
      stop() {},
    }
  }

  const subscribeEvent = dependencies.subscribeEvent ?? onNativeCapabilityEvent
  let stopped = false
  let started = false
  let leaseRelease: (() => Promise<void>) | null = null
  let eventHandle: PluginListenerHandle | null = null
  let teardownPromise: Promise<void> | null = null

  const teardown = (): Promise<void> => {
    if (teardownPromise) return teardownPromise
    teardownPromise = (async () => {
      const shouldStop = started
      started = false
      const handle = eventHandle
      eventHandle = null
      const release = leaseRelease
      leaseRelease = null

      if (shouldStop) {
        await native.capabilities.invoke(NATIVE_GYROSCOPE_CAPABILITY, "stop").catch(() => {})
      }
      if (handle) {
        await handle.remove().catch(() => {})
      }
      if (release) {
        await release().catch(() => {})
      }
    })()
    return teardownPromise
  }

  const ready = (async (): Promise<boolean> => {
    try {
      const release = await native.capabilities.acquire(NATIVE_GYROSCOPE_CAPABILITY)
      if (stopped) {
        await release().catch(() => {})
        return false
      }
      leaseRelease = release

      const handle = await subscribeEvent<RawGyroscopeEventPayload>(
        NATIVE_GYROSCOPE_CAPABILITY_ID,
        NATIVE_GYROSCOPE_READING_EVENT,
        (payload) => {
          if (stopped) return
          const reading = normalizeGyroscopeReading(payload)
          if (reading) listener(reading)
        }
      )
      if (stopped) {
        await handle.remove().catch(() => {})
        await teardown()
        return false
      }
      eventHandle = handle

      const payload =
        options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : undefined
      await native.capabilities.invoke(NATIVE_GYROSCOPE_CAPABILITY, "start", payload)
      if (stopped) {
        started = true
        await teardown()
        return false
      }
      started = true
      return true
    } catch (error) {
      await teardown()
      if (!stopped) {
        options.onError?.(error instanceof Error ? error : new Error(String(error)))
      }
      return false
    }
  })()

  return {
    ready,
    stop() {
      if (stopped) return
      stopped = true
      if (started) {
        void teardown()
      }
    },
  }
}

interface ShakeWindowSample {
  readonly timestamp: number
  readonly magnitude: number
  readonly dDeg: number
  readonly dDegX: number
  readonly dDegY: number
  readonly dDegZ: number
  readonly absX: number
  readonly absY: number
  readonly absZ: number
}

const DEFAULT_SHAKE_THRESHOLD_RAD_PER_SEC = 3.5
const DEFAULT_SHAKE_MIN_ROTATION_DEG = 35
const DEFAULT_SHAKE_WINDOW_MS = 400
const DEFAULT_SHAKE_COOLDOWN_MS = 1000
const DEFAULT_SHAKE_MAX_SAMPLE_GAP_MS = 250

function nonNegativeOption(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback
  return value
}

function positiveOption(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return value
}

/**
 * Pure, stateful gyroscope shake/twist detector suited for splash-screen
 * shake-to-jump and interactive motion triggers.
 *
 * Requires both angular speed (`thresholdRadPerSec`) and cumulative rotation
 * (`minRotationDeg`) inside a sliding window (`windowMs`) so everyday handling
 * noise does not cause false triggers.
 */
export function createGyroscopeShakeDetector(
  options: GyroscopeShakeDetectorOptions = {}
): GyroscopeShakeDetector {
  const thresholdRadPerSec = nonNegativeOption(
    options.thresholdRadPerSec,
    DEFAULT_SHAKE_THRESHOLD_RAD_PER_SEC
  )
  const minRotationDeg = nonNegativeOption(options.minRotationDeg, DEFAULT_SHAKE_MIN_ROTATION_DEG)
  const windowMs = positiveOption(options.windowMs, DEFAULT_SHAKE_WINDOW_MS)
  const cooldownMs = nonNegativeOption(options.cooldownMs, DEFAULT_SHAKE_COOLDOWN_MS)
  const maxSampleGapMs = positiveOption(options.maxSampleGapMs, DEFAULT_SHAKE_MAX_SAMPLE_GAP_MS)

  let samples: ShakeWindowSample[] = []
  let prevTimestamp: number | null = null
  let lastTriggeredAt: number | null = null
  let progress = 0

  function computeProgress(peakRadPerSec: number, rotationDeg: number): number {
    const speedRatio = thresholdRadPerSec > 0 ? Math.min(1, peakRadPerSec / thresholdRadPerSec) : 1
    const angleRatio = minRotationDeg > 0 ? Math.min(1, rotationDeg / minRotationDeg) : 1
    return Math.min(speedRatio, angleRatio)
  }

  return {
    feed(reading: GyroscopeReading): GyroscopeShakeEvent | null {
      const now = reading.timestamp
      if (prevTimestamp !== null && now < prevTimestamp) {
        // Ignore out-of-order samples without corrupting integration state.
        return null
      }

      const inCooldown = lastTriggeredAt !== null && now - lastTriggeredAt < cooldownMs
      if (inCooldown) {
        prevTimestamp = now
        samples = []
        progress = 0
        return null
      }

      const gapMs = prevTimestamp === null ? 0 : now - prevTimestamp
      // A gap longer than `maxSampleGapMs` starts a fresh integration burst instead of
      // fabricating rotation across an unobserved pause.
      const dtMs = gapMs > maxSampleGapMs ? 0 : gapMs
      const dtSec = dtMs / 1000
      prevTimestamp = now

      const absX = Math.abs(reading.x)
      const absY = Math.abs(reading.y)
      const absZ = Math.abs(reading.z)
      samples.push({
        timestamp: now,
        magnitude: reading.magnitude,
        dDeg: reading.magnitude * dtSec * RAD_TO_DEG,
        dDegX: absX * dtSec * RAD_TO_DEG,
        dDegY: absY * dtSec * RAD_TO_DEG,
        dDegZ: absZ * dtSec * RAD_TO_DEG,
        absX,
        absY,
        absZ,
      })

      const cutoff = now - windowMs
      let firstKept = 0
      while (firstKept < samples.length && samples[firstKept]!.timestamp < cutoff) {
        firstKept += 1
      }
      if (firstKept > 0) {
        samples = samples.slice(firstKept)
      }

      let peakRadPerSec = 0
      let rotationDeg = 0
      let degX = 0
      let degY = 0
      let degZ = 0
      let peakX = 0
      let peakY = 0
      let peakZ = 0
      for (const sample of samples) {
        if (sample.magnitude > peakRadPerSec) peakRadPerSec = sample.magnitude
        rotationDeg += sample.dDeg
        degX += sample.dDegX
        degY += sample.dDegY
        degZ += sample.dDegZ
        if (sample.absX > peakX) peakX = sample.absX
        if (sample.absY > peakY) peakY = sample.absY
        if (sample.absZ > peakZ) peakZ = sample.absZ
      }

      progress = computeProgress(peakRadPerSec, rotationDeg)

      if (peakRadPerSec < thresholdRadPerSec || rotationDeg < minRotationDeg) {
        return null
      }

      const scoreX = degX > 0 ? degX : peakX
      const scoreY = degY > 0 ? degY : peakY
      const scoreZ = degZ > 0 ? degZ : peakZ
      const dominantAxis: GyroscopeShakeAxis =
        scoreX >= scoreY && scoreX >= scoreZ ? "x" : scoreY >= scoreZ ? "y" : "z"

      lastTriggeredAt = now
      samples = []
      progress = 1

      return {
        reading,
        peakRadPerSec,
        rotationDeg,
        dominantAxis,
        timestamp: now,
      }
    },
    getProgress(): number {
      return progress
    },
    reset(): void {
      samples = []
      prevTimestamp = null
      lastTriggeredAt = null
      progress = 0
    },
  }
}

function isGyroscopeService(
  target: PluginNativeService | PluginGyroscopeService
): target is PluginGyroscopeService {
  return "watchShake" in target && typeof target.watchShake === "function"
}

/**
 * Watches for gyroscope shake/twist gestures from either `ctx.gyroscope` or
 * directly over `ctx.native`.
 */
export function watchGyroscopeShake(
  target: PluginNativeService | PluginGyroscopeService,
  onShake: (event: GyroscopeShakeEvent) => void,
  options: GyroscopeShakeOptions = {}
): GyroscopeSubscription {
  if (isGyroscopeService(target)) {
    return target.watchShake(onShake, options)
  }

  const detector = createGyroscopeShakeDetector(options)
  let handle: GyroscopeSubscription | null = null
  handle = subscribeNativeGyroscope(
    target,
    (reading) => {
      const event = detector.feed(reading)
      options.onProgress?.(detector.getProgress(), reading)
      if (!event) return
      if (options.once) {
        handle?.stop()
      }
      onShake(event)
    },
    options
  )
  return handle
}
