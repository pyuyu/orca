import { loadOrchestrationDbClass } from '../../runtime/orchestration/db/orchestration-db-class'
import {
  finalizeUnprojectedSearchResponse,
  privateHistoryFilter
} from './unprojected-search-response'
import { visibleProject } from '../../bots/bot-session-project-access'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  agentSessionAccountHome,
  isLegacyAgentSessionAccountHome,
  type AgentSessionAccountHome
} from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import { acquiredAgentSessionAccount } from '../../../shared/agent-session/lifecycle/accounts/agent-session-acquired-account'
import { CLAUDE_STRUCTURED_AGENT } from '../../claude/structured/claude-structured-agent-definition'
import { normalizeRuntimePathForComparison } from '../../../shared/file-access/cross-platform-path'
export {
  assertLegacyAiVaultResumeCommandAllowed,
  type ResumeCommandScope,
  type ResumeCommandScopeInput
} from './resume-command-scope'
import { resolveOrcaManagedCodexHomePath } from '../../codex/configuration/homes/codex-home-paths'
import { agentSessionOwnerObservationIsLive } from '../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
import { defaultAgentChatLabel } from '../../../shared/agent-session/conversation-naming/agent-session-chat-label'
import type { AiVaultListResult } from '../../../shared/ai-vault/contracts/ai-vault-types'
import { ownedRowLastTurnPreview } from './owned-history-row-content'
import { mergeCodexPaginatedSessionRows } from '../listing/codex-paginated-session-rows'
import { isCursorAcpSessionRow } from '../../../shared/ai-vault/session-display/cursor-acp-session-path'
import { isOrcaJournalSessionPath } from '../../../shared/ai-vault/session-display/orca-journal-session-path'
import { historyRowFallsBackToChatLabel } from '../../../shared/agent-session/view/structured-chat-row-name'
import type { AiVaultSearchResponse } from '../../../shared/ai-vault/search/ai-vault-search-types'
import type { AiVaultSearchNamedSession } from '../../../shared/ai-vault/search/ai-vault-search-title-match'
import { historyRowsOfChatsNamed } from './structured-chat-name-search'
import {
  redactForTransport,
  type SessionSearchTransport
} from '../../../shared/ai-vault/search/ai-vault-search-transport'
import type { AiVaultPrepareSessionResumeArgs } from '../../../shared/ai-vault/resume/ai-vault-resume-preparation'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import * as History from './history-row-ownership-lookup'
import { ensureStructuredAgentSessionHostUnlessRefused } from '../../runtime/agent-session/installation/structured-agent-session-host-refusal'
import {
  listStructuredProviderSessionOwnership,
  terminalResumeBlocked,
  type StructuredProviderSessionOwnership
} from '../../native-chat/agent-session-wire/host/structured-provider-session-ownership'
import type { StructuredAgentId } from '../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'

/** Hide chat-owned rows from clients unable to open that agent’s chat. */
export type StructuredChatOpener = (agent: StructuredAgentId) => boolean

export const OPENS_EVERY_STRUCTURED_CHAT: StructuredChatOpener = () => true

export function projectStructuredAiVaultSessions(
  result: AiVaultListResult,
  opensChat: StructuredChatOpener,
  // Older clients size Show more by row count alone, so they keep a row per conversation.
  listsChatOnce = true,
  reader: string | null = 'trusted-local:desktop'
): AiVaultListResult {
  const owner = History.historyRowOwnershipLookup()
  const historical = privateHistoryFilter(result.sessions)
  const visible = result.sessions.filter(
    (row) =>
      (historical(row.sessionId) ||
        (row.executionHostId === LOCAL_EXECUTION_HOST_ID &&
          historical(row.sessionId, owner?.(row)?.sessionId, reader))) &&
      visibleProject(row.sessionId, reader) &&
      (!row.structuredSession || visibleProject(row.structuredSession.sessionId, reader))
  )
  const allowed = visible.length === result.sessions.length ? result.sessions : visible
  const listed = listsChatOnce ? mergeCodexPaginatedSessionRows(allowed) : allowed
  const deleted = History.historyRowOfDeletedChat()
  if (!owner) {
    return listed === result.sessions
      ? result
      : {
          ...result,
          sessions: listed,
          hiddenRowCount: (result.hiddenRowCount ?? 0) + result.sessions.length - listed.length
        }
  }
  const rows = listed.flatMap(
    (session): History.HistoryRowWithOwner<(typeof result.sessions)[number]>[] => {
      const local = session.executionHostId === LOCAL_EXECUTION_HOST_ID
      if (local && deleted?.(session)) {
        return []
      }
      const ownership = local ? owner(session) : null
      if (!ownership) {
        // A chat forgotten since the scan: its journal or ACP row no longer opens anywhere.
        return local &&
          (isCursorAcpSessionRow(session) || isOrcaJournalSessionPath(session.filePath))
          ? []
          : [{ row: session, ownership, filePath: session.filePath }]
      }
      if (!visibleProject(ownership.sessionId, local && reader) || !opensChat(ownership.provider)) {
        return []
      }
      const row = {
        ...session,
        ...ownedRow(session.agent, ownership),
        ...(ownership.role === 'head' && isCursorAcpSessionRow(session)
          ? ownedRowLastTurnPreview(session, ownership.sessionId)
          : null)
      }
      return [{ row, ownership, filePath: session.filePath }]
    }
  )
  const sessions = listsChatOnce ? History.oneRowPerChat(rows) : rows.map(({ row }) => row)
  const hidden = result.sessions.length - sessions.length
  if (hidden === 0 && sessions.every((row, index) => row === result.sessions[index])) {
    return result
  }
  return hidden === 0
    ? { ...result, sessions }
    : { ...result, sessions, hiddenRowCount: (result.hiddenRowCount ?? 0) + hidden }
}

