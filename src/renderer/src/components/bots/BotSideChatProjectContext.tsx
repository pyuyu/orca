import { pendingProjectStart } from './bot-project-pending'
import { pairedBotHostStatus } from '@/lib/bot-host-capability'
import { readRuntimeStatuses } from '@/store/slices/runtime-status/views/runtime-status-owner'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { useState, useRef, useSyncExternalStore, useContext, useMemo, useEffect } from 'react'
import { ChevronRight, Folder } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useAppStore } from '@/store'
import { ConfirmationDialogContext } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { useBotHostHas, botHostHas } from '@/lib/bot-host-status'
import { botTarget } from '@/lib/bot-hosts'
import { captureRuntimeTargetPairing } from '@/runtime/rpc/environment-revisions/runtime-target-pairing'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import {
  readLocalRuntimeCapabilityObservation,
  subscribeLocalRuntimeCapabilityObservation,
  readLocalRuntimeCapabilities
} from '@/runtime/hosts/capabilities/local-runtime-capabilities'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { supportsBotSessionProject } from '../../../../shared/bots/bot-agents'
import { BOT_SESSION_PROJECT_CAPABILITY as capability } from '../../../../shared/bot-runtime-capabilities'
import type { Bot, BotAgent } from '../../../../shared/bot-types'
import type { BotProjectTarget } from '../../../../shared/rpc-contract/bots-params'
import { startAndOpenBotChat } from './bot-session-open'
import { resolveWorkspaceAction } from './workspace-agent-target'
import { folderDialog } from '../tab-bar/create-menu/use-tab-bar-create-menu-shell'

import { ProjectList, type Choice } from './BotSideChatProjectList'
export type StartProjectChat = (agent: BotAgent) => void

// 原生目录窗口造成的失焦不能撤销菜单。取消或失败也要释放标记。
async function whileChoosingFolder(action: () => Promise<void>) {
  if (folderDialog.active) {
    return
  }
  folderDialog.active = true
  try {
    await action()
  } finally {
    folderDialog.active = false
  }
}

