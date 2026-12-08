import { describe, expect, it, vi } from "vitest"
import {
  NATIVE_HAPTICS_CAPABILITY,
  type NativeCapabilityDescriptor,
  type PluginNativeCapabilityService,
  type PluginNativeService,
} from "@orahako/sdk"
import { createHapticsService, hapticsStore } from "../src/haptics"

function createNative(options: { capability?: boolean; hasVibrator?: boolean } = {}) {
  const capability = options.capability ?? true
  const descriptors: NativeCapabilityDescriptor[] = capability
    ? [{ id: "native.haptics", version: 1, methods: ["perform", "getCapabilities"] }]
    : []
  const invoke = vi.fn(async (_ref: string, method: string) =>
    method === "getCapabilities"
      ? { hasVibrator: options.hasVibrator ?? true }
      : { performed: true }
  )
  const capabilities: PluginNativeCapabilityService = {
    list: () => descriptors,
    has: (ref) => capability && ref === NATIVE_HAPTICS_CAPABILITY,
    acquire: vi.fn(async () => vi.fn(async () => {})),
    invoke: invoke as PluginNativeCapabilityService["invoke"],
  }
  const native: PluginNativeService = {
    isNative: true,
    capabilities,
    saveImage: vi.fn(),
    requestNotificationPermission: vi.fn(),
    requestExactAlarmPermission: vi.fn(),
    requestBatteryOptimizationExemption: vi.fn(),
  }
  return { native, invoke }
}

describe("semantic haptics service", () => {
  it("performs effects when enabled and persists the preference in the store", async () => {
    const { native, invoke } = createNative()
    const store = hapticsStore.create()
    const service = createHapticsService(native, store)

    try {
      expect(service.isEnabled()).toBe(true)
      service.perform("segmentTick")
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith(NATIVE_HAPTICS_CAPABILITY, "perform", {
          effect: "segmentTick",
        })
      )

      service.setEnabled(false)
      expect(service.isEnabled()).toBe(false)
      service.perform("confirm")
      await Promise.resolve()
      expect(invoke).toHaveBeenCalledOnce()

      service.setEnabled(true)
      service.perform("confirm")
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenLastCalledWith(NATIVE_HAPTICS_CAPABILITY, "perform", {
          effect: "confirm",
        })
      )
    } finally {
      store.dispose()
    }
  })

  it("reports device capabilities and hides unsupported hosts", async () => {
    const supported = createHapticsService(
      createNative({ hasVibrator: false }).native,
      hapticsStore.create()
    )
    const unsupported = createHapticsService(
      createNative({ capability: false }).native,
      hapticsStore.create()
    )

    await expect(supported.getCapabilities()).resolves.toEqual({ hasVibrator: false })
    await expect(unsupported.getCapabilities()).resolves.toBeNull()
  })

  it("swallows system rejection during fire-and-forget feedback", async () => {
    const { native, invoke } = createNative()
    invoke.mockRejectedValue(new Error("vibrator busy"))
    const store = hapticsStore.create()
    const service = createHapticsService(native, store)

    try {
      expect(() => service.perform("reject")).not.toThrow()
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
    } finally {
      service.dispose()
      store.dispose()
    }
  })

  it("triggers and cleans up the iOS Web switch fallback when native haptics is unavailable", () => {
    const { native } = createNative({ capability: false })
    const webNative: PluginNativeService = { ...native, isNative: false }
    const store = hapticsStore.create()
    const service = createHapticsService(webNative, store)

    const clicked = vi.fn()
    const removed = vi.fn()
    const appended: unknown[] = []
    const fakeLabel = {
      isConnected: true,
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      appendChild: vi.fn(),
      click: clicked,
      remove: removed,
    }
    const fakeInput = {
      type: "",
      tabIndex: 0,
      setAttribute: vi.fn(),
    }

    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      platform: "iPhone",
      maxTouchPoints: 5,
    })
    vi.stubGlobal("document", {
      body: {
        appendChild: (node: unknown) => appended.push(node),
      },
      createElement: (tag: string) => (tag === "label" ? fakeLabel : fakeInput),
    })

    try {
      service.perform("confirm")
      expect(appended).toHaveLength(1)
      expect(clicked).toHaveBeenCalledOnce()

      service.dispose()
      expect(removed).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
      store.dispose()
    }
  })

  it("falls back to navigator.vibrate on Android when View haptics returns performed: false", async () => {
    const { native, invoke } = createNative()
    invoke.mockResolvedValue({ performed: false })
    const vibrate = vi.fn(() => true)
    vi.stubGlobal("navigator", { vibrate })

    const store = hapticsStore.create()
    const service = createHapticsService(native, store)

    try {
      service.perform("confirm")
      await vi.waitFor(() => expect(vibrate).toHaveBeenCalledWith([10, 30, 12]))

      service.setEnabled(false)
      service.perform("tap")
      await Promise.resolve()
      expect(vibrate).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
      service.dispose()
      store.dispose()
    }
  })
})