export { finalizeUnprojectedSearchResponse }

/** Owned search hits open their chat and omit terminal resume commands, matching history rows. */
export function projectStructuredAiVaultSearchResponse(
  response: AiVaultSearchResponse,
  opensChat: StructuredChatOpener,
  transport: SessionSearchTransport = 'ipc',
  reader: string | null = transport === 'ipc' ? 'trusted-local:desktop' : null
): AiVaultSearchResponse {
  if (response.kind !== 'results') {
    return response
  }
  const owner = History.historyRowOwnershipLookup()
  const deleted = History.historyRowOfDeletedChat()
  if (!owner) {
    return finalizeUnprojectedSearchResponse(response, transport)
  }
  const historical = privateHistoryFilter(response.hits)
  const rows = response.hits.flatMap(
    (hit): History.HistoryRowWithOwner<(typeof response.hits)[number]>[] => {
      if (
        !visibleProject(hit.sessionId, reader) ||
        (hit.structuredSession && !visibleProject(hit.structuredSession.sessionId, reader)) ||
        deleted?.(hit)
      ) {
        return []
      }
      const filePath = hit.source.filePath
      const ownership = owner({ agent: hit.agent, sessionId: hit.sessionId, filePath })
      if (!historical(hit.sessionId, ownership?.sessionId, reader)) {
        return []
      }
      if (!ownership) {
        return filePath && isOrcaJournalSessionPath(filePath)
          ? []
          : [{ row: redactForTransport(hit, transport), ownership, filePath }]
      }
      if (!visibleProject(ownership.sessionId, reader) || !opensChat(ownership.provider)) {
        return []
      }
      const { resumeCommand: _resumeCommand, ...owned } = hit
      const row = redactForTransport({ ...owned, ...ownedRow(hit.agent, ownership) }, transport)
      return [{ row, ownership, filePath }]
    }
  )
  // A chat listed for its name keeps the snippet another of its conversations matched with.
  const evidence = new Map<string, (typeof response.hits)[number]['evidence']>()
  for (const { row, ownership } of rows) {
    if (ownership && row.evidence && !evidence.has(ownership.sessionId)) {
      evidence.set(ownership.sessionId, row.evidence)
    }
  }
  return {
    ...response,
    hits: History.oneRowPerChat(rows).map((hit) =>
      hit.evidence === null && hit.structuredSession
        ? { ...hit, evidence: evidence.get(hit.structuredSession.sessionId) ?? null }
        : hit
    )
  }
}

/** Keep search available when the chat host cannot install; return hits without ownership metadata. */
export async function searchWithStructuredOwners(
  /** Given this host's chats whose name matches the query: the index cannot see chat names. */
  search: (chatNamed: AiVaultSearchNamedSession[]) => Promise<AiVaultSearchResponse>,
  options: {
    /** The query whose words chat names are matched against; absent when the caller matches names itself. */
    query?: string
    ensureHost?: (() => Promise<unknown>) | undefined
    opensChat: StructuredChatOpener
    transport?: SessionSearchTransport
    reader?: () => string | null
  }
): Promise<AiVaultSearchResponse> {
  await loadOrchestrationDbClass()
  const { ensureHost } = options
  // Chat names are read from the host, so the search starts once it is known to be there.
  const hostReady = ensureHost
    ? await ensureStructuredAgentSessionHostUnlessRefused(ensureHost).then(
        () => true,
        (error: unknown) => {
          console.warn('[ai-vault-search] returning hits without native chat owners', error)
          return false
        }
      )
    : true
  const response = await search(
    hostReady && options.query ? historyRowsOfChatsNamed(options.query) : []
  )
  return hostReady
    ? projectStructuredAiVaultSearchResponse(
        response,
        options.opensChat,
        options.transport,
        options.reader?.()
      )
    : finalizeUnprojectedSearchResponse(response, options.transport)
}

