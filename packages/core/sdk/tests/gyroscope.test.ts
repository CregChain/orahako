import { describe, expect, it, vi } from "vitest"
import {
  createGyroscopeShakeDetector,
  getGyroscopeCapabilities,
  hasGyroscopeCapability,
  NATIVE_GYROSCOPE_CAPABILITY,
  NATIVE_GYROSCOPE_CAPABILITY_ID,
  NATIVE_GYROSCOPE_READING_EVENT,
  normalizeGyroscopeReading,
  subscribeNativeGyroscope,
  watchGyroscopeShake,
  type GyroscopeReading,
  type GyroscopeShakeEvent,
  type NativeGyroscopeCapabilities,
  type PluginGyroscopeService,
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
  readonly capabilities?: NativeGyroscopeCapabilities
  readonly failStart?: Error
}) {
  const isNative = options?.isNative ?? true
  const available = options?.available ?? true
  const calls: NativeCall[] = []
  const acquireSpy = vi.fn(async () => releaseSpy)
  const releaseSpy = vi.fn(async () => {})

  const native: PluginNativeService = {
    isNative,
    capabilities: {
      list: () =>
        available
          ? [{ id: "native.gyroscope", version: 1, methods: ["getCapabilities", "start", "stop"] }]
          : [],
      has: (id) => available && id === NATIVE_GYROSCOPE_CAPABILITY,
      acquire: acquireSpy,
      invoke: async <T>(
        id: string,
        method: string,
        payload?: Record<string, unknown>
      ): Promise<T> => {
        calls.push({ id, method, payload })
        if (method === "getCapabilities") {
          return (options?.capabilities ?? { available: true, name: "Test Gyro" }) as T
        }
        if (method === "start") {
          if (options?.failStart) throw options.failStart
          return { active: true, intervalMs: payload?.intervalMs ?? 20 } as T
        }
        return { active: false } as T
      },
    },
    saveImage: async () => ({ uri: "" }),
    requestNotificationPermission: async () => true,
    requestExactAlarmPermission: async () => true,
    requestBatteryOptimizationExemption: async () => true,
  }

  return { native, calls, acquireSpy, releaseSpy }
}

function reading(x: number, y: number, z: number, timestamp: number): GyroscopeReading {
  return { x, y, z, magnitude: Math.hypot(x, y, z), timestamp }
}

