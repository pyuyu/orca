import { projectChatPrefix } from '../../shared/bots/bot-project-address'
import { randomUUID } from 'node:crypto'
import { OWNER_ACTS_FOR } from '../../shared/bots/bot-acts-for'
import { parseProjectRoot, type ProjectWrite } from './bot-project-authority'
import type { ExplicitBotSessionStart } from '../../shared/rpc-contract/bots-params'
import Database from '../sqlite/sync-database'
import { mintAgentSessionOperationId } from '../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'

const owner = JSON.stringify(OWNER_ACTS_FOR)

// 根记录和请求映射必须相互证明，缺失任一项都不允许回退默认绑定。
export function readProjectRoot(db: Database.Database, root: string) {
  const row = db
    .prepare(`SELECT r.*,a.acts_for,a.project_target_json,a.triggered_by,a.list_holder,a.automation_id
 FROM bot_session_project_requests r JOIN bot_conversation_acts_for a ON a.session_id=r.root WHERE r.root=?`)
    .get(root)
  return parseProjectRoot(row, root)
}

// 事务内先认领稳定主体的请求键，断线恢复只复用第一次分配的根和操作。
export function reserveProjectRoot(
  db: Database.Database,
  profile: string,
  principal: string,
  input: ExplicitBotSessionStart,
  digest: string,
  now: number,
  resolvedProject?: string
) {
  const key = [profile, principal, input.projectRequestId]
  const json = JSON.stringify(input.projectTarget)
  const fingerprint = JSON.stringify([input.botId, input.agent, json])
  db.exec('BEGIN IMMEDIATE')
  try {
    const old = db
      .prepare(
        'SELECT root,fingerprint,created FROM bot_session_project_requests WHERE profile=? AND principal=? AND request=?'
      )
      .get(...key)
    const root = old ? old.root : projectChatPrefix + randomUUID()
    if (
      typeof root !== 'string' ||
      (old &&
        (old.fingerprint !== fingerprint ||
          typeof old.created !== 'number' ||
          now - old.created > 86400000))
    ) {
      throw new Error('bot_project_request_invalid')
    }
    if (!old) {
      db.prepare(
        'INSERT INTO bot_session_project_requests(profile,principal,request,fingerprint,bot_id,root,operation,digest,created,resolved_project) VALUES (?,?,?,?,?,?,?,?,?,?)'
      ).run(
        ...key,
        fingerprint,
        input.botId,
        root,
        mintAgentSessionOperationId(now),
        digest,
        now,
        resolvedProject ?? null
      )
      db.prepare(
        'INSERT INTO bot_conversation_acts_for(session_id,acts_for,project_target_json) VALUES(?,?,?)'
      ).run(root, owner, json)
    }
    const record = readProjectRoot(db, root)
    if (
      record.botId !== input.botId ||
      record.digest !== digest ||
      record.profile !== profile ||
      JSON.stringify(record.target) !== json ||
      record.paused
    ) {
      throw new Error('bot_project_target_changed')
    }
    db.exec('COMMIT')
    return record
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// 仅由 Bots DB worker 调用，按主库路径开短连接，避免恢复过期文件后沿用旧连接。
export function writeProjectState(path: string, change: ProjectWrite) {
  const db = new Database(path, { fileMustExist: true })
  try {
    db.exec('PRAGMA busy_timeout=3000')
    if (change.kind === 'reserve') {
      return reserveProjectRoot(
        db,
        change.profile,
        change.principal,
        change.input,
        change.digest,
        Date.now(),
        change.resolvedProject
      ).root
    }
    if (change.kind === 'pause') {
      const s = change.selector
      const [column, value] =
        'root' in s
          ? ['root', s.root]
          : 'profile' in s
            ? ['profile', s.profile]
            : 'principal' in s
              ? ['principal', s.principal]
              : 'projectId' in s
                ? [
                    "COALESCE(resolved_project,json_extract(a.project_target_json,'$.projectId'))",
                    s.projectId
                  ]
                : ["json_extract(a.project_target_json,'$.workspaceId')", s.workspaceId]
      db.prepare(`UPDATE bot_session_project_requests SET paused=1,epoch=epoch+1 WHERE paused=0 AND root IN (
        SELECT root FROM bot_session_project_requests r LEFT JOIN bot_conversation_acts_for a ON r.root=a.session_id WHERE ${column}=? )`).run(
        value
      )
      return value
    } else if (change.kind === 'claude-history') {
      const saved = db
        .prepare(`INSERT INTO bot_project_claude_history(handle,root)
        SELECT ?,root FROM bot_session_project_requests WHERE root=? AND phase='ready' AND paused=0
        ON CONFLICT(handle) DO UPDATE SET root=excluded.root WHERE root=excluded.root`)
        .run(change.handle, change.root)
      if (!saved.changes) {
        throw new Error('bot_project_history_unavailable')
      }
    } else if (change.kind === 'codex') {
      bindCodex(db, change)
    } else {
      const result = db
        .prepare(
          "UPDATE bot_session_project_requests SET phase='ready' WHERE root=? AND operation=? AND paused=0"
        )
        .run(change.root, change.operation)
      if (!result.changes) {
        throw new Error('bot_project_unconfirmed')
      }
    }
    return change.root
  } finally {
    db.close()
  }
}

// 每个 /clear 边界只准一个首次创建。未回填的占位证明上次启动结果未知，禁止补建。
function bindCodex(db: Database.Database, change: Extract<ProjectWrite, { kind: 'codex' }>) {
  const { root, boundary, digest, handle, action } = change
  db.exec('BEGIN IMMEDIATE')
  try {
    const state = readProjectRoot(db, root)
    if (!state.ready || state.paused || state.digest !== digest) {
      throw new Error('bot_project_changed')
    }
    if (action === 'bind') {
      if (
        !handle ||
        !db
          .prepare(
            'UPDATE bot_project_codex_contexts SET handle=? WHERE root=? AND boundary=? AND digest=? AND handle IS NULL'
          )
          .run(handle, root, boundary, digest).changes
      ) {
        throw new Error('bot_project_handle_unconfirmed')
      }
    } else if (handle !== null) {
      if (
        !handle ||
        !db
          .prepare(
            'SELECT 1 FROM bot_project_codex_contexts WHERE root=? AND boundary=? AND digest=? AND handle=?'
          )
          .get(root, boundary, digest, handle)
      ) {
        throw new Error('bot_project_handle_unconfirmed')
      }
    } else if (
      !db
        .prepare(
          'INSERT OR IGNORE INTO bot_project_codex_contexts(root,boundary,digest) VALUES(?,?,?)'
        )
        .run(root, boundary, digest).changes
    ) {
      throw new Error('bot_project_handle_unconfirmed')
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