// 两个智能体入口共用同一个菜单代次，关闭后选择即失效。
export function useProjectMenu(bot: Bot | null, workspaceId: string) {
  const t = useTranslate()
  const confirm = useContext(ConfirmationDialogContext)
  const projects = useAppStoreKey('projects')
  const profile = useAppStoreKey('activeOrcaProfileId')
  const local = useSyncExternalStore(
    subscribeLocalRuntimeCapabilityObservation,
    readLocalRuntimeCapabilityObservation
  )
  const remote = useBotHostHas(bot?.hostId ?? 'local', capability)
  const capable =
    bot?.hostId === 'local'
      ? local.state === 'known' && local.capabilities.includes(capability)
      : remote
  const remoteId =
    bot && bot.hostId !== 'local'
      ? pairedBotHostStatus(bot.hostId, readRuntimeStatuses())?.runtimeId
      : undefined
  const key = JSON.stringify([profile, bot?.id, bot?.hostId, workspaceId, capable, remoteId])
  const [state, set] = useState<{ key: string; open: boolean; choice?: Choice }>({
    key,
    open: false
  })
  if (state.key !== key) {
    set({ key, open: false })
  }
  const menu = useMemo(() => ({ key, id: createNonSecureContextUuid() }), [key])
  const live = useRef(menu.id)
  const started = useRef<string | null>(null)
  useEffect(() => {
    live.current = menu.id
    return () => {
      live.current = ''
    }
  }, [menu])
  const active =
    bot &&
    capable &&
    (bot.hostId === 'local' || !!remoteId) &&
    !isWebClientLocation() &&
    workspaceId === folderWorkspaceKey(bot.folderWorkspaceId) &&
    resolveWorkspaceAction(bot, workspaceId).isOwnWorkspace
  const pair = useMemo(
    () => (active && bot ? captureRuntimeTargetPairing(botTarget(bot)) : null),
    [active, bot]
  )
  if (!bot || !active || !pair) {
    return null
  }
  const none = t('bots.sideChatProject.none', 'No project')
  const label = t('bots.sideChatProject.label', 'Project context')
  const fallback = bot.projectId
    ? (projects.find((p) => p.id === bot.projectId)?.displayName ??
      t('bots.sideChatProject.loading', 'Loading project…'))
    : none
  const unavailable = () =>
    toast.error(
      t('bots.sideChatProject.unavailable', 'Project context is unavailable. Select it again.')
    )
  const select = (choice?: Choice) => {
    if (live.current === menu.id) {
      set({ key, open: false, choice })
    }
  }
  const check = () => {
    pair.assertCurrent()
    const app = useAppStore.getState()
    if (
      app.activeOrcaProfileId !== profile ||
      (remoteId !== undefined &&
        pairedBotHostStatus(bot.hostId, readRuntimeStatuses())?.runtimeId !== remoteId) ||
      app.activeWorktreeId !== workspaceId ||
      !resolveWorkspaceAction(bot, workspaceId).isOwnWorkspace ||
      !(bot.hostId === 'local'
        ? readLocalRuntimeCapabilities().includes(capability)
        : botHostHas(bot.hostId, capability))
    ) {
      throw new Error('bot_project_unavailable')
    }
  }
  const folderArgs = {
    purpose: 'bot-side-chat' as const,
    botId: bot.id,
    workspaceId,
    menu: menu.id
  }
  const choose = () =>
    whileChoosingFolder(async () => {
      const path = await window.api.repos.pickFolder()
      if (!path || live.current !== menu.id) {
        return
      }
      check()
      const result = await window.api.repos.threadFolder?.({ ...folderArgs, path })
      if (!result) {
        throw new Error('bot_project_unavailable')
      }
      const name = result.realPath.split(/[\\/]/).pop() || result.realPath
      if (result.workspaceId) {
        select({ label: name, target: { kind: 'workspace', workspaceId: result.workspaceId } })
      } else if (result.confirmation && result.kind) {
        select({ label: name, path, token: result.confirmation, kind: result.kind })
      } else {
        unavailable()
      }
    }).catch(unavailable)
  const { choice } = state
  const start = async (agent: BotAgent) => {
    if (!choice || started.current === menu.id || !supportsBotSessionProject(agent)) {
      return
    }
    started.current = menu.id
    check()
    let projectTarget: BotProjectTarget
    if ('path' in choice) {
      if (
        !confirm ||
        !(await confirm({
          title: t('threads.addFolder', 'Add this folder to Projects?'),
          description: t(
            'bots.sideChatProject.confirm',
            'Add {{path}} ({{kind}}) to Projects and use it for this side chat?',
            { path: choice.path, kind: choice.kind }
          ),
          confirmLabel: t('bots.sideChatProject.start', 'Add and start chat'),
          initialFocus: 'cancel'
        }))
      ) {
        return
      }
      check()
      const added = await window.api.repos.threadFolder?.({
        ...folderArgs,
        path: choice.path,
        confirmation: choice.token,
        agent
      })
      if (!added?.workspaceId) {
        throw new Error('bot_project_unavailable')
      }
      projectTarget = { kind: 'workspace', workspaceId: added.workspaceId }
    } else {
      projectTarget = choice.target
    }
    check()
    const pending = await pendingProjectStart(
      JSON.stringify([profile, bot.hostId, pair.revision, bot.id, agent, projectTarget])
    )
    check()
    const payload = {
      botId: bot.id,
      agent,
      projectTarget,
      projectRequestId: pending.id
    }
    const retry = () =>
      startAndOpenBotChat(
        bot,
        async () => {
          check()
          const response = await callRuntimeRpc<{ sessionId: string }>(
            pair.target,
            'bots.session.start',
            payload,
            {
              expectedEnvironmentPairingRevision: pair.revision,
              expectedEnvironmentRuntimeId: remoteId,
              beforeSend: check,
              paramsForStatus: (status) => {
                if (
                  pair.target.kind === 'environment' &&
                  !status?.capabilities?.includes(capability)
                ) {
                  throw new Error('bot_project_unavailable')
                }
                return payload
              }
            }
          )
          await pending.finish()
          check()
          return response.sessionId
        },
        () =>
          toast.error(
            t(
              'bots.sideChatProject.unavailable',
              'Project context is unavailable. Select it again.'
            ),
            { action: { label: t('common.retry', 'Retry'), onClick: retry } }
          )
      )
    if (pending.resumed) {
      toast(
        t(
          'bots.sideChatProject.retryPending',
          'A previous start was not confirmed. Retry it or dismiss it before starting another chat.'
        ),
        {
          action: { label: t('common.retry', 'Retry'), onClick: retry },
          cancel: {
            label: t('bots.sideChatProject.dismiss', 'Dismiss'),
            onClick: () => void pending.finish().catch(unavailable)
          }
        }
      )
      return
    }
    retry()
  }
  return {
    start: choice ? (agent: BotAgent) => void start(agent).catch(unavailable) : undefined,
    picker: state.open ? (
      <ProjectList
        bot={bot}
        label={label}
        fallback={fallback}
        none={none}
        choose={
          bot.hostId === 'local' && window.api?.repos?.threadFolder
            ? () => void choose()
            : undefined
        }
        select={select}
        back={() => set({ ...state, open: false })}
      />
    ) : null,
    row: (
      <DropdownMenuItem
        variant="create"
        title={t(
          'bots.sideChatProject.hint',
          'Only changes instructions and folder guidance for this side chat. Bot settings and tools stay the same.'
        )}
        onSelect={(event) => {
          event.preventDefault()
          set({ ...state, open: true })
        }}
      >
        <Folder className="size-4" />
        <span className="shrink-0">{label}</span>
        <span className="ml-auto truncate text-muted-foreground">{choice?.label ?? fallback}</span>
        <ChevronRight className="size-3.5" />
      </DropdownMenuItem>
    )
  }
}
