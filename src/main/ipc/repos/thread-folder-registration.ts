import { onAgentsRefreshedOnHost } from '../../preflight/agents-refreshed-on-host'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { supportsBotSessionProject } from '../../../shared/bots/bot-agents'
import { randomUUID } from 'node:crypto'
import type { Store } from '../../persistence/loading-store/store'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  identifyThreadDirectory,
  threadSwitchPending
} from '../../runtime/agent-session/launch/thread-directory'
import { ownsUnsentThread } from '../../runtime/agent-session/records/thread-retirement'
import { threadWindowMatches } from '../../runtime/rpc/methods/structured-sessions/creation/thread-window-matches'
import { empty } from '../../runtime/rpc/methods/structured-sessions/creation/thread-answer'
import {
  localThreadPath,
  probeThreadFolder,
  threadFolderSnapshot,
  checkThreadFolderVersion
} from './thread-folder-catalog'
import type { addLocalRepoFromPath } from './local-repo-registration'

type Register = (
  path: string,
  kind: 'folder' | 'git',
  displayName: undefined,
  beforeRegister: () => Promise<() => void>
) => ReturnType<typeof addLocalRepoFromPath>
// 注册令牌只允许原窗口、原未发送会话及确认时的同一目录和项目类型使用一次。
export function threadFolderRegistration(
  store: Store,
  runtime: OrcaRuntimeService | undefined,
  register: Register
) {
  const confirmations = new Map<number, { token: string; identity: string; expires: number }>()
  return async (
    sender: number,
    args:
      | {
          purpose: 'bot-side-chat'
          botId: string
          workspaceId: string
          menu: string
          agent?: 'claude' | 'codex'
          path: string
          confirmation?: string
        }
      | { path: string; sessionId: string; confirmation?: string },
    senderCurrent: () => string | undefined = () => undefined
  ) => {
    const { path, confirmation } = args
    const bot = 'purpose' in args && args.purpose === 'bot-side-chat' ? args : null
    const sessionId = 'sessionId' in args ? args.sessionId : ''
    const pending = confirmations.get(sender)
    confirmations.delete(sender)
    const host = getStructuredAgentSessionHost()
    const record = bot ? undefined : host?.deps.store.getRecord(sessionId)
    const owner = record?.threadOrigin
    if (
      !runtime ||
      (!bot &&
        (!host || !owner || !owner.connectionId.startsWith(`desktop-renderer:${sender}:`))) ||
      !localThreadPath(path)
    ) {
      throw new Error('thread_folder_unavailable')
    }
    const profile = runtime.botProjectProfile?.()
    const windowKey = bot && senderCurrent()
    const generation = bot && runtime.threadWindowGeneration(bot.workspaceId)
    const exclusive = bot ? undefined : await runtime.desktopDraftGuard?.()
    const checkAgent = async () => {
      if (!bot || !confirmation) {
        return
      }
      if (
        !bot.agent ||
        !supportsBotSessionProject(bot.agent) ||
        !(await (
          await import('../../runtime/rpc/methods/bots-agent-choices')
        ).hostOffersNewChatAgent(runtime, bot.agent))
      ) {
        throw new Error('bot_project_denied')
      }
    }
    const check = () => {
      if (bot) {
        const current = runtime.bots.list().find((item) => item.id === bot.botId)
        if (
          !profile ||
          !bot.menu ||
          !windowKey ||
          !generation ||
          senderCurrent() !== windowKey ||
          runtime.threadWindowGeneration(bot.workspaceId) !== generation ||
          runtime.windowOwnership.activeWorkspaceOf(windowKey)?.workspaceKey !== bot.workspaceId ||
          !runtime.bots.enabled() ||
          !current ||
          current.paused ||
          runtime.botProjectProfile() !== profile ||
          folderWorkspaceKey(current.folderWorkspaceId) !== bot.workspaceId
        ) {
          throw new Error('bot_project_denied')
        }
        return
      }
      if (!host || !owner) {
        throw new Error('thread_folder_stale')
      }
      const current = host.deps.store.getRecord(sessionId)
      if (
        !exclusive?.() ||
        threadSwitchPending(sessionId) ||
        !ownsUnsentThread(current, host.getSessionTabId(sessionId), owner) ||
        current.threadOrigin.generation !== owner.generation ||
        !threadWindowMatches(runtime, current, true)
      ) {
        throw new Error('thread_folder_stale')
      }
    }
    const resolve = async () => {
      check()
      const dir = await identifyThreadDirectory(path)
      const groups = () =>
        runtime
          .getExistingOrchestrationDb()
          ?.listBotGroups(true)
          .map((group) => group.folderWorkspaceId) ?? []
      const match = await probeThreadFolder(store, dir.real, groups())
      if (!bot && (!host || !(await empty(host, sessionId)))) {
        throw new Error('thread_has_input')
      }
      const current = await identifyThreadDirectory(path)
      if (JSON.stringify(current) !== JSON.stringify(dir)) {
        throw new Error('thread_folder_changed')
      }
      const verify = () => {
        check()
        checkThreadFolderVersion(match.generation, threadFolderSnapshot(store, groups()).generation)
      }
      return {
        verify,
        dir,
        realPath: dir.real,
        match,
        identity: JSON.stringify([
          bot
            ? [profile, windowKey, generation, bot.botId, bot.workspaceId, bot.menu]
            : [sessionId, owner?.generation],
          dir,
          match
        ])
      }
    }
    const { realPath, match, identity, verify, dir } = await resolve()
    verify()
    if (
      confirmation &&
      (!pending ||
        pending.token !== confirmation ||
        pending.expires < Date.now() ||
        pending.identity !== identity)
    ) {
      throw new Error('thread_folder_changed')
    }
    if (match.workspaceId) {
      return { realPath, repoId: match.repoId, workspaceId: match.workspaceId }
    }
    if (!confirmation) {
      const token = randomUUID()
      confirmations.set(sender, { token, identity, expires: Date.now() + 300000 })
      return { realPath, confirmation: token, kind: match.kind }
    }
    // Home 读锁跨过最后一次异步目录探测和同步项目登记，避免确认弹窗期间更换宿主。
    const acquire = async () => {
      if (!bot) {
        return
      }
      check()
      await checkAgent()
      const { botHomeFolder, generatedBotHomeFiles } = await import('../../bots/bot-home')
      const { readBotHomeInstructions } = await import('../../bots/bot-home-instruction-access')
      const current = runtime.bots.list().find((item) => item.id === bot.botId)
      if (!current) {
        throw new Error('bot_project_denied')
      }
      return readBotHomeInstructions(botHomeFolder(current), generatedBotHomeFiles(current))
    }
    const release: (() => void)[] = []
    let stale = false
    let confirmed = !bot
    try {
      if (bot) {
        const invalidate = () => {
          stale = true
        }
        release.push(onAgentsRefreshedOnHost(invalidate), store.onSettingsChanged(invalidate))
        // 同一代可用性必须覆盖最后的目录解析及同步写入。移除后重新安装也须重新确认。
        release.push(
          runtime.subscribeStructuredAgentAvailability((rows) => {
            const agent = rows.find((row) => row.agent === bot.agent)
            if (
              !agent ||
              agent.state !== 'available' ||
              agent.chatProgram === 'missing' ||
              agent.chatProgram === 'installable'
            ) {
              invalidate()
            } else {
              confirmed = true
            }
          })
        )
      }
      const lease = await acquire()
      const result = await register(realPath, match.kind, undefined, async () => {
        if (lease) {
          await checkAgent()
          await lease.verify()
        }
        const latest = await resolve()
        checkThreadFolderVersion(identity, latest.identity)
        return () => {
          latest.verify()
          if (!confirmed || stale) {
            throw new Error('bot_project_denied')
          }
        }
      }).finally(() => lease?.release())
      if ('error' in result) {
        throw new Error(result.error)
      }
      const published = await resolve()
      published.verify()
      if (
        result.alreadyExisted ||
        published.match.repoId !== result.repo.id ||
        !published.match.workspaceId ||
        published.match.kind !== match.kind ||
        JSON.stringify(published.dir) !== JSON.stringify(dir)
      ) {
        throw new Error('thread_folder_changed')
      }
      return { realPath, repoId: result.repo.id, workspaceId: published.match.workspaceId }
    } finally {
      for (const stop of release) {
        stop()
      }
    }
  }
}