function ownedRow(rowAgent: string, ownership: StructuredProviderSessionOwnership) {
  const structuredSession = {
    sessionId: ownership.sessionId,
    workspaceId: ownership.workspaceId
  }
  const account = {
    accountHome: projectedAccountHome(ownership),
    accountWslDistro: ownership.wslDistro
  }
  const title =
    ownership.conversationName ??
    (historyRowFallsBackToChatLabel(rowAgent) ? defaultAgentChatLabel(ownership.provider) : null)
  return title === null
    ? { structuredSession, ...account }
    : { title, structuredSession, ...account }
}

function projectedAccountHome(ownership: StructuredProviderSessionOwnership) {
  const home = acquiredAccountHome(ownership.sessionId) ?? ownership.key.home
  if (!home) {
    return undefined
  }
  if (!isLegacyAgentSessionAccountHome(home)) {
    return home
  }
  if (
    ownership.provider === 'codex' &&
    !ownership.wslDistro &&
    normalizeRuntimePathForComparison(home.path) ===
      normalizeRuntimePathForComparison(resolveOrcaManagedCodexHomePath())
  ) {
    return undefined
  }
  const directory =
    ownership.provider === 'claude' && home.variable === 'CLAUDE_CONFIG_DIR'
      ? '.claude'
      : ownership.provider === 'codex' && home.variable === 'CODEX_HOME'
        ? '.codex'
        : null
  // Only a known native default proves identity; custom and legacy shared homes do not.
  return !ownership.wslDistro &&
    directory &&
    normalizeRuntimePathForComparison(home.path) ===
      normalizeRuntimePathForComparison(join(homedir(), directory))
    ? null
    : home
}

/** The account the host last launched this chat under, when it observed one; the founding home otherwise. */
function acquiredAccountHome(sessionId: string): AgentSessionAccountHome | undefined {
  const store = getStructuredAgentSessionHost()?.deps.store
  const record = store?.getRecord(sessionId)
  const acquired = store && record ? acquiredAgentSessionAccount(record, store.hostId) : null
  return acquired
    ? agentSessionAccountHome(CLAUDE_STRUCTURED_AGENT, acquired.recipe.home)
    : undefined
}

export function assertLegacyAiVaultResumeAllowed(args: AiVaultPrepareSessionResumeArgs): void {
  // A fork writes a new conversation, and preparing its home never writes this one.
  const blocking = args.fork ? undefined : resumeOwnerships(args).find(terminalResumeBlocked)
  if (blocking) {
    refuseLegacyWriter(blocking)
  }
}

export function findResumeOwnership(
  args: Pick<AiVaultPrepareSessionResumeArgs, 'agent' | 'sessionId' | 'filePath'>
): StructuredProviderSessionOwnership | null {
  return resumeOwnerships(args)[0] ?? null
}

/** Every link naming the row, those matched by id first. */
function resumeOwnerships(
  args: Pick<AiVaultPrepareSessionResumeArgs, 'agent' | 'sessionId' | 'filePath'>
): StructuredProviderSessionOwnership[] {
  const owners = new Set(History.historyRowOwners(args.agent))
  if (owners.size === 0) {
    return []
  }
  const owned = listOwnership().filter((ownership) => owners.has(ownership.provider))
  return [
    ...(args.sessionId ? owned.filter((o) => o.providerSessionId === args.sessionId) : []),
    ...owned.filter((o) => History.ownershipMatchesResumePath(o, args.filePath))
  ]
}

function listOwnership(): StructuredProviderSessionOwnership[] {
  const host = getStructuredAgentSessionHost()
  return host ? listStructuredProviderSessionOwnership(host.deps.store.listConversations()) : []
}

function refuseLegacyWriter(ownership: StructuredProviderSessionOwnership): never {
  throw new Error(
    agentSessionOwnerObservationIsLive(ownership.ownerObservation)
      ? 'agent_session_conflict'
      : 'agent_session_ownership_unknown'
  )
}
