import { toast } from "sonner"
import {
  createObservableSource,
  type InstalledPluginSummary,
  type ObservableSource,
} from "@orahako/sdk"

export type PluginManagerTab = "installed" | "discover" | "categories"

export interface PluginManagerActivitySnapshot {
  /** Action id currently running through the plugin manager (plugin id, bundle id, "update-all", "sideload"). */
  readonly busyId: string | null
  /** Installed external package summaries persisted in the package store. */
  readonly packages: readonly InstalledPluginSummary[]
  /** Active tab preserved across sub-page navigation (e.g. marketplace -> plugin detail -> back). */
  readonly activeTab: PluginManagerTab
  /** Whether the collapsible marketplace search bar is currently expanded. */
  readonly searchOpen: boolean
  /** Plugins installed/updated during this session so they remain pinned in place in marketplace lists. */
  readonly sessionInstalledIds: readonly string[]
}

export interface PluginManagerController {
  readonly activity: ObservableSource<PluginManagerActivitySnapshot>
  setActiveTab(tab: PluginManagerTab): void
  setSearchOpen(open: boolean): void
  markSessionInstalled(id: string): void
  clearSessionInstalled(id?: string): void
  refreshPackages(): Promise<readonly InstalledPluginSummary[]>
  runAction(id: string, task: () => Promise<unknown>): Promise<void>
  dispose(): void
}

/**
 * Plugin-scoped state for package mutations and installed-package snapshots.
 * Lives for the plugin's lifetime so in-flight installs, bundle activations,
 * and post-install package refreshes survive `PluginsPage` unmount/remount.
 */
export function createPluginManagerController(options: {
  readonly listInstalled: () => Promise<readonly InstalledPluginSummary[]>
  readonly installing: ObservableSource<readonly string[]>
}): PluginManagerController {
  const { listInstalled, installing } = options
  const activity = createObservableSource<PluginManagerActivitySnapshot>({
    busyId: null,
    packages: [],
    activeTab: "installed",
    searchOpen: false,
    sessionInstalledIds: [],
  })
  let disposed = false
  let prevInstallingCount = installing.getSnapshot().length

  const update = (patch: Partial<PluginManagerActivitySnapshot>): void => {
    if (disposed) return
    const current = activity.getSnapshot()
    activity.set({ ...current, ...patch })
  }

  const refreshPackages = async (): Promise<readonly InstalledPluginSummary[]> => {
    const packages = await listInstalled()
    update({ packages })
    return packages
  }

  // Refresh persisted package summaries whenever any host-tracked install settles,
  // including installs started before the current page instance mounted.
  const unsubscribeInstalling = installing.subscribe(() => {
    const nextCount = installing.getSnapshot().length
    const settled = nextCount < prevInstallingCount
    prevInstallingCount = nextCount
    if (settled && !disposed) {
      void refreshPackages().catch(() => {})
    }
  })

  const runAction = async (id: string, task: () => Promise<unknown>): Promise<void> => {
    if (disposed) return
    if (activity.getSnapshot().busyId !== null || installing.getSnapshot().length > 0) return
    update({ busyId: id })
    try {
      await task()
      await refreshPackages()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      update({ busyId: null })
    }
  }

  const setActiveTab = (tab: PluginManagerTab): void => {
    update({ activeTab: tab })
  }

  const setSearchOpen = (searchOpen: boolean): void => {
    if (activity.getSnapshot().searchOpen === searchOpen) return
    update({ searchOpen })
  }

  const markSessionInstalled = (id: string): void => {
    const current = activity.getSnapshot().sessionInstalledIds
    if (current.includes(id)) return
    update({ sessionInstalledIds: [...current, id] })
  }

  const clearSessionInstalled = (id?: string): void => {
    const current = activity.getSnapshot().sessionInstalledIds
    if (current.length === 0) return
    if (id === undefined) {
      update({ sessionInstalledIds: [] })
      return
    }
    if (!current.includes(id)) return
    update({ sessionInstalledIds: current.filter((item) => item !== id) })
  }

  return {
    activity,
    setActiveTab,
    setSearchOpen,
    markSessionInstalled,
    clearSessionInstalled,
    refreshPackages,
    runAction,
    dispose: () => {
      disposed = true
      unsubscribeInstalling()
    },
  }
}
