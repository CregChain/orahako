import { definePlugin, isTablet, PLUGIN_API_VERSION, type ObservableSource } from "@orahako/sdk"
import type {
  AuthSlice,
  MfaChallenge,
  MfaMethod,
  MfaRequestInput,
  ProviderRuntimeService,
  ProviderRuntimeSnapshot,
  SessionService,
} from "@orahako/academic-sdk"
import { mfaDictionary } from "./dictionary"
import { MFAModal, type MfaModalInject } from "./modal"
import { createMfaService } from "./store"

export const MFA_PLUGIN_ID = "orahako.mfa"

export const UNAVAILABLE_PROVIDER_SNAPSHOT: ProviderRuntimeSnapshot = {
  status: "unavailable",
  schoolId: null,
  provider: null,
  error: null,
  generation: 0,
}

const NOOP_UNSUBSCRIBE = () => {}

export const STATIC_UNAVAILABLE_PROVIDER_SOURCE: ObservableSource<ProviderRuntimeSnapshot> = {
  getSnapshot: () => UNAVAILABLE_PROVIDER_SNAPSHOT,
  subscribe: () => NOOP_UNSUBSCRIBE,
}

/**
 * Optional services are captured for the lifetime of this registration. The
 * kernel restarts the plugin when they appear, are replaced, or disappear, so
 * each inject closure keeps observing one fixed facade pair.
 */
export function buildMfaModalInject(
  provider: ProviderRuntimeService | undefined,
  session: SessionService | undefined
): MfaModalInject {
  const resolveAuthSlice = (): AuthSlice | undefined =>
    provider?.getSnapshot().provider?.slices.auth

  return {
    isTablet: () => isTablet(),
    canRequestMfaCode: () => typeof resolveAuthSlice()?.requestMfaCode === "function",
    requestMfaCode: async (input: MfaRequestInput): Promise<MfaChallenge> => {
      const auth = resolveAuthSlice()
      if (!auth?.requestMfaCode) {
        throw new Error("Active provider does not support MFA code requests")
      }
      return auth.requestMfaCode(input)
    },
    canDiscoverMfaMethods: () => typeof resolveAuthSlice()?.discoverMfaMethods === "function",
    discoverMfaMethods: async (signal?: AbortSignal) => {
      const auth = resolveAuthSlice()
      if (!auth?.discoverMfaMethods) return []
      return auth.discoverMfaMethods(signal)
    },
    qrMfa: {
      isAvailable: () => resolveAuthSlice()?.qrMfa !== undefined,
      initiateQrMfa: async (method?: MfaMethod) => {
        const qr = resolveAuthSlice()?.qrMfa
        if (!qr) {
          throw new Error("QR MFA is unavailable on the active provider")
        }
        return qr.initiateQrMfa(method)
      },
      pollQrMfa: async (uuid, lastErrcode, signal) => {
        const qr = resolveAuthSlice()?.qrMfa
        if (!qr) {
          throw new Error("QR MFA is unavailable on the active provider")
        }
        return qr.pollQrMfa(uuid, lastErrcode, signal)
      },
      completeQrMfa: async (code, state, username, method?: MfaMethod) => {
        const qr = resolveAuthSlice()?.qrMfa
        if (!qr) {
          throw new Error("QR MFA is unavailable on the active provider")
        }
        const credential = await qr.completeQrMfa(code, state, method)
        if (session) {
          const schoolId =
            session.getSnapshot().activeSchoolId ?? provider?.getSnapshot().schoolId ?? null
          if (!schoolId) {
            throw new Error("No active school for MFA credential")
          }
          session.setCredential({ schoolId, credential, username })
        }
        return credential
      },
    },
    hooks: {
      providerState: provider?.state ?? STATIC_UNAVAILABLE_PROVIDER_SOURCE,
    },
  }
}

export const mfaPlugin = definePlugin({
  manifest: {
    id: MFA_PLUGIN_ID,
    name: "多因素验证",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    kind: "runtime",
    provides: ["mfa"],
    providerIndependent: true,
    entry: "index.js",
    inject: ["slots", "i18n"],
  },
  inject: ["slots", "i18n"] as const,
  optionalInject: ["provider", "session"] as const,
  apply(ctx) {
    const provider: ProviderRuntimeService | undefined = ctx.provider
    const session: SessionService | undefined = ctx.session
    const mfaService = createMfaService()

    ctx.effect(() => () => {
      mfaService.dispose()
    })

    ctx.i18n.register(mfaDictionary)
    ctx.set("mfa", mfaService)

    ctx.slots.inject("shell.overlay", () =>
      ctx.slots.register(
        {
          id: "mfa-modal",
          slot: "shell.overlay",
          dictionary: mfaDictionary,
          store: mfaService.store,
          inject: () => buildMfaModalInject(provider, session),
        },
        MFAModal
      )
    )
  },
})
