// Who each bot conversation acts for, written once when it starts and never changed after: turns end,
// runs finish and Orca restarts, and the conversation still acts for the same people. Keyed by the
// conversation's /clear root, so a cleared chat keeps it.
import type {
  AutomationTriggeredBy,
  BotRequestAsker
} from '../../../../../shared/bots/bot-acts-for'
import type { OrchestrationDb } from '../orchestration-db'

export const BOT_CONVERSATION_ACTS_FOR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bot_conversation_acts_for (
  session_id   TEXT PRIMARY KEY,
  acts_for     TEXT NOT NULL,
  triggered_by TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  list_holder  TEXT,
  automation_id TEXT,
  project_target_json TEXT
);
CREATE TABLE IF NOT EXISTS bot_session_project_requests (
  profile TEXT NOT NULL,
  principal TEXT NOT NULL,
  request TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  root TEXT NOT NULL UNIQUE,
  operation TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL,
  resolved_project TEXT,
  created INTEGER NOT NULL,
  phase TEXT NOT NULL DEFAULT 'reserved',
  paused INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(profile, principal, request)
);
CREATE TABLE IF NOT EXISTS bot_project_claude_history (
  handle TEXT PRIMARY KEY,
  root TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_project_codex_contexts (
  root TEXT NOT NULL,
  boundary TEXT NOT NULL,
  digest TEXT NOT NULL,
  handle TEXT UNIQUE,
  PRIMARY KEY(root,boundary)
);
`

export type BotConversationActsFor = {
  actsFor: BotRequestAsker[]
  /** What started an automation's conversation, for the record. */
  triggeredBy?: AutomationTriggeredBy
  /** The list its tab is in, named by who made it: a chat the owner made in a teammate's workspace,
   *  or one a teammate's request made (`teammate:<agent>:<account>`). Absent, its tab follows `actsFor`. */
  listHolder?: string
  /** The automation whose run started the conversation; it outlives the run's place in the history. */
  automationId?: string
}

/** The first record wins: a conversation's acts-for is set when it starts. */
export function recordBotConversationActsFor(
  this: OrchestrationDb,
  sessionId: string,
  record: BotConversationActsFor
): void {
  this.db
    .prepare(
      `INSERT OR IGNORE INTO bot_conversation_acts_for (session_id, acts_for, triggered_by, list_holder, automation_id)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      sessionId,
      JSON.stringify(record.actsFor),
      record.triggeredBy ? JSON.stringify(record.triggeredBy) : null,
      record.listHolder ?? null,
      record.automationId ?? null
    )
}

type ActsForRow = {
  session_id: string
  project_target_json: string | null
  acts_for: string
  triggered_by: string | null
  list_holder: string | null
  automation_id: string | null
}

function parseActsForRow(row: ActsForRow): BotConversationActsFor {
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only recordBotConversationActsFor writes these columns.
    const actsFor = JSON.parse(row.acts_for) as BotRequestAsker[]
    return {
      actsFor,
      ...(row.triggered_by
        ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: as above.
          { triggeredBy: JSON.parse(row.triggered_by) as AutomationTriggeredBy }
        : {}),
      ...(row.list_holder ? { listHolder: row.list_holder } : {}),
      ...(row.automation_id ? { automationId: row.automation_id } : {})
    }
  } catch {
    // An unreadable record names no one, which no check lets through.
    return { actsFor: [{ kind: 'unknown' }] }
  }
}

export function getBotConversationActsFor(
  this: OrchestrationDb,
  sessionId: string
): BotConversationActsFor | undefined {
  return listBotConversationActsFor.call(this, [sessionId]).get(sessionId)
}

/** Many conversations' records in one read, by session id; one without a record is absent. */
export function listBotConversationActsFor(
  this: Pick<OrchestrationDb, 'db'>,
  sessionIds: readonly string[],
  inspect?: (row: ActsForRow & Record<string, unknown>) => void
): Map<string, BotConversationActsFor> {
  if (sessionIds.length === 0) {
    return new Map()
  }
  // 共享既有按根查询的快照，只有内部权限检查需要联查幂等表。普通响应不带私有字段。
  const sql = inspect
    ? 'SELECT a.*, r.* FROM bot_conversation_acts_for a LEFT JOIN bot_session_project_requests r ON r.root=a.session_id WHERE a.session_id IN (SELECT value FROM json_each(?))'
    : 'SELECT session_id, acts_for, triggered_by, list_holder, automation_id FROM bot_conversation_acts_for WHERE session_id IN (SELECT value FROM json_each(?))'
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the schema above pins the conversation columns as TEXT. Authority fields are validated separately.
  const rows = this.db.prepare(sql).all(JSON.stringify(sessionIds)) as (ActsForRow &
    Record<string, unknown>)[]
  return new Map(
    rows.map((row) => {
      inspect?.(row)
      return [row.session_id, parseActsForRow(row)]
    })
  )
}

/** Removes acts-for rows for a deleted bot's sessions and teammate tab lists. */
export function deleteBotConversationActsFor(
  this: OrchestrationDb,
  input: { sessionIds?: readonly string[]; listHolderPrefix?: string }
): number {
  let deleted = 0
  if (input.sessionIds && input.sessionIds.length > 0) {
    deleted += Number(
      this.db
        .prepare(
          'DELETE FROM bot_conversation_acts_for WHERE session_id IN (SELECT value FROM json_each(?))'
        )
        .run(JSON.stringify(input.sessionIds)).changes
    )
  }
  if (input.listHolderPrefix) {
    const prefix = input.listHolderPrefix
    const upper = `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`
    deleted += Number(
      this.db
        .prepare('DELETE FROM bot_conversation_acts_for WHERE list_holder >= ? AND list_holder < ?')
        .run(prefix, upper).changes
    )
  }
  return deleted
}

export type BotConversationActsForMethods = {
  recordBotConversationActsFor: typeof recordBotConversationActsFor
  getBotConversationActsFor: typeof getBotConversationActsFor
  listBotConversationActsFor: typeof listBotConversationActsFor
  deleteBotConversationActsFor: typeof deleteBotConversationActsFor
}

export function attachBotConversationActsForStore(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    recordBotConversationActsFor,
    getBotConversationActsFor,
    listBotConversationActsFor,
    deleteBotConversationActsFor
  })
}

// 启动时只读仍有投递许可的配对主体，不扫描聊天历史。
export function projectDevices(this: Pick<OrchestrationDb, 'db'>) {
  return this.db
    .prepare(
      "SELECT DISTINCT principal FROM bot_session_project_requests WHERE paused=0 AND principal!='trusted-local:desktop'"
    )
    .all()
    .flatMap((row) => (typeof row.principal === 'string' ? [row.principal] : []))
}

// 句柄归属独立于当前活跃链，清空和删除均不能使历史退回公开列表。
export function privateHistoryRoots(this: Pick<OrchestrationDb, 'db'>, handles: string[]) {
  const roots = new Map<string, string>()
  const ids = JSON.stringify(handles)
  for (const row of this.db
    .prepare(`SELECT handle,root FROM bot_project_claude_history WHERE handle IN (SELECT value FROM json_each(?))
    UNION ALL SELECT handle,root FROM bot_project_codex_contexts WHERE handle IN (SELECT value FROM json_each(?))`)
    .all(ids, ids)) {
    if (typeof row.handle !== 'string' || typeof row.root !== 'string' || roots.has(row.handle)) {
      throw new Error('bot_project_history_unavailable')
    }
    roots.set(row.handle, row.root)
  }
  return roots
}
