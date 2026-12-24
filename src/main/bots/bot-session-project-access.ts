import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import {
  projectAddress,
  projectReferences,
  projectChatPrefix
} from '../../shared/bots/bot-project-address'
export { projectAddress, projectReferences }
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { RpcContext } from '../runtime/rpc/core'
import { activeProjectPrincipal, projectPrincipal } from './bot-project-readers'
export { projectPrincipal }
import { supportsBotSessionProject } from '../../shared/bots/bot-agents'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { parseProjectRoot } from './bot-project-authority'
import {
  listBotConversationActsFor,
  privateHistoryRoots
} from '../runtime/orchestration/db/bot-requests/bot-conversation-acts-for-store'
import {
  invalidateProjectAdmission,
  installProjectRevocation,
  trackProjectScope,
  deviceRevoked
} from '../runtime/agent-session/launch/thread-directory-generation'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'

type RecordRef = Pick<
  AgentSessionRecord,
  'botProjectRootId' | 'sessionId' | 'location' | 'provider'
>
let host: OrcaRuntimeService | undefined
// 宿主只在自己的 profile 内解析根，跨 profile 或缺证据时一律拒绝。
export function installProjectHost(runtime: OrcaRuntimeService) {
  host = runtime
  installProjectRevocation(
    runtime.writeProjectState
      ? (selector) => runtime.writeProjectState({ kind: 'pause', selector })
      : undefined
  )
  // 作用域结束后不再读取已关闭的数据库，也不撤销后安装的宿主。
  return () => {
    if (host === runtime) {
      host = undefined
      installProjectRevocation(undefined)
    }
  }
}

// 从既有的会话归属快照读取授权，避免向主进程暴露写线程连接。
function authority(runtime: Pick<OrcaRuntimeService, 'getOrchestrationDb'>, id: string) {
  let row: Record<string, unknown> | undefined
  listBotConversationActsFor.call(runtime.getOrchestrationDb(), [id], (value) => {
    row = value
  })
  return row
}

// 只接受同一个根的完整证据。
export function projectState(runtime: OrcaRuntimeService, root: string) {
  const state = parseProjectRoot(authority(runtime, root), root)
  const target = state.target
  if (!activeProjectPrincipal(runtime, state.principal)) {
    state.paused = true
  }
  if (
    trackProjectScope({
      root,
      profile: state.profile,
      principal: state.principal,
      projectId: state.resolvedProject ?? (target.kind === 'none' ? undefined : target.projectId),
      workspaceId: target.kind === 'workspace' ? target.workspaceId : undefined
    }) ||
    deviceRevoked(state.principal)
  ) {
    state.paused = true
  }
  return state
}

// 后台处理仅接受有可靠来源的普通根，显式 none 同样私有。
export function publicBotChat(id: string | undefined) {
  if (!id || projectAddress(id)) {
    return false
  }
  // 独立域只有普通会话，实际宿主在构造时安装，缺少持久来源则不能自动派发。
  if (!host) {
    return true
  }
  try {
    const root = createChatOrcaSessionIdResolver()(id)
    if (projectAddress(root)) {
      return false
    }
    const row = authority(host, root)
    return row?.project_target_json === null && row.root === null
  } catch {
    return false
  }
}

// 房间寄入旧版已关闭聊天的外部来信没有历史归属行。仅在库可读且根确实未登记时允许其回到 Home。
export function unregisteredRoomRecipient(
  runtime: Pick<OrcaRuntimeService, 'getOrchestrationDb'>,
  id: string
) {
  try {
    return !projectAddress(id) && authority(runtime, id) === undefined
  } catch {
    return false
  }
}

// 闭合根、工作区与提供方身份，权限失效后持久阻止下一次投递。
export async function checkedProject(record: RecordRef, agent = record.provider) {
  const root = record.botProjectRootId
  if (!root && !projectAddress(record.sessionId)) {
    return null
  }
  const runtime = host
  if (
    !runtime ||
    !root ||
    root !== record.sessionId ||
    !root.startsWith(projectChatPrefix) ||
    !supportsBotSessionProject(agent)
  ) {
    throw new Error('bot_project_session_invalid')
  }
  try {
    const state = projectState(runtime, root)
    if (state.paused || !state.ready || state.profile !== runtime.botProjectProfile()) {
      throw new Error('bot_project_paused')
    }
    const bot = runtime.bots.list().find((item) => item.id === state.botId)
    if (
      !bot ||
      folderWorkspaceKey(bot.folderWorkspaceId) !== record.location.workspaceId ||
      record.location.executionHostId !== 'local'
    ) {
      throw new Error('bot_project_owner_changed')
    }
    const { resolveProjectContext } = await import('./bot-session-project-target')
    const context = await resolveProjectContext(runtime, state.target)
    if (
      context.digest !== state.digest ||
      host !== runtime ||
      runtime.botProjectProfile() !== state.profile ||
      projectState(runtime, root).paused
    ) {
      throw new Error('bot_project_changed')
    }
    return { bot, ...context }
  } catch (error) {
    if (!(error instanceof Error && error.message === 'bot_project_paused')) {
      await invalidateProjectAdmission({ root })
    }
    throw error
  }
}

