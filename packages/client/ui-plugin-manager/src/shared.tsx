import { AlertTriangle, ArrowRight, Check, Globe, Palette, Server, ShieldAlert } from "lucide-react"
import { useState, type ReactNode } from "react"
import type {
  MarketplacePlugin,
  MarketplacePluginWithdrawn,
  MarketplaceRelease,
  PluginFormFactor,
  PluginUIServiceSnapshot,
  TranslationKeyOf,
} from "@orahako/sdk"
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@orahako/ui-primitives"
import type { PluginsDictionary } from "./dictionary"

type TranslateFn = (
  key: TranslationKeyOf<PluginsDictionary>,
  params?: Record<string, string | number>
) => string

export function exclusiveFormFactor(
  formFactors?: readonly PluginFormFactor[]
): PluginFormFactor | undefined {
  if (!formFactors || formFactors.length !== 1) return undefined
  return formFactors[0]
}

export function confirmExclusiveFormFactor(options: {
  readonly name: string
  readonly formFactors?: readonly PluginFormFactor[]
  readonly currentFormFactor: PluginFormFactor
  readonly t: TranslateFn
  readonly confirmPrompt?: (message: string) => boolean
}): boolean {
  const { name, formFactors, currentFormFactor, t, confirmPrompt } = options
  const exclusive = exclusiveFormFactor(formFactors)
  if (!exclusive || exclusive === currentFormFactor) return true
  const promptText = t(
    exclusive === "desktop" ? "formFactorConfirmDesktop" : "formFactorConfirmMobile",
    { name }
  )
  if (confirmPrompt) return confirmPrompt(promptText)
  if (typeof window !== "undefined" && typeof window.confirm === "function") {
    return window.confirm(promptText)
  }
  return true
}

export interface AppearanceActionContext {
  readonly t: TranslateFn
  readonly uiSnapshot: PluginUIServiceSnapshot
  readonly activeShellId: string | undefined
  readonly defaultShellId: string | undefined
  readonly activeThemeId: string
  readonly locked: boolean
  readonly currentFormFactor: PluginFormFactor
  readonly confirmPrompt?: (message: string) => boolean
  readonly setActiveShell?: (shellId: string | undefined) => void
  readonly setActiveTheme?: (themeId: string | undefined) => void
  readonly openThemeSettings?: () => void
}

export function renderPluginAppearanceAction(
  ctx: AppearanceActionContext,
  pluginId: string,
  status: string,
  pluginName: string,
  formFactors?: readonly PluginFormFactor[]
): ReactNode {
  if (status !== "active") return null
  const {
    t,
    uiSnapshot,
    activeShellId,
    defaultShellId,
    activeThemeId,
    locked,
    currentFormFactor,
    confirmPrompt,
    setActiveShell,
    setActiveTheme,
    openThemeSettings,
  } = ctx

  const activeShellEntry =
    uiSnapshot.shells.find(
      (shell) =>
        activeShellId !== undefined &&
        (activeShellId === `${shell.pluginId}:${shell.id}` || activeShellId === shell.id)
    ) ?? uiSnapshot.shells[0]
  const activeShellSupportsThemes = activeShellEntry?.supportsThemes === true

  const pluginShells = uiSnapshot.shells.filter((shell) => shell.pluginId === pluginId)
  if (pluginShells.length > 0 && setActiveShell) {
    const shell = pluginShells[0]!
    const qualified = `${shell.pluginId}:${shell.id}`
    const isCurrent =
      activeShellId !== undefined && (activeShellId === qualified || activeShellId === shell.id)
    const isDefault = qualified === defaultShellId || shell.id === defaultShellId
    return (
      <Button
        size="sm"
        variant={isCurrent ? "secondary" : "outline"}
        disabled={isCurrent || locked}
        data-plugin-apply-shell={qualified}
        onClick={() => {
          if (
            !isDefault &&
            !confirmExclusiveFormFactor({
              name: pluginName,
              formFactors,
              currentFormFactor,
              t,
              confirmPrompt,
            })
          ) {
            return
          }
          setActiveShell(isDefault ? undefined : qualified)
        }}
      >
        {isCurrent && <Check data-icon="inline-start" />}
        {t(isCurrent ? "activeShellBadge" : "useShell")}
      </Button>
    )
  }

  if (!activeShellSupportsThemes) return null

  const pluginThemes = uiSnapshot.themes.filter((theme) => theme.pluginId === pluginId)
  if (pluginThemes.length > 1) {
    const anyActive = pluginThemes.some(
      (theme) => activeThemeId === `${theme.pluginId}:${theme.id}` || activeThemeId === theme.id
    )
    return (
      <Button
        size="sm"
        variant={anyActive ? "secondary" : "outline"}
        disabled={locked}
        data-plugin-choose-theme={pluginId}
        onClick={() => openThemeSettings?.()}
      >
        {anyActive ? <Check data-icon="inline-start" /> : <Palette data-icon="inline-start" />}
        {t("chooseTheme")}
      </Button>
    )
  }

  if (pluginThemes.length === 1) {
    const theme = pluginThemes[0]!
    const isDefaultTheme = theme.css.trim().length === 0
    const qualified = isDefaultTheme ? "" : `${theme.pluginId}:${theme.id}`
    const isCurrent = isDefaultTheme
      ? !activeThemeId ||
        activeThemeId === "default" ||
        activeThemeId === `${theme.pluginId}:${theme.id}`
      : activeThemeId === qualified || activeThemeId === theme.id
    return (
      <Button
        size="sm"
        variant={isCurrent ? "secondary" : "outline"}
        disabled={isCurrent || locked}
        data-plugin-apply-theme={qualified || "default"}
        onClick={() => setActiveTheme?.(qualified || undefined)}
      >
        {isCurrent && <Check data-icon="inline-start" />}
        {t(isCurrent ? "activeThemeBadge" : "applyTheme")}
      </Button>
    )
  }

  return null
}

