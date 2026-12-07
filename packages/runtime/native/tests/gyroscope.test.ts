import { PluginRuntime } from "@orahako/kernel"
import {
  definePlugin,
  NATIVE_GYROSCOPE_CAPABILITY,
  PLUGIN_API_VERSION,
  type GyroscopeReading,
  type GyroscopeShakeEvent,
  type NativeCapabilityDescriptor,
  type PluginGyroscopeService,
  type PluginNativeCapabilityService,
  type PluginNativeService,
} from "@orahako/sdk"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createGyroscopeService, gyroscopeRuntimePlugin } from "../src/gyroscope"

function createNativeMock(options: { isNative?: boolean; capability?: boolean } = {}) {
  const isNative = options.isNative ?? true
  const capability = options.capability ?? true
  const descriptors: NativeCapabilityDescriptor[] = capability
    ? [{ id: "native.gyroscope", version: 1, methods: ["getCapabilities", "start", "stop"] }]
    : []
  const acquire = vi.fn(async () => release)
  const release = vi.fn(async () => {})
  const invoke = vi.fn(async (_ref: string, method: string, payload?: Record<string, unknown>) => {
    if (method === "getCapabilities") {
      return { available: true, name: "Mock Gyro", vendor: "Orahako" }
    }
    if (method === "start") {
      return { active: true, intervalMs: payload?.intervalMs ?? 20 }
    }
    return { active: false }
  })

  const capabilities: PluginNativeCapabilityService = {
    list: () => descriptors,
    has: (ref) => capability && ref === NATIVE_GYROSCOPE_CAPABILITY,
    acquire,
    invoke: invoke as PluginNativeCapabilityService["invoke"],
  }
  const native: PluginNativeService = {
    isNative,
    capabilities,
    saveImage: vi.fn(),
    requestNotificationPermission: vi.fn(),
    requestExactAlarmPermission: vi.fn(),
    requestBatteryOptimizationExemption: vi.fn(),
  }

  let emitNativeReading: ((payload: Record<string, unknown>) => void) | undefined
  const removeListener = vi.fn(async () => {})
  const subscribeEvent = vi.fn(
    async (_capId: string, _event: string, listener: (payload: never) => void) => {
      emitNativeReading = (payload) => listener(payload as never)
      return { remove: removeListener }
    }
  )

  return {
    native,
    acquire,
    release,
    invoke,
    removeListener,
    subscribeEvent,
    emitReading: (payload: Record<string, unknown>) => emitNativeReading?.(payload),
  }
}