// 进程读取 Home 文件的整个生命期均持有同一份许可。
export async function holdProjectHome(
  record: RecordRef | null | undefined,
  id: string,
  agent: string,
  cwd?: string
) {
  if (!record) {
    if (projectAddress(id)) {
      throw new Error('bot_project_session_invalid')
    }
    return
  }
  const decision = await checkedProject(record, agent)
  if (!decision) {
    return
  }
  const { botHomeFolder, generatedBotHomeFiles } = await import('./bot-home')
  const { readBotHomeInstructions } = await import('./bot-home-instruction-access')
  const folder = botHomeFolder(decision.bot)
  if (cwd && cwd !== folder) {
    throw new Error('bot_project_owner_changed')
  }
  return readBotHomeInstructions(folder, generatedBotHomeFiles(decision.bot))
}

// 自动化的正文和结案只允许经过已确认的普通会话。
export function publicAutomation(task: { bot?: { chat?: { sessionId: string } } }) {
  const id = task.bot?.chat?.sessionId
  return !id || isBotGroupMemberSession(id) || publicBotChat(id)
}

// 仅确认原主体可见的根，失效时隐藏全部标签和活动状态。
export function visibleProject(id: string, owner: string | false | null) {
  if (!projectAddress(id)) {
    return true
  }
  if (!owner || !host || deviceRevoked(owner)) {
    return false
  }
  try {
    const [root] = projectReferences(id)
    if (!root) {
      return false
    }
    const state = projectState(host, root)
    if (
      !state.ready ||
      owner !== state.principal ||
      state.paused ||
      state.profile !== host.botProjectProfile() ||
      !host.bots.list().some((bot) => bot.id === state.botId)
    ) {
      return false
    }
    const { target } = state
    if (target.kind === 'none') {
      return true
    }
    const store = host.requireStore()
    if (target.projectId && !store.getProjects?.().some((row) => row.id === target.projectId)) {
      return false
    }
    if (target.kind === 'project') {
      return !!store
        .getProjectHostSetups?.()
        .some(
          (row) =>
            row.projectId === target.projectId &&
            row.hostId === 'local' &&
            row.setupState === 'ready'
        )
    }
    if (target.workspaceId.startsWith('folder:')) {
      return !!store
        .getFolderWorkspaces?.()
        .some(
          (row) =>
            folderWorkspaceKey(row.id) === target.workspaceId && !row.isArchived && !row.botOwner
        )
    }
    const meta = store.getWorktreeMeta(target.workspaceId)
    return (
      !!meta &&
      !meta.isArchived &&
      !meta?.botOwner &&
      (!target.instanceId || target.instanceId === meta?.instanceId)
    )
  } catch {
    return false
  }
}

// 明确拒绝跨聊天复制和无法保留根身份的旧变更。
export async function admitProjectReferences(ctx: RpcContext, method: string, roots: Set<string>) {
  const principal = projectPrincipal(ctx)
  if (!principal || /fork|adopt|share|automation/i.test(method)) {
    return false
  }
  const { readAgentSessionRecordStore } =
    await import('../runtime/orchestration/addressing/session-lineage/structured-session-lineage')
  for (const root of roots) {
    const record = readAgentSessionRecordStore()?.getRecord(root)
    if (!record || !(await checkedProject(record)) || !visibleProject(root, principal)) {
      return false
    }
  }
  return projectPrincipal(ctx) === principal
}

// 不能证明来源时保留任务。
export function requirePublicBotChat(id: string) {
  if (!publicBotChat(id)) {
    throw new Error('bot_project_delivery_held')
  }
}

// Codex 恢复沿用首次写入的指令，必须持有相同的根、清空边界、摘要及线程凭据。
export async function codexProjectContext(record: AgentSessionRecord, handle: string | null) {
  if (!record.botProjectRootId) {
    return
  }
  const runtime = host
  const context = await checkedProject(record)
  if (!runtime || !context) {
    throw new Error('bot_project_session_invalid')
  }
  const binding = {
    kind: 'codex',
    root: record.botProjectRootId,
    boundary: record.providerContextBoundary?.operationId ?? 'initial',
    digest: context.digest
  } as const
  await runtime.writeProjectState({ ...binding, action: 'open', handle })
  return async (opened: string) => {
    if (handle !== null && handle !== opened) {
      throw new Error('bot_project_handle_unconfirmed')
    }
    await checkedProject(record)
    if (handle === null) {
      await runtime.writeProjectState({ ...binding, action: 'bind', handle: opened })
    }
  }
}

// 在 Claude 可能写出第一条原生历史前持久绑定，旧端也不能将其当成独立 CLI 记录。
export async function rememberClaudeProjectHistory(root: string, handle: string) {
  if (!host || !projectAddress(root) || !handle) {
    throw new Error('bot_project_history_unavailable')
  }
  await host.writeProjectState({ kind: 'claude-history', root, handle })
}

// 复用仅供回执读取的连接，不在历史列表请求里启动后台维护。
export function projectHistoryFor(ids: string[]) {
  if (!host) {
    throw new Error('bot_project_history_unavailable')
  }
  const db = host.getOrchestrationDbForReceipts?.() ?? host.getOrchestrationDb()
  return privateHistoryRoots.call(db, ids)
}
