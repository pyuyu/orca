import type { ProjectSelector } from '../runtime/agent-session/launch/thread-directory-generation'
import { OWNER_ACTS_FOR } from '../../shared/bots/bot-acts-for'
import { BotProjectTarget } from '../../shared/rpc-contract/bot-project-target'
import type { ExplicitBotSessionStart } from '../../shared/rpc-contract/bots-params'

export type ProjectWrite =
  | {
      kind: 'reserve'
      profile: string
      principal: string
      input: ExplicitBotSessionStart
      digest: string
      resolvedProject?: string
    }
  | { kind: 'claude-history'; root: string; handle: string }
  | { kind: 'ready'; root: string; operation: string }
  | { kind: 'pause'; selector: ProjectSelector }
  | {
      kind: 'codex'
      root: string
      digest: string
      boundary: string
      handle: string | null
      action: 'open' | 'bind'
    }

const owner = JSON.stringify(OWNER_ACTS_FOR)

// 同步投影和写线程共用同一套根记录校验，无证据时不得继承。
export function parseProjectRoot(row: Record<string, unknown> | undefined, root: string) {
  if (
    !row ||
    row.acts_for !== owner ||
    row.triggered_by !== null ||
    row.list_holder !== null ||
    row.automation_id !== null ||
    typeof row.project_target_json !== 'string' ||
    typeof row.operation !== 'string' ||
    typeof row.bot_id !== 'string' ||
    typeof row.digest !== 'string' ||
    typeof row.principal !== 'string' ||
    typeof row.profile !== 'string'
  ) {
    throw new Error('bot_project_unavailable')
  }
  const target = BotProjectTarget.parse(JSON.parse(row.project_target_json))
  const signature: unknown =
    typeof row.fingerprint === 'string' ? JSON.parse(row.fingerprint) : null
  if (
    !Array.isArray(signature) ||
    signature[0] !== row.bot_id ||
    signature[2] !== JSON.stringify(target) ||
    !['reserved', 'ready'].includes(String(row.phase))
  ) {
    throw new Error('bot_project_unavailable')
  }
  return {
    profile: row.profile,
    principal: row.principal,
    resolvedProject: typeof row.resolved_project === 'string' ? row.resolved_project : undefined,
    botId: row.bot_id,
    operation: row.operation,
    root,
    target,
    digest: row.digest,
    ready: row.phase === 'ready',
    paused: row.paused !== 0
  }
}
