import { describe, expect, it, vi } from "vitest"
import {
  getMotionCapabilities,
  hasMotionCapability,
  MOTION_SAMPLING_PRESET_MS,
  NATIVE_MOTION_CAPABILITY,
  normalizeMotionSample,
  resolveMotionIntervalMs,
  type NativeMotionCapabilities,
  type PluginNativeService,
} from "@orahako/sdk"

interface NativeCall {
  readonly id: string
  readonly method: string
  readonly payload?: Record<string, unknown>
}

function createNative(options?: {
  readonly isNative?: boolean
  readonly available?: boolean
  readonly capabilities?: NativeMotionCapabilities
}) {
  const isNative = options?.isNative ?? true
  const available = options?.available ?? true
  const calls: NativeCall[] = []

  const native: PluginNativeService = {
    isNative,
    capabilities: {
      list: () =>
        available
          ? [{ id: "native.motion", version: 1, methods: ["getCapabilities", "start", "stop"] }]
          : [],
      has: (id) => available && id === NATIVE_MOTION_CAPABILITY,
      acquire: vi.fn(async () => vi.fn(async () => {})),
      invoke: async <T>(
        id: string,
        method: string,
        payload?: Record<string, unknown>
      ): Promise<T> => {
        calls.push({ id, method, payload })
        if (method === "getCapabilities") {
          return (options?.capabilities ?? {
            hasGyroscope: true,
            hasAccelerometer: true,
            hasGameRotationVector: true,
            minIntervalMs: 16,
            maxIntervalMs: 1000,
            defaultIntervalMs: 20,
          }) as T
        }
        return { active: false } as T
      },
    },
    saveImage: async () => ({ uri: "" }),
    requestNotificationPermission: async () => true,
    requestExactAlarmPermission: async () => true,
    requestBatteryOptimizationExemption: async () => true,
  }

  return { native, calls }
}

describe("motion SDK", () => {
  it("detects capability availability and reads hardware support only on supported native hosts", async () => {
    const supported = createNative({
      capabilities: {
        hasGyroscope: true,
        hasAccelerometer: true,
        hasGameRotationVector: false,
        minIntervalMs: 16,
        maxIntervalMs: 1000,
        defaultIntervalMs: 20,
      },
    })
    const web = createNative({ isNative: false })
    const oldHost = createNative({ available: false })

    expect(hasMotionCapability(supported.native)).toBe(true)
    expect(hasMotionCapability(web.native)).toBe(false)
    expect(hasMotionCapability(oldHost.native)).toBe(false)

    await expect(getMotionCapabilities(supported.native)).resolves.toEqual({
      hasGyroscope: true,
      hasAccelerometer: true,
      hasGameRotationVector: false,
      minIntervalMs: 16,
      maxIntervalMs: 1000,
      defaultIntervalMs: 20,
    })
    await expect(getMotionCapabilities(web.native)).resolves.toBeNull()
    await expect(getMotionCapabilities(oldHost.native)).resolves.toBeNull()
    expect(web.calls).toEqual([])
    expect(oldHost.calls).toEqual([])
  })

  it("resolves sampling presets and clamps interval bounds", () => {
    expect(resolveMotionIntervalMs()).toBe(MOTION_SAMPLING_PRESET_MS.game)
    expect(resolveMotionIntervalMs({ rate: "normal" })).toBe(60)
    expect(resolveMotionIntervalMs({ rate: "ui" })).toBe(33)
    expect(resolveMotionIntervalMs({ rate: "game" })).toBe(20)
    expect(resolveMotionIntervalMs({ intervalMs: 4 })).toBe(16)
    expect(resolveMotionIntervalMs({ intervalMs: 5000 })).toBe(1000)
    expect(resolveMotionIntervalMs({ intervalMs: 42.6, rate: "normal" })).toBe(43)
    expect(resolveMotionIntervalMs({ intervalMs: -10 })).toBe(20)
  })

  it("normalizes gyroscope, accelerometer, and gameRotationVector payloads and rejects invalid ones", () => {
    expect(
      normalizeMotionSample({
        sensor: "gyroscope",
        x: 0.1,
        y: -0.2,
        z: 0.3,
        timestamp: 1000,
      })
    ).toEqual({
      sensor: "gyroscope",
      x: 0.1,
      y: -0.2,
      z: 0.3,
      timestamp: 1000,
    })

    expect(
      normalizeMotionSample({
        sensor: "accelerometer",
        x: 0,
        y: 9.81,
        z: 0.2,
        timestamp: 1020,
      })
    ).toEqual({
      sensor: "accelerometer",
      x: 0,
      y: 9.81,
      z: 0.2,
      timestamp: 1020,
    })

    expect(
      normalizeMotionSample({
        sensor: "gameRotationVector",
        x: 0.01,
        y: 0.02,
        z: 0.03,
        w: 0.999,
        azimuth: 0.5,
        pitch: -0.1,
        roll: 0.2,
        timestamp: 1040,
      })
    ).toEqual({
      sensor: "gameRotationVector",
      x: 0.01,
      y: 0.02,
      z: 0.03,
      w: 0.999,
      azimuth: 0.5,
      pitch: -0.1,
      roll: 0.2,
      timestamp: 1040,
    })

    expect(normalizeMotionSample({ sensor: "unknown", x: 0, y: 0, z: 0, timestamp: 1 })).toBeNull()
    expect(
      normalizeMotionSample({ sensor: "gyroscope", x: Number.NaN, y: 0, z: 0, timestamp: 1 })
    ).toBeNull()
    expect(
      normalizeMotionSample({ sensor: "gameRotationVector", x: 0, y: 0, z: 0, timestamp: 1 })
    ).toBeNull()
    expect(normalizeMotionSample(null)).toBeNull()
  })
})