describe("gyroscope SDK", () => {
  it("detects capability availability and reads hardware metadata only on supported native hosts", async () => {
    const supported = createNative({
      capabilities: { available: true, name: "BMI260", vendor: "Bosch", maxRange: 34.9 },
    })
    const web = createNative({ isNative: false })
    const oldHost = createNative({ available: false })

    expect(hasGyroscopeCapability(supported.native)).toBe(true)
    expect(hasGyroscopeCapability(web.native)).toBe(false)
    expect(hasGyroscopeCapability(oldHost.native)).toBe(false)

    await expect(getGyroscopeCapabilities(supported.native)).resolves.toEqual({
      available: true,
      name: "BMI260",
      vendor: "Bosch",
      maxRange: 34.9,
    })
    await expect(getGyroscopeCapabilities(web.native)).resolves.toBeNull()
    await expect(getGyroscopeCapabilities(oldHost.native)).resolves.toBeNull()
    expect(web.calls).toEqual([])
    expect(oldHost.calls).toEqual([])
  })

  it("normalizes readings and rejects invalid payloads", () => {
    expect(normalizeGyroscopeReading({ x: 3, y: 4, z: 0, timestamp: 1234 })).toEqual({
      x: 3,
      y: 4,
      z: 0,
      magnitude: 5,
      timestamp: 1234,
    })
    expect(normalizeGyroscopeReading({ x: 0, y: 0, z: 0 }, () => 999)).toEqual({
      x: 0,
      y: 0,
      z: 0,
      magnitude: 0,
      timestamp: 999,
    })
    expect(normalizeGyroscopeReading({ x: Number.NaN, y: 0, z: 0 })).toBeNull()
    expect(normalizeGyroscopeReading({ x: "1", y: 0, z: 0 })).toBeNull()
    expect(normalizeGyroscopeReading(null)).toBeNull()
  })

  it("acquires a lease, streams readings, and cleans up in LIFO order on stop", async () => {
    const { native, calls, acquireSpy, releaseSpy } = createNative()
    const removeSpy = vi.fn(async () => {})
    let emitReading: ((payload: Record<string, unknown>) => void) | undefined
    const received: GyroscopeReading[] = []

    const sub = subscribeNativeGyroscope(
      native,
      (sample) => received.push(sample),
      { intervalMs: 25 },
      {
        subscribeEvent: async (capId, event, listener) => {
          expect(capId).toBe(NATIVE_GYROSCOPE_CAPABILITY_ID)
          expect(event).toBe(NATIVE_GYROSCOPE_READING_EVENT)
          emitReading = (payload) => listener(payload as never)
          return { remove: removeSpy }
        },
      }
    )

    await expect(sub.ready).resolves.toBe(true)
    expect(acquireSpy).toHaveBeenCalledWith(NATIVE_GYROSCOPE_CAPABILITY)
    expect(calls).toEqual([
      { id: NATIVE_GYROSCOPE_CAPABILITY, method: "start", payload: { intervalMs: 25 } },
    ])

    emitReading?.({ x: 0, y: 3, z: 4, timestamp: 1000 })
    emitReading?.({ x: "bad", y: 0, z: 0, timestamp: 1010 })
    expect(received).toEqual([{ x: 0, y: 3, z: 4, magnitude: 5, timestamp: 1000 }])

    sub.stop()
    sub.stop() // idempotent
    emitReading?.({ x: 5, y: 0, z: 0, timestamp: 1020 })
    expect(received).toHaveLength(1)

    await vi.waitFor(() => expect(releaseSpy).toHaveBeenCalledOnce())
    expect(removeSpy).toHaveBeenCalledOnce()
    expect(calls).toEqual([
      { id: NATIVE_GYROSCOPE_CAPABILITY, method: "start", payload: { intervalMs: 25 } },
      { id: NATIVE_GYROSCOPE_CAPABILITY, method: "stop", payload: undefined },
    ])
  })

  it("unwinds cleanly when stopped while start is still pending or when start fails", async () => {
    const pendingAcquire = Promise.withResolvers<() => Promise<void>>()
    const releaseSpy = vi.fn(async () => {})
    const { native } = createNative()
    native.capabilities.acquire = vi.fn(() => pendingAcquire.promise)

    const earlyStop = subscribeNativeGyroscope(native, () => {})
    earlyStop.stop()
    pendingAcquire.resolve(releaseSpy)
    await expect(earlyStop.ready).resolves.toBe(false)
    expect(releaseSpy).toHaveBeenCalledOnce()

    const failing = createNative({ failStart: new Error("Gyroscope sensor is unavailable") })
    const onError = vi.fn()
    const removeSpy = vi.fn(async () => {})
    const failedSub = subscribeNativeGyroscope(
      failing.native,
      () => {},
      { onError },
      {
        subscribeEvent: async () => ({ remove: removeSpy }),
      }
    )
    await expect(failedSub.ready).resolves.toBe(false)
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Gyroscope sensor is unavailable" })
    )
    expect(removeSpy).toHaveBeenCalledOnce()
    expect(failing.releaseSpy).toHaveBeenCalledOnce()
  })

  it("detects shake/twist gestures with rotation integration, cooldown, and progress", () => {
    const detector = createGyroscopeShakeDetector({
      thresholdRadPerSec: 3.5,
      minRotationDeg: 35,
      windowMs: 400,
      cooldownMs: 1000,
    })

    // Small everyday motion never triggers.
    expect(detector.feed(reading(0.5, 0.2, 0.1, 0))).toBeNull()
    expect(detector.feed(reading(0.6, 0.3, 0.1, 100))).toBeNull()
    expect(detector.getProgress()).toBeLessThan(0.5)

    // Brief spike with insufficient rotation angle does not trigger yet.
    expect(detector.feed(reading(0, 0, 4.0, 200))).toBeNull()
    expect(detector.getProgress()).toBeGreaterThan(0)
    expect(detector.getProgress()).toBeLessThan(1)

    // Sustained twist around Z reaches both speed (>= 3.5 rad/s) and rotation (>= 35 deg).
    const first = detector.feed(reading(0, 0, 4.5, 300))
    expect(first).not.toBeNull()
    expect(first?.dominantAxis).toBe("z")
    expect(first?.peakRadPerSec).toBeCloseTo(4.5)
    expect(first?.rotationDeg).toBeGreaterThanOrEqual(35)
    expect(detector.getProgress()).toBe(1)

    // Inside cooldown window -> suppressed and progress resets to 0.
    expect(detector.feed(reading(0, 5.0, 0, 500))).toBeNull()
    expect(detector.feed(reading(0, 5.0, 0, 700))).toBeNull()
    expect(detector.getProgress()).toBe(0)

    // After cooldown -> can trigger again cleanly.
    expect(detector.feed(reading(0, 5.0, 0, 1400))).toBeNull()
    const second = detector.feed(reading(0, 5.0, 0, 1550))
    expect(second).not.toBeNull()
    expect(second?.dominantAxis).toBe("y")

    detector.reset()
    expect(detector.getProgress()).toBe(0)
  })

  it("ignores huge time gaps and out-of-order timestamps in the shake detector", () => {
    const detector = createGyroscopeShakeDetector({
      thresholdRadPerSec: 3.0,
      minRotationDeg: 40,
      maxSampleGapMs: 100,
    })

    expect(detector.feed(reading(0, 0, 0, 1000))).toBeNull()
    // Out-of-order timestamp is ignored.
    expect(detector.feed(reading(10, 0, 0, 900))).toBeNull()
    // 10-second gap is capped to maxSampleGapMs (100ms), so 4 rad/s * 0.1s ≈ 22.9 deg < 40 deg.
    expect(detector.feed(reading(4.0, 0, 0, 11_000))).toBeNull()
    expect(detector.getProgress()).toBeLessThan(1)
  })

  it("delegates watchGyroscopeShake to PluginGyroscopeService when given a service", () => {
    const stop = vi.fn()
    const watchShake = vi.fn(() => ({ ready: Promise.resolve(true), stop }))
    const service: PluginGyroscopeService = {
      active: { getSnapshot: () => false, subscribe: () => () => {} },
      isSupported: () => true,
      getCapabilities: async () => ({
        available: true,
        source: "native",
        requiresPermission: false,
      }),
      requestPermission: async () => true,
      subscribe: vi.fn(),
      watchShake,
    }
    const onShake = vi.fn<(event: GyroscopeShakeEvent) => void>()

    const sub = watchGyroscopeShake(service, onShake, { once: true, minRotationDeg: 30 })
    expect(watchShake).toHaveBeenCalledWith(onShake, { once: true, minRotationDeg: 30 })
    sub.stop()
    expect(stop).toHaveBeenCalledOnce()
  })
})
