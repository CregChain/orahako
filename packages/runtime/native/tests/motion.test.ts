import { PluginRuntime } from "@orahako/kernel"
import {
  definePlugin,
  NATIVE_MOTION_CAPABILITY,
  NATIVE_MOTION_CAPABILITY_ID,
  NATIVE_MOTION_SAMPLE_EVENT,
  PLUGIN_API_VERSION,
  type MotionSample,
  type NativeCapabilityDescriptor,
  type PluginMotionService,
  type PluginNativeCapabilityService,
  type PluginNativeService,
} from "@orahako/sdk"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMotionService, motionRuntimePlugin } from "../src/motion"

function createNativeMock(options: { isNative?: boolean; capability?: boolean } = {}) {
  const isNative = options.isNative ?? true
  const capability = options.capability ?? true
  const descriptors: NativeCapabilityDescriptor[] = capability
    ? [{ id: "native.motion", version: 1, methods: ["getCapabilities", "start", "stop"] }]
    : []
  const acquire = vi.fn(async () => release)
  const release = vi.fn(async () => {})
  const invoke = vi.fn(async (_ref: string, method: string, payload?: Record<string, unknown>) => {
    if (method === "getCapabilities") {
      return {
        hasGyroscope: true,
        hasAccelerometer: true,
        hasGameRotationVector: true,
        minIntervalMs: 16,
        maxIntervalMs: 1000,
        defaultIntervalMs: 20,
      }
    }
    if (method === "start") {
      return {
        active: true,
        paused: false,
        intervalMs: payload?.intervalMs ?? 20,
        sensors: payload?.sensors ?? ["gyroscope"],
      }
    }
    return { active: false }
  })

  const capabilities: PluginNativeCapabilityService = {
    list: () => descriptors,
    has: (ref) => capability && ref === NATIVE_MOTION_CAPABILITY,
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

  let emitNativeSample: ((payload: Record<string, unknown>) => void) | undefined
  const removeListener = vi.fn(async () => {})
  const subscribeEvent = vi.fn(
    async (capId: string, event: string, listener: (payload: never) => void) => {
      expect(capId).toBe(NATIVE_MOTION_CAPABILITY_ID)
      expect(event).toBe(NATIVE_MOTION_SAMPLE_EVENT)
      emitNativeSample = (payload) => listener(payload as never)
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
    emitSample: (payload: Record<string, unknown>) => emitNativeSample?.(payload),
  }
}

describe("motion runtime service", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("multiplexes subscribers over one lease, updates sensors/interval serially without stop/start thrashing, and filters channels", async () => {
    const mock = createNativeMock()
    const service = createMotionService(mock.native, {
      subscribeEvent: mock.subscribeEvent,
    })

    try {
      expect(service.isAvailable()).toBe(true)
      await expect(service.getCapabilities()).resolves.toMatchObject({
        hasGyroscope: true,
        hasAccelerometer: true,
        hasGameRotationVector: true,
      })

      const tiltSamples: MotionSample[] = []
      const gyroSamples: MotionSample[] = []

      const subTilt = service.subscribe((s) => tiltSamples.push(s), {
        sensors: ["gameRotationVector"],
        rate: "normal",
      })
      await expect(subTilt.ready).resolves.toBe(true)
      expect(service.active.getSnapshot()).toBe(true)
      expect(mock.acquire).toHaveBeenCalledTimes(1)
      expect(mock.invoke).toHaveBeenLastCalledWith(NATIVE_MOTION_CAPABILITY, "start", {
        sensors: ["gameRotationVector"],
        intervalMs: 60,
      })

      // Adding a faster gyroscope subscriber reuses the same lease and updates in place.
      const subGyro = service.subscribe((s) => gyroSamples.push(s), {
        sensors: ["gyroscope"],
        intervalMs: 20,
      })
      await expect(subGyro.ready).resolves.toBe(true)
      expect(mock.acquire).toHaveBeenCalledTimes(1)
      expect(mock.release).toHaveBeenCalledTimes(0)
      expect(mock.invoke).toHaveBeenLastCalledWith(NATIVE_MOTION_CAPABILITY, "start", {
        sensors: ["gyroscope", "gameRotationVector"],
        intervalMs: 20,
      })
      expect(mock.invoke.mock.calls.filter(([, method]) => method === "stop")).toHaveLength(0)

      // Samples are routed only to matching sensor subscribers.
      mock.emitSample({
        sensor: "gameRotationVector",
        x: 0,
        y: 0.1,
        z: 0,
        w: 0.995,
        azimuth: 0,
        pitch: 0.2,
        roll: -0.1,
        timestamp: 1000,
      })
      mock.emitSample({
        sensor: "gyroscope",
        x: 1,
        y: 2,
        z: 3,
        timestamp: 1020,
      })
      expect(tiltSamples).toHaveLength(1)
      expect(gyroSamples).toHaveLength(1)

      // Removing the faster subscriber steps back to gameRotationVector @ 60ms without releasing the lease.
      subGyro.stop()
      await vi.waitFor(() =>
        expect(mock.invoke).toHaveBeenLastCalledWith(NATIVE_MOTION_CAPABILITY, "start", {
          sensors: ["gameRotationVector"],
          intervalMs: 60,
        })
      )
      expect(mock.release).toHaveBeenCalledTimes(0)

      // Removing the final subscriber stops and releases the native lease.
      subTilt.stop()
      await vi.waitFor(() => expect(mock.release).toHaveBeenCalledTimes(1))
      expect(mock.removeListener).toHaveBeenCalledTimes(1)
      expect(mock.invoke).toHaveBeenLastCalledWith(NATIVE_MOTION_CAPABILITY, "stop")
      expect(service.active.getSnapshot()).toBe(false)
    } finally {
      service.dispose()
    }
  })

  it("pauses on document hidden and resumes on visible without leaking listeners", async () => {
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

    const service = createMotionService(mock.native, {
      subscribeEvent: mock.subscribeEvent,
    })

    try {
      const sub = service.subscribe(() => {}, { sensors: ["gyroscope"], rate: "ui" })
      await expect(sub.ready).resolves.toBe(true)
      expect(service.active.getSnapshot()).toBe(true)

      visibilityState = "hidden"
      visibilityRef.current?.()
      await vi.waitFor(() => expect(mock.release).toHaveBeenCalledTimes(1))
      expect(service.active.getSnapshot()).toBe(false)

      visibilityState = "visible"
      visibilityRef.current?.()
      await vi.waitFor(() => expect(service.active.getSnapshot()).toBe(true))
      expect(mock.acquire).toHaveBeenCalledTimes(2)

      sub.stop()
      await vi.waitFor(() => expect(visibilityRef.current).toBeNull())
    } finally {
      service.dispose()
    }
  })

  it("reports unavailable and returns null capabilities on Web or unsupported hosts", async () => {
    const web = createNativeMock({ isNative: false, capability: false })
    const service = createMotionService(web.native)

    try {
      expect(service.isAvailable()).toBe(false)
      await expect(service.getCapabilities()).resolves.toBeNull()
      const sub = service.subscribe(() => {}, { sensors: ["gameRotationVector"] })
      await expect(sub.ready).resolves.toBe(false)
      expect(web.acquire).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it("wires motionRuntimePlugin through PluginRuntime", async () => {
    const mock = createNativeMock({ isNative: false, capability: false })
    const runtime = new PluginRuntime()
    let injected: PluginMotionService | undefined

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
        id: "test.tilt-card",
        name: "Test Tilt Card",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        kind: "feature",
        entry: "index.js",
        inject: ["motion"],
      },
      inject: ["motion"] as const,
      apply(ctx) {
        injected = ctx.motion
      },
    })

    try {
      runtime.register(provider, "builtin")
      runtime.register(motionRuntimePlugin, "builtin")
      runtime.register(consumer, "builtin")
      await runtime.startAndWait(provider.manifest.id)
      await runtime.startAndWait(motionRuntimePlugin.manifest.id)
      await runtime.startAndWait(consumer.manifest.id)

      expect(injected).toBeDefined()
      expect(injected?.active.getSnapshot()).toBe(false)
      expect(injected?.isAvailable()).toBe(false)
    } finally {
      runtime.dispose()
    }
  })
})
