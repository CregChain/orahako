import type { PluginNativeService } from "./native"
import type { ObservableSource } from "./observable"

export const NATIVE_MOTION_CAPABILITY = "native.motion@1"
export const NATIVE_MOTION_CAPABILITY_ID = "native.motion"
export const NATIVE_MOTION_SAMPLE_EVENT = "sample"

export type MotionSensorType = "gyroscope" | "accelerometer" | "gameRotationVector"

/** Convenience UI-safe sampling presets (all strictly below Android 12's 200 Hz limit). */
export type MotionSamplingPreset = "normal" | "ui" | "game"

export const MOTION_SAMPLING_PRESET_MS: Readonly<Record<MotionSamplingPreset, number>> = {
  normal: 60,
  ui: 33,
  game: 20,
}

const DEFAULT_MOTION_INTERVAL_MS = MOTION_SAMPLING_PRESET_MS.game
const MIN_MOTION_INTERVAL_MS = 16
const MAX_MOTION_INTERVAL_MS = 1000

/** Hardware sensor availability snapshot reported by Android's `native.motion@1` capability. */
export interface NativeMotionCapabilities {
  readonly hasGyroscope: boolean
  readonly hasAccelerometer: boolean
  readonly hasGameRotationVector: boolean
  readonly minIntervalMs?: number
  readonly maxIntervalMs?: number
  readonly defaultIntervalMs?: number
}

/** Angular velocity sample around the device axes in radians per second. */
export interface GyroscopeSample {
  readonly sensor: "gyroscope"
  readonly x: number
  readonly y: number
  readonly z: number
  /** Monotonic timestamp in milliseconds. */
  readonly timestamp: number
}

/** Linear acceleration including gravity along the device axes in m/s^2. */
export interface AccelerometerSample {
  readonly sensor: "accelerometer"
  readonly x: number
  readonly y: number
  readonly z: number
  /** Monotonic timestamp in milliseconds. */
  readonly timestamp: number
}

/** Fused orientation sample from `Sensor.TYPE_GAME_ROTATION_VECTOR` (no magnetometer). */
export interface GameRotationVectorSample {
  readonly sensor: "gameRotationVector"
  /** Unit quaternion components. */
  readonly x: number
  readonly y: number
  readonly z: number
  readonly w: number
  /** Derived orientation angles in radians (`SensorManager.getOrientation`). */
  readonly azimuth: number
  readonly pitch: number
  readonly roll: number
  /** Monotonic timestamp in milliseconds. */
  readonly timestamp: number
}

export type MotionSample = GyroscopeSample | AccelerometerSample | GameRotationVectorSample

export interface MotionSubscribeOptions {
  /** One or more sensor channels to subscribe to. */
  readonly sensors: readonly MotionSensorType[]
  /** Target sampling interval in milliseconds (clamped to `[16, 1000]`). */
  readonly intervalMs?: number
  /** Convenience sampling preset used when `intervalMs` is omitted. Defaults to `"game"` (20 ms). */
  readonly rate?: MotionSamplingPreset
  /** Optional error callback when starting or reconfiguring the sensor stream fails. */
  readonly onError?: (error: Error) => void
}

/** Synchronous, idempotent handle for stopping a motion subscription. */
export interface MotionSubscription {
  /** Resolves to true when the native stream is active, or false when unavailable/stopped/paused. */
  readonly ready: Promise<boolean>
  /** Immediately unsubscribes and releases underlying sensor resources when no subscribers remain. */
  stop(): void
}

/** Shared host motion service multiplexing subscribers over a single `native.motion@1` lease. */
export interface PluginMotionService {
  /** Whether the underlying native motion stream is currently active. */
  readonly active: ObservableSource<boolean>
  /** Fast synchronous check for whether the host exposes `native.motion@1`. */
  isAvailable(): boolean
  /**
   * Queries hardware sensor availability from the native host.
   * Returns `null` on Web or hosts without `native.motion@1`.
   */
  getCapabilities(): Promise<NativeMotionCapabilities | null>
  /** Subscribes to one or more motion sensor channels. Automatically pauses in background. */
  subscribe(
    listener: (sample: MotionSample) => void,
    options: MotionSubscribeOptions
  ): MotionSubscription
}

interface RawMotionSamplePayload {
  readonly sensor?: unknown
  readonly x?: unknown
  readonly y?: unknown
  readonly z?: unknown
  readonly w?: unknown
  readonly azimuth?: unknown
  readonly pitch?: unknown
  readonly roll?: unknown
  readonly timestamp?: unknown
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

/** Resolves a clamped sampling interval in milliseconds from subscribe options. */
export function resolveMotionIntervalMs(
  options?: Pick<MotionSubscribeOptions, "intervalMs" | "rate">
): number {
  const raw =
    options?.intervalMs !== undefined
      ? options.intervalMs
      : options?.rate !== undefined
        ? MOTION_SAMPLING_PRESET_MS[options.rate]
        : DEFAULT_MOTION_INTERVAL_MS
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MOTION_INTERVAL_MS
  return Math.min(MAX_MOTION_INTERVAL_MS, Math.max(MIN_MOTION_INTERVAL_MS, Math.round(raw)))
}

/** Normalizes a raw native `sample` event payload into a typed `MotionSample`, or `null` if invalid. */
export function normalizeMotionSample(
  raw: RawMotionSamplePayload | null | undefined
): MotionSample | null {
  if (!raw || typeof raw.sensor !== "string") return null
  const timestamp = finiteNumber(raw.timestamp)
  if (timestamp === null) return null

  if (raw.sensor === "gyroscope" || raw.sensor === "accelerometer") {
    const x = finiteNumber(raw.x)
    const y = finiteNumber(raw.y)
    const z = finiteNumber(raw.z)
    if (x === null || y === null || z === null) return null
    return {
      sensor: raw.sensor,
      x,
      y,
      z,
      timestamp,
    }
  }

  if (raw.sensor === "gameRotationVector") {
    const x = finiteNumber(raw.x)
    const y = finiteNumber(raw.y)
    const z = finiteNumber(raw.z)
    const w = finiteNumber(raw.w)
    const azimuth = finiteNumber(raw.azimuth)
    const pitch = finiteNumber(raw.pitch)
    const roll = finiteNumber(raw.roll)
    if (
      x === null ||
      y === null ||
      z === null ||
      w === null ||
      azimuth === null ||
      pitch === null ||
      roll === null
    ) {
      return null
    }
    return {
      sensor: "gameRotationVector",
      x,
      y,
      z,
      w,
      azimuth,
      pitch,
      roll,
      timestamp,
    }
  }

  return null
}

/** Returns whether the current Android host exposes `native.motion@1`. */
export function hasMotionCapability(native: PluginNativeService): boolean {
  return native.isNative && native.capabilities.has(NATIVE_MOTION_CAPABILITY)
}

/** Reads Android motion sensor hardware availability, returning `null` when unavailable. */
export async function getMotionCapabilities(
  native: PluginNativeService
): Promise<NativeMotionCapabilities | null> {
  if (!hasMotionCapability(native)) return null
  return native.capabilities.invoke<NativeMotionCapabilities>(
    NATIVE_MOTION_CAPABILITY,
    "getCapabilities"
  )
}
