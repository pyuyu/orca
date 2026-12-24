import type { TurnProof } from '../external-conversations/external-conversation-turn-proof'
import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { publicAutomation, publicBotChat } from '../bots/bot-session-project-access'
// The bot automations a message its bot answers also matches: run in that turn, not on their own.
import type { Automation } from '../../shared/automations/automation-definition'
import type { AutomationRunEvent } from '../../shared/automation-event-triggers'
import type { Bot } from '../../shared/bot-types'
import type { ConnectorTurnAutomation } from '../../shared/connector-trigger-event-contract'
import type { EventInTurn } from '../automations/automation-trigger-runs'
import { triggerRunEvent } from './connector-triggers'

export type TurnAutomations = {
  /** What the agent reads after the message: each automation's name and instructions. */
  proof?: (recipient: string) => TurnProof
  valid?: (recipient?: string | null) => boolean
  persist?: () => Promise<void>
  note: string
  /** Once the turn took the message: a run in each automation's history, handled in this chat. */
  record: (
    chat: EventInTurn['inTurn'],
    proof?: TurnProof,
    linked?: () => string | undefined
  ) => Promise<void | boolean>
}

/**
 * Null when none is still this machine's to run, so the turn goes on as a plain message. `takes` is
 * what a run of its own would check first: the automation is on, made before the event, still has the
 * rule, and hasn't run the event.
 */
export function turnAutomations(
  automations: readonly Pick<Automation, 'id' | 'name' | 'prompt' | 'bot' | 'on'>[],
  bots: readonly Pick<Bot, 'id'>[],
  entries: readonly ConnectorTurnAutomation[],
  deps: {
    pause?: (automationId: string, source: string | undefined) => Promise<unknown>
    takes: (automationId: string, event: AutomationRunEvent, source: string | undefined) => boolean
    run: (automationId: string, event: AutomationRunEvent, inTurn: EventInTurn) => Promise<unknown>
  }
): TurnAutomations | null {
  const paused = new Map<string, Promise<unknown>>()
  // 记录原始来源，暂停不会将显式支线改写为普通 Home。
  const pause = (id: string, source: string | undefined) => {
    if (deps.pause && !paused.has(id)) {
      paused.set(id, deps.pause(id, source))
    }
  }
  const persist = async () => {
    await Promise.all(paused.values())
  }
  const root = createChatOrcaSessionIdResolver()
  const taken = entries.flatMap((entry) => {
    const automation = automations.find((row) => row.id === entry.automationId)
    const event = triggerRunEvent(automations, bots, entry)
    if (!automation || !event) {
      return []
    }
    const source = automation.bot?.chat?.sessionId
    if (!publicAutomation(automation)) {
      pause(automation.id, source)
      return []
    }
    const identity = {
      automationId: automation.id,
      botId: entry.botId,
      triggerId: event.triggerId,
      key: event.key,
      source: source ?? null,
      sourceRoot: source ? root(source) : null
    }
    return deps.takes(automation.id, event, source) ? [{ automation, event, source, identity }] : []
  })
  if (!taken.length && !paused.size) {
    return null
  }
  const named = [...new Map(taken.map(({ automation }) => [automation.id, automation])).values()]
  let deliveredTo: string | undefined
  const valid = (recipient?: string | null) => {
    let allowed = true
    for (const { automation, event, source } of taken) {
      if (
        (recipient !== undefined &&
          (!recipient ||
            !publicBotChat(recipient) ||
            (deliveredTo && deliveredTo !== recipient))) ||
        automation.bot?.chat?.sessionId !== source ||
        !publicAutomation(automation)
      ) {
        pause(automation.id, source)
        allowed = false
      } else if (!deps.takes(automation.id, event, source)) {
        allowed = false
      }
    }
    if (allowed && recipient) {
      deliveredTo = recipient
    }
    return allowed
  }
  return {
    proof: (recipient) => ({
      recipient,
      root: root(recipient),
      entries: taken.map((row) => row.identity)
    }),
    valid,
    persist,
    note: named.length ? turnAutomationsNote(named) : '',
    record: async (chat, proof, linked) => {
      await persist()
      // 重放只承认接收时真正拼入的任务及原始两端，不把相同事件下新出现的任务补记到另一聊天。
      if (!proof) {
        return false
      }
      const matches = () =>
        !!chat &&
        proof.recipient === chat.sessionId &&
        (!linked || linked() === proof.recipient) &&
        proof.root === createChatOrcaSessionIdResolver()(chat.sessionId)
      if (!matches()) {
        return false
      }
      if (!taken.length || !valid(chat?.sessionId ?? null)) {
        await persist()
        return false
      }
      let handled = true
      for (const { automation, event, source, identity } of taken) {
        if (
          !matches() ||
          !proof.entries.some(
            (item) =>
              item.automationId === identity.automationId &&
              item.key === identity.key &&
              item.triggerId === identity.triggerId &&
              item.botId === identity.botId &&
              item.source === identity.source &&
              item.sourceRoot === identity.sourceRoot
          ) ||
          (source && createChatOrcaSessionIdResolver()(source) !== identity.sourceRoot)
        ) {
          handled = false
          continue
        }
        if (!publicAutomation(automation) || !chat || !publicBotChat(chat.sessionId)) {
          pause(automation.id, source)
          handled = false
          continue
        }
        const result = await deps.run(automation.id, event, {
          inTurn: chat,
          source,
          stillLinked: () =>
            matches() &&
            (!source || createChatOrcaSessionIdResolver()(source) === identity.sourceRoot)
        })
        if (!result) {
          if (!publicAutomation(automation) || !publicBotChat(chat.sessionId)) {
            pause(automation.id, source)
          }
          handled = false
        }
      }
      await persist()
      return handled
    }
  }
}

function turnAutomationsNote(automations: readonly Pick<Automation, 'name' | 'prompt'>[]): string {
  const each = automations.map(
    ({ name, prompt }) => `This message also matches your automation "${name}":\n${prompt.trim()}`
  )
  return [
    ...each,
    'Do what each one asks as part of this turn, and answer once, covering the message and them.'
  ].join('\n\n')
}

// 保留原聊天和未结任务，状态落盘后仅允许用户显式恢复。
export async function pauseTurnAutomation(
  runtime: Pick<OrcaRuntimeService, 'updateAutomation'>,
  store: { listAutomations(): readonly Automation[] },
  id: string,
  source: string | undefined
) {
  const row = store.listAutomations().find((item) => item.id === id)
  if (row?.enabled && row.bot?.chat?.sessionId === source) {
    await runtime.updateAutomation(id, { enabled: false }, { unchangedSince: row })
  }
}