describe("gyroscope runtime service", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("multiplexes native subscribers, negotiates fastest interval, and stops after once shake", async () => {
    const mock = createNativeMock()
    const service = createGyroscopeService(mock.native, {
      nativeDependencies: { subscribeEvent: mock.subscribeEvent },
    })

    try {
      expect(service.isSupported()).toBe(true)
      await expect(service.requestPermission()).resolves.toBe(true)
      await expect(service.getCapabilities()).resolves.toEqual({
        available: true,
        name: "Mock Gyro",
        vendor: "Orahako",
        source: "native",
        requiresPermission: false,
      })

      const rawReadings: GyroscopeReading[] = []
      const shakes: GyroscopeShakeEvent[] = []
      const progresses: number[] = []

      const subSlow = service.subscribe((r) => rawReadings.push(r), { intervalMs: 100 })
      await expect(subSlow.ready).resolves.toBe(true)
      expect(service.active.getSnapshot()).toBe(true)
      expect(mock.acquire).toHaveBeenCalledTimes(1)
      expect(mock.invoke).toHaveBeenCalledWith(NATIVE_GYROSCOPE_CAPABILITY, "start", {
        intervalMs: 100,
      })

      // Adding a faster splash-screen shake watcher upgrades interval to 20ms.
      const subShake = service.watchShake((event) => shakes.push(event), {
        intervalMs: 20,
        thresholdRadPerSec: 3.5,
        minRotationDeg: 35,
        once: true,
        onProgress: (p) => progresses.push(p),
      })
      await expect(subShake.ready).resolves.toBe(true)
      expect(mock.invoke).toHaveBeenLastCalledWith(NATIVE_GYROSCOPE_CAPABILITY, "start", {
        intervalMs: 20,
      })

      // Feed two rapid twist samples to trigger the splash shake once.
      mock.emitReading({ x: 0, y: 0, z: 4.5, timestamp: 1000 })
      mock.emitReading({ x: 0, y: 0, z: 4.5, timestamp: 1150 })

      expect(shakes).toHaveLength(1)
      expect(shakes[0]?.dominantAxis).toBe("z")
      expect(progresses.at(-1)).toBe(1)
      expect(rawReadings).toHaveLength(2)

      // Once shake auto-unsubscribed, interval steps back to the remaining 100ms subscriber.
      await vi.waitFor(() =>
        expect(mock.invoke).toHaveBeenLastCalledWith(NATIVE_GYROSCOPE_CAPABILITY, "start", {
          intervalMs: 100,
        })
      )

      // Stopping the final subscriber releases the native lease and flips active to false.
      subSlow.stop()
      expect(service.active.getSnapshot()).toBe(false)
      await vi.waitFor(() =>
        expect(mock.invoke).toHaveBeenLastCalledWith(NATIVE_GYROSCOPE_CAPABILITY, "stop")
      )
    } finally {
      service.dispose()
    }
  })

  it("pauses and resumes streaming on document visibility changes", async () => {
    const mock = createNativeMock()
    let visibilityState: DocumentVisibilityState = "visible"
    const visibilityRef: { current: (() => void) | null } = { current: null }

    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState
      },
      addEventListener: (_event: string, fn: () => void) => {
        visibilityRef.current = fn
      },
      removeEventListener: (_event: string, fn: () => void) => {
        if (visibilityRef.current === fn) visibilityRef.current = null
      },
    })

    const service = createGyroscopeService(mock.native, {
      nativeDependencies: { subscribeEvent: mock.subscribeEvent },
    })

    try {
      const sub = service.subscribe(() => {}, { intervalMs: 25 })
      await expect(sub.ready).resolves.toBe(true)
      expect(service.active.getSnapshot()).toBe(true)

      visibilityState = "hidden"
      visibilityRef.current?.()
      expect(service.active.getSnapshot()).toBe(false)

      visibilityState = "visible"
      visibilityRef.current?.()
      await vi.waitFor(() => expect(service.active.getSnapshot()).toBe(true))

      sub.stop()
      expect(visibilityRef.current).toBeNull()
    } finally {
      service.dispose()
    }
  })

  it("falls back to Web DeviceMotionEvent with deg/s -> rad/s conversion and iOS permission flow", async () => {
    const mock = createNativeMock({ isNative: false, capability: false })
    const requestPermission = vi.fn(async () => "granted" as const)
    const motionRef: { current: ((event: Event) => void) | null } = { current: null }

    vi.stubGlobal("DeviceMotionEvent", { requestPermission })
    vi.stubGlobal("window", {
      DeviceMotionEvent: { requestPermission },
      addEventListener: (type: string, fn: (event: Event) => void) => {
        if (type === "devicemotion") motionRef.current = fn
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        if (type === "devicemotion" && motionRef.current === fn) motionRef.current = null
      },
    })

    const service = createGyroscopeService(mock.native)
    try {
      expect(service.isSupported()).toBe(true)
      await expect(service.getCapabilities()).resolves.toEqual({
        available: true,
        source: "web-motion",
        requiresPermission: true,
      })
      await expect(service.requestPermission()).resolves.toBe(true)
      expect(requestPermission).toHaveBeenCalledOnce()

      const samples: GyroscopeReading[] = []
      const sub = service.subscribe((r) => samples.push(r), { intervalMs: 20 })
      await expect(sub.ready).resolves.toBe(true)
      expect(service.active.getSnapshot()).toBe(true)

      // 180 deg/s around beta (X) => PI rad/s around X.
      const motionEvent = Object.assign(new Event("devicemotion"), {
        rotationRate: { alpha: 0, beta: 180, gamma: 90 },
      })
      motionRef.current?.(motionEvent)
      expect(samples).toHaveLength(1)
      expect(samples[0]?.x).toBeCloseTo(Math.PI)
      expect(samples[0]?.y).toBeCloseTo(Math.PI / 2)
      expect(samples[0]?.z).toBeCloseTo(0)

      sub.stop()
      expect(motionRef.current).toBeNull()
      expect(service.active.getSnapshot()).toBe(false)
    } finally {
      service.dispose()
    }
  })

  it("supports Generic Sensor API fallback when DeviceMotionEvent is absent", async () => {
    const mock = createNativeMock({ isNative: false, capability: false })
    const listeners = new Map<string, (event: Event) => void>()
    const stopSpy = vi.fn()

    class FakeGyroscope {
      x = 1.5
      y = -0.5
      z = 2.0
      addEventListener(type: string, fn: (event: Event) => void) {
        listeners.set(type, fn)
      }
      removeEventListener(type: string) {
        listeners.delete(type)
      }
      start() {}
      stop() {
        stopSpy()
      }
    }

    vi.stubGlobal("DeviceMotionEvent", undefined)
    vi.stubGlobal("Gyroscope", FakeGyroscope)

    const service = createGyroscopeService(mock.native)
    try {
      await expect(service.getCapabilities()).resolves.toEqual({
        available: true,
        source: "web-sensor",
        requiresPermission: false,
      })
      const samples: GyroscopeReading[] = []
      const sub = service.subscribe((r) => samples.push(r), { intervalMs: 20 })
      await expect(sub.ready).resolves.toBe(true)

      listeners.get("reading")?.({} as Event)
      expect(samples).toHaveLength(1)
      expect(samples[0]).toMatchObject({ x: 1.5, y: -0.5, z: 2.0 })

      sub.stop()
      expect(stopSpy).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
    }
  })

  it("wires gyroscopeRuntimePlugin through PluginRuntime", async () => {
    const mock = createNativeMock({ isNative: false, capability: false })
    const runtime = new PluginRuntime()
    let injected: PluginGyroscopeService | undefined

    const provider = definePlugin({
      manifest: {
        id: "test.native",
        name: "Test Native",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "runtime",
        entry: "index.js",
        provides: ["native"],
      },
      apply(ctx) {
        ctx.set("native", mock.native)
      },
    })

    const consumer = definePlugin({
      manifest: {
        id: "test.splash-shake",
        name: "Test Splash Shake",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["gyroscope"],
      },
      inject: ["gyroscope"] as const,
      apply(ctx) {
        injected = ctx.gyroscope
      },
    })

    try {
      runtime.register(provider, "builtin")
      runtime.register(gyroscopeRuntimePlugin, "builtin")
      runtime.register(consumer, "builtin")
      await runtime.startAndWait(provider.manifest.id)
      await runtime.startAndWait(gyroscopeRuntimePlugin.manifest.id)
      await runtime.startAndWait(consumer.manifest.id)

      expect(injected).toBeDefined()
      expect(injected?.active.getSnapshot()).toBe(false)
    } finally {
      runtime.dispose()
    }
  })
})
