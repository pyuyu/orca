import {
  projectHistoryFor,
  projectAddress,
  visibleProject
} from '../../bots/bot-session-project-access'
import type { AiVaultSearchResponse } from '../../../shared/ai-vault/search/ai-vault-search-types'
import { isOrcaJournalSessionPath } from '../../../shared/ai-vault/session-display/orca-journal-session-path'
import {
  redactForTransport,
  type SessionSearchTransport
} from '../../../shared/ai-vault/search/ai-vault-search-transport'
import * as History from './history-row-ownership-lookup'

/** Drop unverified Orca journal hits and apply transport redaction when ownership projection cannot run. */
export function finalizeUnprojectedSearchResponse(
  response: AiVaultSearchResponse,
  transport: SessionSearchTransport = 'ipc'
): AiVaultSearchResponse {
  if (response.kind !== 'results') {
    return response
  }
  const historical = privateHistoryFilter(response.hits)
  const owner = History.historyRowOwnershipLookup()
  return {
    ...response,
    hits: response.hits
      .filter(
        (hit) =>
          historical(hit.sessionId) &&
          !projectAddress(
            owner?.({ agent: hit.agent, sessionId: hit.sessionId, filePath: hit.source.filePath })
              ?.sessionId
          ) &&
          !projectAddress(hit.sessionId) &&
          !projectAddress(hit.structuredSession?.sessionId) &&
          !(hit.source.filePath && isOrcaJournalSessionPath(hit.source.filePath))
      )
      .map((hit) => redactForTransport(hit, transport))
  }
}

// 一次按页读取。缺库或缺少与历史一致的当前归属时不得输出标题、原文或恢复指令。
export function privateHistoryFilter(rows: readonly { sessionId: string }[]) {
  if (!rows.length) {
    return () => true
  }
  try {
    const roots = projectHistoryFor(rows.map((row) => row.sessionId))
    return (id: string, current?: string, reader: string | null = null) => {
      const root = roots.get(id)
      return (
        root === undefined ||
        (projectAddress(root) && root === current && visibleProject(root, reader))
      )
    }
  } catch {
    return () => false
  }
}
