import type {
  ConnectorConversation,
  ConnectorDeliveryResult
} from '../../shared/connectors/connector-cloud-contract'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import type { TurnAutomations } from './connector-turn-automations'

export async function recordedInTurn(
  seam: Pick<ExternalConversationSeam, 'receipts' | 'linkedChat'>,
  key: ConnectorConversation,
  deliveryId: string,
  done: Promise<ConnectorDeliveryResult>,
  automations: () => TurnAutomations | null
): Promise<ConnectorDeliveryResult> {
  const result = await done
  if (result.outcome !== 'accepted' || result.muted || result.inTurn) {
    return result
  }
  try {
    const inTurn = automations()
    if (!inTurn) {
      return result
    }
    const proof = seam.receipts.turnProof(key, deliveryId)
    if (!proof) {
      await inTurn.persist?.()
      return result
    }
    if (
      (await inTurn.record(seam.linkedChat(key), proof, () => seam.linkedChat(key)?.sessionId)) ===
      false
    ) {
      return result
    }
  } catch (error) {
    console.warn('[connectors] could not record the automations a turn ran', error)
    return result
  }
  return { ...result, inTurn: true }
}

// 持久暂停失证的来源后再交给连接器，已绑定的聊天同时核验接收者。
export async function checkTurn(turn: TurnAutomations, recipient?: () => string | null) {
  await turn.persist?.()
  if (turn.valid?.(recipient?.()) === false) {
    await turn.persist?.()
    throw new Error('bot_project_delivery_held')
  }
}
