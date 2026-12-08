/**
 * CAS authentication wrapper for YSU Provider.
 */
import {
  ProviderError,
  ProviderErrorCode,
  wrapError,
  type LoginStep1Result,
  type MfaMethodDescriptor,
  type QrMfaContext,
  type QrMfaPollResult,
} from "@orahako/academic-sdk"
import type { YSUContext } from "./context"
import {
  CASCredential,
  CASError,
  CASProtocolError,
  CASSessionChangedError,
  IPBlockedError,
  isSupportedCasMfaMethod,
  LoginFailedError,
  MFAFailedError,
  MFARequiredError,
  NeedCaptchaError,
  NotAuthenticatedError,
  type CASProtocol,
  type MFAChallenge,
} from "./protocol/cas"
import { checkRateLimit, recordLoginAttempt } from "./rate-limit"

export type { LoginStep1Result, MFAChallenge, QrMfaContext }

export interface CasAuthApi {
  mapCASSessionError(error: unknown): ProviderError | undefined
  getCaptchaUrl(): string
  prepareLogin(): Promise<void>
  resetLoginSession(): Promise<void>
  checkCaptchaNeeded(username: string): Promise<boolean>
  loginStep1(
    credential: { username: string; password: string; captcha?: string },
    skipRateLimit?: boolean
  ): Promise<LoginStep1Result>
  requestMFACode(username: string, method: string): Promise<MFAChallenge>
  submitMFACode(challenge: MFAChallenge, code: string): Promise<string>
  discoverMFAMethods(signal?: AbortSignal): Promise<readonly MfaMethodDescriptor[]>
  initiateQrMFA(method?: string): Promise<QrMfaContext>
  pollQrMFA(uuid: string, lastErrcode?: number, signal?: AbortSignal): Promise<QrMfaPollResult>
  completeQrMFA(code: string, state: string, method?: string): Promise<string>
  isAuthenticated(): Promise<boolean>
  saveCredential(credential: string, username?: string): void
}

export function createCasAuth(ctx: YSUContext, cas: CASProtocol): CasAuthApi {
  const { withAuthTransition } = ctx.transition

  function mapCASSessionError(e: unknown): ProviderError | undefined {
    if (!(e instanceof NotAuthenticatedError)) return undefined
    return new ProviderError(
      ProviderErrorCode.AUTH_SESSION_EXPIRED,
      ctx.i18n.t("app.sessionExpired"),
      e,
      401
    )
  }

  function mapCASError(e: unknown): ProviderError {
    const sessionError = mapCASSessionError(e)
    if (sessionError) return sessionError

    if (e instanceof CASSessionChangedError) {
      return new ProviderError(ProviderErrorCode.AUTH_REQUIRED, e.message, e, 401)
    }

    if (e instanceof NeedCaptchaError) {
      return new ProviderError(ProviderErrorCode.AUTH_CAPTCHA_REQUIRED, e.message, e, 403)
    }
    if (e instanceof IPBlockedError) {
      return new ProviderError(ProviderErrorCode.RATE_LIMITED, e.message, e, 429)
    }
    if (e instanceof LoginFailedError) {
      return new ProviderError(ProviderErrorCode.AUTH_INVALID_CREDENTIAL, e.message, e, 401)
    }
    if (e instanceof MFARequiredError) {
      return new ProviderError(ProviderErrorCode.AUTH_MFA_REQUIRED, e.message, e, 403)
    }
    if (e instanceof MFAFailedError) {
      return new ProviderError(ProviderErrorCode.AUTH_INVALID_CREDENTIAL, e.message, e, 401)
    }
    if (e instanceof CASProtocolError) {
      return new ProviderError(ProviderErrorCode.BACKEND_PROTOCOL_ERROR, e.message, e, 500)
    }
    if (e instanceof CASError) {
      return new ProviderError(ProviderErrorCode.BACKEND_BUSINESS_ERROR, e.message, e, 500)
    }
    return wrapError(e)
  }

  function getCaptchaUrl(): string {
    return ctx.urls.cas.captcha
  }

  async function prepareLogin(): Promise<void> {
    try {
      await cas.prepareLogin()
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function resetLoginSession(): Promise<void> {
    await withAuthTransition(async () => {
      cas.resetCAS()
    })
  }

  async function checkCaptchaNeeded(username: string): Promise<boolean> {
    try {
      return await cas.checkCaptchaNeeded(username)
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function loginStep1(
    credential: { username: string; password: string; captcha?: string },
    skipRateLimit = false
  ): Promise<LoginStep1Result> {
    if (!skipRateLimit) {
      const limit = await checkRateLimit(ctx.storage.local)
      if (!limit.allowed) {
        throw new ProviderError(
          ProviderErrorCode.RATE_LIMITED,
          `Rate limited: retry after ${Math.ceil(limit.retryAfterMs / 1000)}s`,
          undefined,
          429,
          { retryAfterMs: limit.retryAfterMs, reason: limit.reason }
        )
      }
      await recordLoginAttempt(ctx.storage.local)
    }

    try {
      const result = await cas.loginStep1(credential.username, credential.password, {
        captcha: credential.captcha,
      })
      const credStr =
        result.authenticated || result.needsMfa
          ? (await CASCredential.fromJar(cas.getJar(), ctx.urls.casCookieDomain)).toJSON()
          : undefined
      return {
        authenticated: result.authenticated,
        needsMfa: result.needsMfa,
        username: result.username,
        credential: credStr,
        ...(result.mfaMethods ? { mfaMethods: result.mfaMethods } : {}),
      }
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function requestMFACode(username: string, method: string): Promise<MFAChallenge> {
    if (!isSupportedCasMfaMethod(method)) {
      throw new ProviderError(
        ProviderErrorCode.FEATURE_NOT_SUPPORTED,
        `Unsupported YSU MFA method: ${method}`,
        undefined,
        501
      )
    }

    try {
      return await cas.requestMFACode(username, method)
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function submitMFACode(challenge: MFAChallenge, code: string): Promise<string> {
    try {
      const credential = await cas.submitMFACode(challenge, code)
      return credential.toJSON()
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function discoverMFAMethods(signal?: AbortSignal): Promise<readonly MfaMethodDescriptor[]> {
    try {
      return await cas.discoverMFAMethods(signal)
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function initiateQrMFA(method?: string): Promise<QrMfaContext> {
    try {
      return await cas.initiateQrMFA(method)
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function pollQrMFA(
    uuid: string,
    lastErrcode?: number,
    signal?: AbortSignal
  ): Promise<QrMfaPollResult> {
    try {
      return await cas.pollQrMFA(uuid, lastErrcode, signal)
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function completeQrMFA(code: string, state: string, method?: string): Promise<string> {
    try {
      const credential = await cas.completeQrMFA(code, state, method)
      return credential.toJSON()
    } catch (e) {
      throw mapCASError(e)
    }
  }

  async function isAuthenticated(): Promise<boolean> {
    try {
      return await cas.isAuthenticated()
    } catch (e) {
      throw mapCASError(e)
    }
  }

  function saveCredential(credential: string, username?: string): void {
    ctx.session.setCredential({
      schoolId: ctx.config.id,
      credential,
      username: username ?? null,
    })
  }

  return {
    mapCASSessionError,
    getCaptchaUrl,
    prepareLogin,
    resetLoginSession,
    checkCaptchaNeeded,
    loginStep1,
    requestMFACode,
    submitMFACode,
    discoverMFAMethods,
    initiateQrMFA,
    pollQrMFA,
    completeQrMFA,
    isAuthenticated,
    saveCredential,
  }
}
