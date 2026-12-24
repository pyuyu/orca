import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { DeliveryReceipts } from '../external-conversations/external-conversation-delivery-receipts'
import { deliveryNote } from '../connector-cloud/connector-delivery-notes'
import { recordedInTurn } from '../connector-cloud/connector-delivery-automations'
import { changeCodexThreadGoal } from '../codex/structured/threads/codex-structured-thread-goal'
import { assertThreadDirectory } from '../runtime/agent-session/launch/thread-directory'
import { threadQueueDirectory } from '../native-chat/agent-session-wire/delivery/thread-queue-directory'
import { assertStructuredAgentSessionInputReady } from '../native-chat/agent-session-wire/delivery/structured-agent-session-input-readiness'
import { checkedProject, visibleProject, installProjectHost } from './bot-session-project-access'
import { waitEndEffects } from './bot-waits'
import type { Automation } from '../../shared/automations/automation-definition'
import { turnAutomations } from '../connector-cloud/connector-turn-automations'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, expect, it } from 'vitest'
import Database from '../sqlite/sync-database'
import { BotSessionStart } from '../../shared/rpc-contract/bots-params'
import { isOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { BOT_CONVERSATION_ACTS_FOR_SCHEMA_SQL } from '../runtime/orchestration/db/bot-requests/bot-conversation-acts-for-store'
import { chatPaneKey } from '../../shared/agent-session/view/structured-agent-session-projection'
import { RuntimeMobileNotificationController } from '../runtime/push/notifications/runtime-mobile-notification-controller'
import { deliverMuseBotInstructions } from '../muse/muse-bot-instructions'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import {
  captureThreadAdmission,
  verifyThreadAdmission,
  invalidateProjectAdmission
} from '../runtime/agent-session/launch/thread-directory-generation'
import { findReusableEmptyBotChat } from './bot-start-options'
import { readBotHomeInstructions } from './bot-home-instruction-access'
import { readProjectRoot, reserveProjectRoot, writeProjectState } from './bot-session-project-store'

it('retains the originating chat across competing connections, restart and expiry without accepting another target or owner', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-project-db-'))
  const file = join(dir, 'roots.sqlite')
  const input = {
    botId: 'bot',
    agent: 'codex',
    projectTarget: { kind: 'none' },
    projectRequestId: randomUUID()
  } as const
  expect(BotSessionStart.safeParse(input).success).toBe(true)
  for (const invalid of [
    { ...input, newChatId: 'shared' },
    { ...input, agent: 'muse' },
    { ...input, projectTarget: { kind: 'none', projectId: 'hidden' } }
  ]) {
    expect(BotSessionStart.safeParse(invalid).success).toBe(false)
  }
  let db = new Database(file)
  try {
    db.exec(BOT_CONVERSATION_ACTS_FOR_SCHEMA_SQL)
    const reserve = (connection: Database.Database, now = 1000) =>
      reserveProjectRoot(connection, 'profile', 'trusted-local:desktop', input, 'none', now)
    const other = new Database(file)
    const first = reserve(db)
    try {
      expect(reserve(other)).toEqual(first)
    } finally {
      other.close()
    }
    expect(isOrcaSessionId(first.root)).toBe(true)
    db.prepare("UPDATE bot_session_project_requests SET phase='ready' WHERE root=?").run(first.root)
    db.close()
    db = new Database(file)
    expect(reserve(db)).toEqual({ ...first, ready: true })
    expect(() => reserve(db, 86401001)).toThrow('bot_project_request_invalid')
    expect(() =>
      reserveProjectRoot(
        db,
        'profile',
        'trusted-local:desktop',
        { ...input, projectTarget: { kind: 'project', projectId: 'other' } },
        'other',
        1001
      )
    ).toThrow()
    expect(db.prepare('SELECT root FROM bot_session_project_requests').all()).toEqual([
      { root: first.root }
    ])
    db.prepare(
      "UPDATE bot_conversation_acts_for SET list_holder='teammate' WHERE session_id=?"
    ).run(first.root)
    expect(() => readProjectRoot(db, first.root)).toThrow('bot_project_unavailable')
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('never lends a private empty chat to either list, even when its options and permissions match', () => {
  const root = `bctx_${randomUUID()}`
  const rows = [root, 'ordinary'].map((chatId) => ({ chatId, empty: true }))
  const store = {
    getRecord: (id: string) => ({
      provider: 'codex',
      botProjectRootId: id === root ? root : undefined
    })
  }
  for (const allow of [() => true, (id: string) => id === root]) {
    expect(
      findReusableEmptyBotChat(
        rows,
        new Set([root, 'ordinary']),
        store,
        { agent: 'codex' },
        allow,
        { launchOptions: () => ({}), permissionMode: () => undefined }
      )
    ).toBe(allow('ordinary') ? 'ordinary' : null)
  }
})

it('does not allow Muse rules or an interrupted cleanup to overlap private readers of a physical home', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-proj-home-'))
  const cwd = join(dir, 'bot')
  const files = [
    { path: 'bot.json', text: '{}' },
    { path: 'CLAUDE.md', text: '@AGENTS.md\n' },
    { path: 'AGENTS.md', text: 'Base\n' }
  ]
  const read = () => readBotHomeInstructions(cwd, files)
  try {
    await mkdir(cwd)
    for (const file of files) {
      await writeFile(join(cwd, file.path), file.text)
    }
    const muse = await deliverMuseBotInstructions({ cwd, text: 'default-only' }, dir)
    const cleanup = await muse.aroundSessionOpen?.(cwd)
    expect(await readFile(join(cwd, 'AGENTS.md'), 'utf8')).toContain('default-only')
    await expect(read()).rejects.toThrow()
    await cleanup?.()
    const readers = await Promise.all([read(), read()])
    await expect(muse.aroundSessionOpen?.(cwd)).rejects.toThrow()
    for (const held of readers) {
      await held.verify()
      await held.release()
    }
    const interrupted = await muse.aroundSessionOpen?.(cwd)
    await writeFile(join(cwd, 'AGENTS.md'), 'default-only\n')
    await expect(interrupted?.()).rejects.toThrow()
    await expect(read()).rejects.toThrow('bot_context_home_not_clean')
    await writeFile(join(cwd, 'AGENTS.md'), 'Base\n')
    await writeFile(join(cwd, '.orca-instruction-writer'), 'unknown')
    await expect(read()).rejects.toThrow()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('denies both phone listeners, replay across epochs and dismissals when a question has only a private pane key', () => {
  const root = `bctx_${randomUUID()}`
  const controller = new RuntimeMobileNotificationController()
  const devices: string[][] = [[], []]
  for (const log of devices) {
    controller.onDispatched((event) => log.push(event.notificationId ?? ''))
  }
  const base = {
    type: 'notification',
    source: 'agent-task-complete',
    title: 'Title',
    body: 'Details'
  } as const
  const privateEvent = { ...base, paneKey: chatPaneKey(root), notificationId: 'question-opaque' }
  controller.dispatch(privateEvent)
  controller.dispatch({ type: 'dismiss', notificationId: privateEvent.notificationId })
  controller.dispatch({ ...base, notificationId: privateEvent.notificationId })
  controller.dispatch({ ...base, notificationId: 'ordinary' })
  controller.dispatch(privateEvent)
  expect(devices).toEqual([['ordinary'], ['ordinary']])
  expect(controller.getMissedSince(999, 'old').map((event) => event.notificationId)).toEqual([
    'ordinary'
  ])
})

it('invalidates the grant already transferred to the journal writer without a thread directory', () => {
  const root = `bctx_${randomUUID()}`
  const record = agentSessionRecordFixture({ sessionId: root, botProjectRootId: root })
  const permit = captureThreadAdmission(record)
  if (!permit) {
    throw new Error('missing admission')
  }
  const waiting = structuredClone(permit)
  verifyThreadAdmission(waiting, record)
  void invalidateProjectAdmission({ root })
  expect(() => verifyThreadAdmission(waiting, record)).toThrow('thread_directory_changed')
})

it('keeps unknown and private tasks out of mixed turns and never settles a task that lost its source', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'orca-mixed-turn-'))
  const file = join(folder, 'db')
  let db = new Database(file)
  try {
    db.exec(BOT_CONVERSATION_ACTS_FOR_SCHEMA_SQL)
    db.exec('CREATE TABLE pending(id TEXT PRIMARY KEY)')
    db.exec('CREATE TABLE paused(id TEXT PRIMARY KEY, source TEXT)')
    const pause = async (id: string, source?: string) => {
      const store = new Database(file)
      try {
        store.prepare('INSERT OR IGNORE INTO paused VALUES (?,?)').run(id, source ?? null)
      } finally {
        store.close()
      }
    }
    db.prepare(
      "INSERT INTO bot_conversation_acts_for(session_id,acts_for) VALUES('ordinary','[]')"
    ).run()
    onTestFinished(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The source check only reads the orchestration database.
      installProjectHost({ getOrchestrationDb: () => ({ db }) } as unknown as OrcaRuntimeService)
    )
    const ids = ['ordinary', 'bctx_private', 'unknown']
    const rules = ids.map((id) => ({
      id,
      name: id,
      prompt: id,
      bot: {
        botId: 'bot',
        chat: { sessionId: id },
        runsIn: 'chat' as const,
        resultsTo: 'chat' as const
      },
      on: [{ id: 'rule', source: 'slack' as const, event: 'mentioned' as const }]
    }))
    const events = ids.map((id) => ({
      botId: 'bot',
      automationId: id,
      triggerId: 'rule',
      event: { key: id, actorId: 'person', occurredAt: 1 }
    }))
    for (const id of ids) {
      db.prepare('INSERT INTO pending VALUES (?)').run(id)
    }
    const pending = () =>
      db
        .prepare('SELECT id FROM pending ORDER BY id')
        .all()
        .map((row) => row.id)
    const take = () =>
      turnAutomations(rules, [{ id: 'bot' }], events, {
        pause,
        takes: (id) => pending().includes(id),
        run: async (id) => db.prepare('DELETE FROM pending WHERE id=?').run(id)
      })
    const accepted = take()
    expect(accepted?.note).toContain('ordinary')
    expect(accepted?.note).not.toMatch(/private|unknown/)
    await accepted?.record(
      { sessionId: 'ordinary', worktreeId: 'local' },
      accepted.proof?.('ordinary')
    )
    db.close()
    db = new Database(file)
    expect(pending()).toEqual(['bctx_private', 'unknown'])
    db.prepare('INSERT INTO pending VALUES (?)').run('ordinary')
    const held = take()
    db.close()
    expect(held?.valid?.()).toBe(false)
    await held?.record(null)
    expect(take()?.note).toBe('')
    await held?.persist?.()
    db = new Database(file)
    expect(pending()).toEqual(['bctx_private', 'ordinary', 'unknown'])
    expect(
      db
        .prepare('SELECT source FROM paused ORDER BY id')
        .all()
        .map((row) => row.source)
    ).toEqual(['bctx_private', 'ordinary', 'unknown'])
    const unsafe = take()
    expect(unsafe?.valid?.('bctx_private')).toBe(false)
    await unsafe?.persist?.()
    expect(pending()).toContain('ordinary')
  } finally {
    db.close()
    await rm(folder, { recursive: true, force: true })
  }
})

it('preserves a private wait across expiry and refuses its cleanup without proof of origin', async () => {
  const wait = {
    id: 'wait',
    bot: { botId: 'bot', chat: { sessionId: 'bctx_private', homeIfGone: true } }
  }
  const retained = new Map([[wait.id, wait]])
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Only the wait identity and original chat are needed for a refusal.
  const deps = {
    showAutomation: () => wait,
    removeEndedWait: async () => ({ removed: retained.delete(wait.id) })
  } as unknown as Parameters<typeof waitEndEffects>[0]
  const effects = waitEndEffects(deps, async () => {
    throw new Error('private card')
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The privacy guard precedes all scheduling fields.
  await effects.expire(wait as unknown as Automation)
  expect(await effects.remove(wait.id)).toEqual({ removed: false })
  expect(retained.get('wait')).toBe(wait)
})

it.each(['claimed batch', 'goal', 'enqueue'])(
  'keeps a revoked %s paused across restarts even when its owner becomes available again',
  async (step) => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-paused-chat-'))
    const file = join(dir, 'db')
    let db = new Database(file)
    try {
      db.exec(BOT_CONVERSATION_ACTS_FOR_SCHEMA_SQL)
      const state = reserveProjectRoot(
        db,
        'stable',
        'trusted-local:desktop',
        {
          botId: 'bot',
          agent: 'claude',
          projectTarget: { kind: 'none' },
          projectRequestId: randomUUID()
        },
        'none',
        1800000000000
      )
      db.prepare("UPDATE bot_session_project_requests SET phase='ready' WHERE root=?").run(
        state.root
      )
      let present = true
      const bot = { id: 'bot', folderWorkspaceId: 'owned' }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Explicit none requires no project catalog or launch tools.
      const runtime = {
        botProjectProfile: () => 'stable',
        writeProjectState: async (change: Parameters<typeof writeProjectState>[1]) =>
          writeProjectState(file, change),
        bots: { list: () => (present ? [bot] : []) },
        getOrchestrationDb: () => ({ db })
      } as unknown as OrcaRuntimeService
      onTestFinished(installProjectHost(runtime))
      const record = agentSessionRecordFixture({
        sessionId: state.root,
        botProjectRootId: state.root,
        location: { workspaceId: 'folder:owned' }
      })
      expect((await checkedProject(record))?.instructions).toBe('')
      expect(visibleProject(state.root, false)).toBe(false)
      if (step === 'claimed batch') {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validation uses only the loaded record before the SQL writer receives the batch.
        const batch = threadQueueDirectory({} as never, () => record)
        await batch.validate()
        present = false
        await expect(batch.validate()).rejects.toThrow('bot_project_owner_changed')
      } else if (step === 'goal') {
        let status = 'usageLimited'
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the provider reads the current status before applying onlyFrom.
        const provider = {
          threadId: 'test',
          connection: {
            request: async (method: string) => {
              if (method === 'thread/goal/get') {
                present = false
                return { goal: { status } }
              }
              status = 'active'
              return {}
            }
          }
        } as never
        await expect(
          changeCodexThreadGoal(
            provider,
            { kind: 'status', status: 'active', onlyFrom: 'usageLimited' },
            false,
            undefined,
            undefined,
            () => assertThreadDirectory(record)
          )
        ).rejects.toThrow('bot_project_owner_changed')
        expect(status).toBe('usageLimited')
      } else {
        const binding = { phase: 'ready' }
        const session = { child: binding, journal: {} }
        let prepared = false
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the final readiness gate reads only these fields for a plain user submission.
        const input = {
          sessionId: state.root,
          session,
          binding,
          next: { clientMessageId: 'claimed' },
          isDisposed: () => false,
          deps: {
            sessions: new Map([[state.root, session]]),
            record: () => record,
            currentWork: () => null,
            stopping: () => {
              if (prepared) {
                present = false
              }
              prepared = true
              return false
            }
          }
        } as never
        await expect(assertStructuredAgentSessionInputReady(input)).rejects.toThrow(
          'input was not admitted'
        )
      }
      expect(readProjectRoot(db, state.root).paused).toBe(true)
      db.close()
      db = new Database(file)
      present = true
      onTestFinished(installProjectHost(runtime))
      await expect(checkedProject(record)).rejects.toThrow('bot_project_paused')
      expect(visibleProject(state.root, 'trusted-local:desktop')).toBe(false)
    } finally {
      db.close()
      await rm(dir, { recursive: true, force: true })
    }
  }
)

it('replays only admitted entries at both original roots after a connector crash', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-admitted-'))
  const path = join(dir, 'orchestration.sqlite')
  let db = new OrchestrationDb(path)
  try {
    onTestFinished(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the production authority lookup reads the reopened database only.
      installProjectHost({ getOrchestrationDb: () => db } as unknown as OrcaRuntimeService)
    )
    for (const id of ['source', 'old', 'new']) {
      db.db
        .prepare("INSERT INTO bot_conversation_acts_for(session_id,acts_for) VALUES (?, '[]')")
        .run(id)
    }
    const rule = {
      id: 'one',
      name: 'one',
      prompt: 'do one',
      bot: {
        botId: 'bot',
        chat: { sessionId: 'source' },
        runsIn: 'chat' as const,
        resultsTo: 'chat' as const
      },
      on: [{ id: 'rule', source: 'slack' as const, event: 'mentioned' as const }]
    }
    const event = {
      botId: 'bot',
      automationId: 'one',
      triggerId: 'rule',
      event: { key: 'event', actorId: 'person', occurredAt: 1 }
    }
    const pending = new Set(['one', 'two'])
    const take = (extra = false) =>
      turnAutomations(
        extra ? [rule, { ...rule, id: 'two' }] : [rule],
        [{ id: 'bot' }],
        extra ? [event, { ...event, automationId: 'two' }] : [event],
        {
          takes: (id) => pending.has(id),
          run: async (id) => pending.delete(id)
        }
      )
    const key = { source: 'slack' as const, externalId: 'conversation' }
    const offered = deliveryNote({}, [], take())
    const original = new DeliveryReceipts(() => db)
    const accepted = await original.run(
      key,
      'delivery',
      'connector.send',
      ['message'],
      async () => {
        expect(offered.allowInTurn?.('old')).toBe(true)
        return { outcome: 'accepted' }
      },
      offered.turnProof
    )
    expect(accepted).toEqual({ outcome: 'accepted' })
    await original.run(key, 'legacy', 'connector.send', ['message'], async () => ({
      outcome: 'accepted'
    }))
    db.close()
    db = new OrchestrationDb(path)
    const receipts = new DeliveryReceipts(() => db)
    let sessionId = 'new'
    const replay = async (id: string, extra = false) => {
      const result = await receipts.recorded(key, id)
      if (!result) {
        throw new Error('missing receipt')
      }
      return recordedInTurn(
        { receipts, linkedChat: () => ({ sessionId, worktreeId: 'workspace' }) },
        key,
        id,
        Promise.resolve(result),
        () => take(extra)
      )
    }
    expect(await replay('delivery')).toEqual({ outcome: 'accepted' })
    sessionId = 'old'
    expect(await replay('legacy')).toEqual({ outcome: 'accepted' })
    rule.bot.chat.sessionId = 'new'
    expect(await replay('delivery')).toEqual({ outcome: 'accepted' })
    expect([...pending]).toEqual(['one', 'two'])
    rule.bot.chat.sessionId = 'source'
    await replay('delivery', true)
    expect([...pending]).toEqual(['two'])
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
