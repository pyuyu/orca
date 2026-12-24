import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { showBotSessionTab } from './bot-session-tab-show'
import { OWNER_ACTS_FOR } from '../../shared/bots/bot-acts-for'
import { supportsBotSessionProject } from '../../shared/bots/bot-agents'
import type { Bot } from '../../shared/bot-types'
import type { ExplicitBotSessionStart } from '../../shared/rpc-contract/bots-params'
import type { RpcContext } from '../runtime/rpc/core'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'
import { requireStructuredHost, startBotSession, botOnAgent } from './bot-chat-session'
import { botHomeFolder, generatedBotHomeFiles } from './bot-home'
import { readBotHomeInstructions } from './bot-home-instruction-access'
import { projectPrincipal, installProjectHost, projectState } from './bot-session-project-access'
import { resolveProjectContext } from './bot-session-project-target'

const pending = new Map<string, Promise<void>>()
// 显式选择只新建，网络重试按原主体与操作查证，不借用其他空聊。
export async function startProjectChat(ctx: RpcContext, bot: Bot, input: ExplicitBotSessionStart) {
  const { runtime } = ctx
  const ownsWorkspace = () =>
    ctx.caller?.kind === 'paired-device' ||
    (ctx.windowKey &&
      runtime.windowOwnership.activeWorkspaceOf(ctx.windowKey)?.workspaceKey ===
        folderWorkspaceKey(bot.folderWorkspaceId))
  const profile = runtime.botProjectProfile(),
    principal = projectPrincipal(ctx)
  if (
    !profile ||
    !ownsWorkspace() ||
    !principal ||
    !supportsBotSessionProject(bot.agent) ||
    bot.agent !== input.agent
  ) {
    throw new Error('bot_project_denied')
  }
  installProjectHost(runtime)
  return runKeyedSerializedOperation(
    pending,
    JSON.stringify([profile, principal, input.projectRequestId]),
    async () => {
      const current = runtime.bots.list().find((item) => item.id === bot.id)
      if (!current) {
        throw new Error('bot_not_found')
      }
      const lease = await readBotHomeInstructions(
        botHomeFolder(current),
        generatedBotHomeFiles(current)
      )
      try {
        const host = await requireStructuredHost(runtime)
        const { digest, resolvedProject } = await resolveProjectContext(
          runtime,
          input.projectTarget
        )
        await lease.verify()
        if (
          !ownsWorkspace() ||
          projectPrincipal(ctx) !== principal ||
          runtime.botProjectProfile() !== profile
        ) {
          throw new Error('bot_project_denied')
        }
        const root = await runtime.writeProjectState({
          kind: 'reserve',
          profile,
          principal,
          input,
          resolvedProject,
          digest
        })
        const { operation, ready } = projectState(runtime, root)
        if (
          !ownsWorkspace() ||
          projectPrincipal(ctx) !== principal ||
          runtime.botProjectProfile() !== profile
        ) {
          throw new Error('bot_project_denied')
        }
        const existing = host.deps.store.getRecord(root)
        if (!existing && !ready) {
          await startBotSession(runtime, botOnAgent(current, input.agent), {
            sessionId: root,
            projectOperationId: operation,
            actsFor: { actsFor: [...OWNER_ACTS_FOR] }
          })
        }
        await lease.verify()
        const currentTarget = await resolveProjectContext(runtime, input.projectTarget)
        const state = projectState(runtime, root)
        if (
          digest !== currentTarget.digest ||
          state.digest !== digest ||
          state.paused ||
          runtime.botProjectProfile() !== profile
        ) {
          throw new Error('bot_project_target_changed')
        }
        const founded = host.deps.store.getRecord(root)
        if (
          !founded ||
          founded.botProjectRootId !== root ||
          founded.provider !== input.agent ||
          projectPrincipal(ctx) !== principal
        ) {
          throw new Error('bot_project_unconfirmed')
        }
        await runtime.writeProjectState({ kind: 'ready', root, operation })
        const committed = projectState(runtime, root)
        if (
          !committed.ready ||
          committed.paused ||
          committed.digest !== digest ||
          runtime.botProjectProfile() !== profile ||
          projectPrincipal(ctx) !== principal
        ) {
          throw new Error('bot_project_unconfirmed')
        }
        await showBotSessionTab(runtime, bot, root)
        return { sessionId: root }
      } finally {
        await lease.release()
      }
    }
  )
}