export interface PendingInstallConfirmation {
  readonly plugin: MarketplacePlugin
  readonly release: MarketplaceRelease
  readonly isUpdate: boolean
}

export function UpdatesDot() {
  return (
    <span
      aria-hidden="true"
      data-plugin-updates-dot=""
      className="absolute -top-0.5 -right-1 size-2 rounded-full bg-primary ring-2 ring-background"
    />
  )
}

export function InstallConfirmDialog({
  pending,
  locked,
  t,
  onCancel,
  onConfirm,
}: {
  readonly pending: PendingInstallConfirmation | null
  readonly locked: boolean
  readonly t: TranslateFn
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const [rendered, setRendered] = useState<PendingInstallConfirmation | null>(pending)
  if (pending !== null && pending !== rendered) {
    setRendered(pending)
  }
  const active = pending ?? rendered
  const hosts = active?.release.hosts ?? []
  const customHosts = active?.release.customHosts === true
  const hasNetworkDisclosure = hosts.length > 0 || customHosts
  const dialogDescriptionKey: TranslationKeyOf<PluginsDictionary> =
    hosts.length > 0 && customHosts
      ? "installDialogHostsAndCustomDesc"
      : hosts.length > 0
        ? "installDialogHostsDesc"
        : customHosts
          ? "installDialogCustomHostsDesc"
          : "installDialogUnreviewedDesc"

  return (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      {active && (
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span>
                {t(active.isUpdate ? "updateDialogTitle" : "installDialogTitle", {
                  name: active.plugin.name,
                })}
              </span>
              <span className="font-mono text-xs font-normal text-muted-foreground">
                v{active.release.version}
              </span>
            </DialogTitle>
            <DialogDescription>{t(dialogDescriptionKey)}</DialogDescription>
          </DialogHeader>
          {active.plugin.trust === "unreviewed" && (
            <div
              data-install-unreviewed-warning
              className="flex items-start gap-2 rounded-xl bg-amber-500/12 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:text-amber-200"
            >
              <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>{t("unreviewedWarning")}</span>
            </div>
          )}
          {hasNetworkDisclosure && (
            <div className="flex flex-col gap-2.5">
              {hosts.length > 0 && (
                <ul className="max-h-40 space-y-1.5 overflow-y-auto rounded-xl bg-muted/50 p-3">
                  {hosts.map((host) => (
                    <li
                      key={host}
                      className="flex items-center gap-2 font-mono text-xs text-foreground"
                    >
                      <Globe className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{host}</span>
                    </li>
                  ))}
                </ul>
              )}
              {customHosts && (
                <div
                  data-install-custom-hosts=""
                  className="flex items-start gap-2.5 rounded-xl bg-primary/10 px-3 py-2.5 text-xs text-foreground dark:bg-primary/14"
                >
                  <Server className="mt-0.5 size-3.5 shrink-0 text-primary" />
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-medium">{t("customHostsLabel")}</div>
                    <p className="leading-relaxed text-muted-foreground">{t("customHostsHint")}</p>
                  </div>
                </div>
              )}
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("installDialogHostsNote")}
              </p>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={onCancel}>
              {t("installDialogCancel")}
            </Button>
            <Button disabled={locked} onClick={onConfirm}>
              {t(active.isUpdate ? "installDialogConfirmUpdate" : "installDialogConfirmInstall")}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  )
}

export function WithdrawnNotice({
  withdrawn,
  message,
  t,
  onOpenReplacement,
  className,
  dataAttr,
}: {
  readonly withdrawn: MarketplacePluginWithdrawn
  readonly message: string
  readonly t: TranslateFn
  readonly onOpenReplacement?: (id: string) => void
  readonly className?: string
  readonly dataAttr?: Record<string, string | boolean>
}) {
  return (
    <div
      {...dataAttr}
      className={cn(
        "flex flex-col gap-2 rounded-xl bg-amber-500/12 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200",
        className
      )}
    >
      <div className="flex items-start gap-2 leading-relaxed">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
        <span>{message}</span>
      </div>
      {withdrawn.replacedBy && onOpenReplacement && (
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="outline"
            className="h-7 rounded-lg px-2.5 text-xs"
            data-plugin-replacement={withdrawn.replacedBy}
            onClick={() => onOpenReplacement(withdrawn.replacedBy!)}
          >
            {t("viewReplacement")}
            <ArrowRight data-icon="inline-end" className="size-3.5" />
          </Button>
        </div>
      )}
    </div>
  )
}
