import { academicRuntimePlugins } from "@orahako/academic-runtime"
import comprehensivePlugin from "@orahako/plugin-comprehensive/lazy"
import creditsPlugin from "@orahako/plugin-credits/lazy"
import demoProviderPlugin from "@orahako/plugin-demo-provider"
import evaluationPlugin from "@orahako/plugin-evaluation"
import examsPlugin from "@orahako/plugin-exams"
import freeRoomsPlugin from "@orahako/plugin-free-rooms/lazy"
import gradesPlugin from "@orahako/plugin-grades"
import laborPlugin from "@orahako/plugin-labor/lazy"
import makeupExamsPlugin from "@orahako/plugin-makeup-exams/lazy"
import notificationsPlugin from "@orahako/plugin-notifications"
import onboardingPlugin from "@orahako/plugin-onboarding"
import overviewPlugin from "@orahako/plugin-overview"
import schedulePlugin from "@orahako/plugin-schedule"
import schoolSchedulePlugin from "@orahako/plugin-school-schedule/lazy"
import studentInfoPlugin from "@orahako/plugin-student-info/lazy"
import trainingPlanPlugin from "@orahako/plugin-training-plan/lazy"
import authUiPlugin from "@orahako/plugin-ui-auth"
import ysuProviderPlugin from "@orahako/plugin-ysu-provider"
import { httpRuntimePlugin } from "@orahako/runtime-http"
import { i18nRegistryPlugin } from "@orahako/runtime-i18n"
import {
  gyroscopeRuntimePlugin,
  hapticsRuntimePlugin,
  nativeLifecycleRuntimePlugin,
  nativeRuntimePlugin,
  widgetRuntimePlugin,
} from "@orahako/runtime-native"
import { assetsRuntimePlugin, installerRuntimePlugin } from "@orahako/runtime-packages"
import { navigationRuntimePlugin, routerRuntimePlugin } from "@orahako/runtime-router"
import { settingsRegistryPlugin } from "@orahako/runtime-settings"
import { slotRegistryPlugin } from "@orahako/runtime-slots"
import { storageRuntimePlugin } from "@orahako/runtime-storage"
import { appearanceRuntimePlugin, uiRegistryPlugin } from "@orahako/runtime-ui"
import type { CompositionPlugin } from "@orahako/sdk"
import themeDefaultPlugin from "@orahako/theme-default"
import { analyticsPlugin } from "@orahako/ui-analytics"
import { announcementPlugin } from "@orahako/ui-announcement"
import { mfaPlugin } from "@orahako/ui-mfa"
import networkActivityPlugin from "@orahako/ui-network-activity"
import pluginManagerPlugin from "@orahako/ui-plugin-manager/lazy"
import uiProfilePlugin from "@orahako/ui-profile"
import uiSettingsPlugin from "@orahako/ui-settings"
import uiShellPlugin from "@orahako/ui-shell"
import updaterPlugin from "@orahako/ui-updater"

// Next.js inlines this deployment marker. The conditional import is removed from
// native build graphs instead of leaving an unused activation chunk behind.
const pwaActivationPlugin =
  process.env.NEXT_PUBLIC_APP_DEPLOYMENT === "edgeone-pwa"
    ? (await import("@orahako/ui-activation")).activationPlugin
    : undefined

export const platformPlugins = [
  slotRegistryPlugin,
  uiRegistryPlugin,
  i18nRegistryPlugin,
  storageRuntimePlugin,
  appearanceRuntimePlugin,
  routerRuntimePlugin,
  navigationRuntimePlugin,
  settingsRegistryPlugin,
  httpRuntimePlugin,
  nativeRuntimePlugin,
  hapticsRuntimePlugin,
  gyroscopeRuntimePlugin,
  nativeLifecycleRuntimePlugin,
  widgetRuntimePlugin,
  assetsRuntimePlugin,
  installerRuntimePlugin,
  themeDefaultPlugin,
  uiShellPlugin,
  uiSettingsPlugin,
  uiProfilePlugin,
  pluginManagerPlugin,
  updaterPlugin,
  announcementPlugin,
  analyticsPlugin,
  networkActivityPlugin,
] satisfies readonly CompositionPlugin[]

export const defaultPlugins = [
  ...platformPlugins,
  ...academicRuntimePlugins,
  authUiPlugin,
  mfaPlugin,
  demoProviderPlugin,
  ysuProviderPlugin,
  onboardingPlugin,
  notificationsPlugin,
  overviewPlugin,
  schedulePlugin,
  freeRoomsPlugin,
  schoolSchedulePlugin,
  gradesPlugin,
  examsPlugin,
  makeupExamsPlugin,
  studentInfoPlugin,
  trainingPlanPlugin,
  evaluationPlugin,
  laborPlugin,
  creditsPlugin,
  comprehensivePlugin,
] satisfies readonly CompositionPlugin[]

export interface DefaultPluginOptions {
  /** EdgeOne PWA deployments are the only composition that installs activation. */
  readonly activation?: boolean
}

export function createDefaultPlugins(
  options: DefaultPluginOptions = {}
): readonly CompositionPlugin[] {
  return options.activation && pwaActivationPlugin
    ? [...defaultPlugins, pwaActivationPlugin]
    : defaultPlugins
}
