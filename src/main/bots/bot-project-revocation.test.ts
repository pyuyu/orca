import { createBackendSyntheticSenderRegistry } from '../backend/backend-core-ipc-host'
import { aiVaultLocalScanKey } from '../../shared/ai-vault/scanning/ai-vault-local-scan-key'
import { startLocalAiVaultScanProgress } from '../ai-vault/scan-lifecycle/ai-vault-local-scan-progress'
import { listForVaultReader } from '../ipc/ai-vault/ai-vault-scan-progress-broadcast'
import { AgentSessionAcquisitionRefusal } from '../native-chat/agent-session-wire/providers/structured-agent-session-adapter-errors'
import { rethrowAfterAgentSessionAcquisitionCleanup } from '../native-chat/agent-session-wire/termination/structured-agent-session-provider-exit-proof'
import { restoreProjectDevices } from './bot-project-readers'
import { DeviceRegistry } from '../runtime/rpc/server/pairing/device-registry'
import { DEVICE_REGISTRY_FILENAME } from '../runtime/rpc/server/pairing/mobile-pairing-files'
import { applyProjectRecordUpdates } from '../persistence/tracking-repos/project-record-mutations'
import { hostWorktreeTarget } from '../../shared/worktree/host-qualified-identity'
import {
  mergeFetchedProjectCompatibilityForHost,
  projectContextRepos
} from '../../shared/project/catalog/project-compatibility-host-merge'
import { searchResults } from '../../shared/ai-vault/search/ai-vault-search-test-fixture'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile, open, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { onTestFinished, expect, it, afterEach } from 'vitest'
import Database from '../sqlite/sync-database'
import { BOT_CONVERSATION_ACTS_FOR_SCHEMA_SQL } from '../runtime/orchestration/db/bot-requests/bot-conversation-acts-for-store'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { commitConversationClearRecord } from '../runtime/agent-session/records/agent-session-conversation-command-record'
import { openCodexThread } from '../codex/structured/threads/codex-structured-thread-open'
import { endProviderChild } from '../native-chat/agent-session-wire/host/structured-agent-session-provider-child'
import { readBotHomeInstructions, botHomeWriter } from './bot-home-instruction-access'
import { deliverMuseBotInstructions } from '../muse/muse-bot-instructions'
import {
  publicBotChat,
  rememberClaudeProjectHistory,
  codexProjectContext,
  checkedProject,
  installProjectHost,
  projectState,
  visibleProject
} from './bot-session-project-access'
import { readProjectRoot, reserveProjectRoot, writeProjectState } from './bot-session-project-store'
import {
  captureThreadAdmission,
  invalidateProjectAdmission,
  verifyThreadAdmission
} from '../runtime/agent-session/launch/thread-directory-generation'
import {
  installChats,
  installOwnership,
  listResult
} from '../ai-vault/structured-sessions/structured-session-ownership.test-support'
import {
  finalizeUnprojectedSearchResponse,
  projectStructuredAiVaultSessions,
  projectStructuredAiVaultSearchResponse
} from '../ai-vault/structured-sessions/structured-session-ownership'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { BotProjectTarget } from '../../shared/rpc-contract/bots-params'

afterEach(() => setStructuredAgentSessionHost(null))

// 使用真实迁移表和独立写连接模拟冷恢复。
async function withRoots(
  run: (args: {
    file: string
    runtime: OrcaRuntimeService
    create: (
      principal: string,
      target?: BotProjectTarget
    ) => ReturnType<typeof agentSessionRecordFixture>
    disconnect: () => void
  }) => Promise<void>
) {
  const dir = await mkdtemp(join(tmpdir(), 'orca-root-revoke-'))
  const file = join(dir, 'roots.sqlite')
  const db = new Database(file)
  try {
    db.exec(BOT_CONVERSATION_ACTS_FOR_SCHEMA_SQL)
    let online = true
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the only runtime calls are the served profile, bots and the two actual SQLite connections.
    const runtime = {
      botProjectProfile: () => 'profile',
      bots: { list: () => [{ id: 'bot', folderWorkspaceId: 'home' }] },
      getExistingOrchestrationDbForReceipts: () => {
        if (!online) {
          throw new Error('unavailable')
        }
        return { db }
      },
      getOrchestrationDb: () => {
        if (!online) {
          throw new Error('unavailable')
        }
        return { db }
      },
      writeProjectState: async (change: Parameters<typeof writeProjectState>[1]) =>
        writeProjectState(file, change)
    } as unknown as OrcaRuntimeService
    onTestFinished(installProjectHost(runtime))
    restoreProjectDevices(runtime, {
      isReadable: () => true,
      getDevice: (deviceId) => ({
        deviceId,
        name: 'desk',
        scope: 'runtime',
        pairedAt: 1,
        lastSeenAt: 1
      })
    })
    const create = (principal: string, projectTarget: BotProjectTarget = { kind: 'none' }) => {
      const { root, operation } = reserveProjectRoot(
        db,
        'profile',
        principal,
        { botId: 'bot', agent: 'codex', projectRequestId: randomUUID(), projectTarget },
        'none',
        3000
      )
      writeProjectState(file, { kind: 'ready', root, operation })
      projectState(runtime, root)
      return agentSessionRecordFixture({
        sessionId: root,
        botProjectRootId: root,
        provider: 'codex',
        location: { workspaceId: 'folder:home' }
      })
    }
    await run({
      runtime,
      file,
      create,
      disconnect: () => {
        online = false
      }
    })
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
}

it('binds a persisted Codex handle to exactly one context boundary and carries the private root through clear', async () => {
  await withRoots(async ({ create, file }) => {
    const record = create('desk')
    const id = record.sessionId
    const handle = randomUUID()
    const opened = await codexProjectContext(record, null)
    await expect(codexProjectContext(record, handle)).rejects.toThrow(
      'bot_project_handle_unconfirmed'
    )
    await expect(codexProjectContext(record, null)).rejects.toThrow(
      'bot_project_handle_unconfirmed'
    )
    await openCodexThread(
      { request: async () => ({ thread: { id: handle } }) },
      { cwd: '/bot', resumeThreadId: null, projectContext: opened },
      null
    )
    await expect(codexProjectContext(record, 'other')).rejects.toThrow(
      'bot_project_handle_unconfirmed'
    )
    const resume = await codexProjectContext(record, handle)
    await expect(resume?.(handle)).resolves.toBeUndefined()
    const records = new Map([[id, record]])
    commitConversationClearRecord(
      {
        records,
        operations: new Map(),
        retiredClaimKeys: [],
        unreadableRecords: new Map(),
        sessionTabs: null
      },
      {
        sessionId: id,
        command: {
          callerKey: 'desk',
          operationId: 'clear',
          command: 'clear',
          phase: 'committed',
          state: 'completed'
        },
        fence: 1,
        now: 3333
      }
    )
    const fresh = records.get(id)!
    expect(fresh.botProjectRootId).toBe(id)
    await expect(codexProjectContext(fresh, handle)).rejects.toThrow(
      'bot_project_handle_unconfirmed'
    )
    const bind = await codexProjectContext(fresh, null)
    await bind?.('second')
    const db = new Database(file)
    try {
      db.prepare('UPDATE bot_project_codex_contexts SET digest=? WHERE root=?').run('changed', id)
    } finally {
      db.close()
    }
    await expect(codexProjectContext(fresh, 'second')).rejects.toThrow(
      'bot_project_handle_unconfirmed'
    )
  })
})

it('fences only the affected device and workspace and persists a first-read failure via a separate connection', async () => {
  await withRoots(async ({ file, create, disconnect }) => {
    const [a, b, c, d] = [
      create('desk', { kind: 'workspace', workspaceId: 'folder:x' }),
      create('desk'),
      create('sibling'),
      create('other')
    ]
    const grants = [a, b, c].map((r) => structuredClone(captureThreadAdmission(r)!))
    await invalidateProjectAdmission({ workspaceId: 'folder:x' })
    expect(() => verifyThreadAdmission(grants[0], a)).toThrow('thread_directory_changed')
    verifyThreadAdmission(grants[1], b)
    await invalidateProjectAdmission({ principal: 'desk' })
    expect(() => verifyThreadAdmission(grants[1], b)).toThrow('thread_directory_changed')
    verifyThreadAdmission(grants[2], c)
    disconnect()
    await expect(checkedProject(d)).rejects.toThrow('unavailable')
    const restored = new Database(file)
    try {
      expect([a, b, c, d].map((r) => readProjectRoot(restored, r.sessionId).paused)).toEqual([
        true,
        true,
        false,
        true
      ])
    } finally {
      restored.close()
    }
  })
})

it('keeps an ordinary clear successor public only while its original authority is readable', async () => {
  await withRoots(async ({ file, disconnect }) => {
    const db = new Database(file)
    const sessionId = randomUUID(),
      next = randomUUID()
    try {
      db.prepare("INSERT INTO bot_conversation_acts_for(session_id,acts_for) VALUES(?, '[]')").run(
        sessionId
      )
      const first = agentSessionRecordFixture({ sessionId })
      first.conversationCommand = {
        operationId: 'op',
        callerKey: 'caller',
        command: 'clear',
        phase: 'committed',
        state: 'completed',
        replacementSessionId: next
      }
      installChats([first, agentSessionRecordFixture({ sessionId: next })])
      expect(publicBotChat(next)).toBe(true)
      disconnect()
      expect(publicBotChat(next)).toBe(false)
    } finally {
      db.close()
    }
  })
})

it('checks the actual reader of a native handle on each Vault projection, including after revocation', async () => {
  await withRoots(async ({ create }) => {
    const { sessionId } = create('owner')
    installOwnership({ sessionId, conversationName: 'private' })
    const list = (reader: string | null) =>
      projectStructuredAiVaultSessions(listResult(), () => true, true, reader).sessions
    const result = searchResults()
    const native = listResult().sessions[0]!
    result.hits[0]!.sessionId = native.sessionId
    result.hits[0]!.source.filePath = native.filePath
    const search = (reader: string | null) =>
      projectStructuredAiVaultSearchResponse(result, () => true, 'runtime', reader)
    expect(search('owner')).toMatchObject({
      hits: [{ structuredSession: { sessionId }, evidence: { snippet: 'a [[needle]]' } }]
    })
    expect(search('other')).toMatchObject({ hits: [] })
    expect(search(null)).toMatchObject({ hits: [] })
    expect(list('owner')).toHaveLength(1)
    expect(list('other')).toEqual([])
    expect(list(null)).toEqual([])
    await invalidateProjectAdmission({ principal: 'owner' })
    expect(visibleProject(sessionId, 'owner')).toBe(false)
    expect(list('owner')).toEqual([])
    expect(search('owner')).toMatchObject({ hits: [] })
  })
})

it('preserves late saves to a displaced inode and quarantines an unconfirmed child even after kill delivery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-late-save-'))
  const files = [
    { path: 'AGENTS.md', text: 'Base\n' },
    { path: 'bot.json', text: '{}' }
  ]
  try {
    for (const file of files) {
      await writeFile(join(dir, file.path), file.text)
    }
    const handle = await open(join(dir, 'AGENTS.md'), 'a')
    try {
      const muse = await deliverMuseBotInstructions({ cwd: dir, text: 'Default' }, dirname(dir))
      const release = await muse.aroundSessionOpen?.(dir)
      await release?.()
      await handle.appendFile('Late edit')
    } finally {
      await handle.close()
    }
    const saved = (await readdir(dir)).filter((name) => name.startsWith('.orca-recovery-'))
    expect(await Promise.all(saved.map((name) => readFile(join(dir, name), 'utf8')))).toContain(
      'Base\nLate edit'
    )
    const reader = await readBotHomeInstructions(dir, files)
    const closed = Promise.withResolvers<void>()
    const child = {
      generation: 'g',
      fence: 1,
      phase: 'ready' as const,
      releaseProjectHome: async (proof: boolean) => {
        await reader.release(proof)
        closed.resolve()
      }
    }
    const cursor = { epoch: 'test', sequence: 1 }
    endProviderChild(
      { child, journal: { cursor: () => cursor } },
      {
        generation: 'g',
        fence: 1,
        rootGone: true,
        deathEvidenceKind: 'kill-delivered',
        cause: 'attach-failed',
        reason: null,
        duringStartup: true
      }
    )
    await closed.promise
    await expect(readBotHomeInstructions(dir, files)).rejects.toThrow('bot_context_home_in_use')
    await expect(botHomeWriter(dir)).rejects.toThrow('bot_context_home_in_use')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('preserves the original refusal and releases Home after independently confirmed cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-home-release-'))
  try {
    const reader = await readBotHomeInstructions(dir, [])
    await reader.spawning()
    let gone = false
    const refusal = new AgentSessionAcquisitionRefusal('provider refusal')
    await expect(
      rethrowAfterAgentSessionAcquisitionCleanup(
        { releaseAcquisition: async () => true },
        'chat',
        refusal,
        () => {
          gone = true
        }
      )
    ).rejects.toBe(refusal)
    await reader.release(gone)
    const writer = await botHomeWriter(dir, true)
    await writer?.()
    expect(await readdir(dir)).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('hides native history across clear, missing ownership and legacy projections even after restart', async () => {
  await withRoots(async ({ create, disconnect }) => {
    const record = create('paired-a')
    const row = listResult().sessions[0]!
    const bind = await codexProjectContext(record, null)
    await bind?.(row.sessionId)
    const claudeId = randomUUID()
    await rememberClaudeProjectHistory(record.sessionId, claudeId)
    const result = searchResults()
    result.hits[0]!.sessionId = row.sessionId
    const page = listResult()
    page.sessions.push({ ...row, agent: 'claude', sessionId: claudeId })
    installOwnership({ sessionId: record.sessionId })
    expect(
      projectStructuredAiVaultSessions(page, () => true, false, 'paired-a').sessions
    ).toHaveLength(1)
    expect(projectStructuredAiVaultSessions(page, () => true, false, 'paired-b').sessions).toEqual(
      []
    )
    expect(finalizeUnprojectedSearchResponse(result, 'runtime')).toMatchObject({ hits: [] })
    installChats([{ ...record, providerHandleChain: [] }])
    expect(projectStructuredAiVaultSessions(page, () => true, false, 'paired-b').sessions).toEqual(
      []
    )
    expect(
      projectStructuredAiVaultSearchResponse(result, () => true, 'runtime', 'paired-b')
    ).toMatchObject({ hits: [] })
    setStructuredAgentSessionHost(null)
    expect(projectStructuredAiVaultSessions(page, () => true, false, 'paired-b').sessions).toEqual(
      []
    )
    disconnect()
    expect(finalizeUnprojectedSearchResponse(result, 'runtime')).toMatchObject({ hits: [] })
  })
})

it('rechecks every slow Vault frame for both readers across revocation and loss of history', async () => {
  await withRoots(async ({ create, disconnect }) => {
    const record = create('paired-a')
    const page = listResult()
    const row = page.sessions[0]!
    row.previewMessages = [{ role: 'user', text: 'private preview', timestamp: null }]
    const bind = await codexProjectContext(record, null)
    await bind?.(row.sessionId)
    installOwnership({ sessionId: record.sessionId, conversationName: 'private title' })
    const publicRow = {
      ...row,
      id: 'local:codex:ordinary',
      sessionId: 'ordinary',
      title: 'ordinary',
      previewMessages: [],
      filePath: '/ordinary',
      resumeCommand: 'codex resume ordinary'
    }
    const frames: { id: number; body: string }[] = []
    const windows = createBackendSyntheticSenderRegistry({
      send: (id, _channel, args) => frames.push({ id, body: JSON.stringify(args) })
    })
    const scan = startLocalAiVaultScanProgress(aiVaultLocalScanKey(), 'slow')
    const done = Promise.withResolvers<typeof page>()
    const listeners = [1, 2].map((id) => {
      const ready = Promise.withResolvers<void>()
      const result = listForVaultReader(
        windows.get(id),
        (sender) => (sender.id === 1 ? 'paired-a' : 'paired-b'),
        undefined,
        undefined,
        () => {
          ready.resolve()
          return done.promise
        }
      )
      return { ready: ready.promise, result }
    })
    try {
      await Promise.all(listeners.map((item) => item.ready))
      scan.partialSessions?.([row])
      expect(frames.map((frame) => frame.id)).toEqual([1])
      expect(frames[0]!.body).toContain('private preview')
      expect(frames[0]!.body).toContain('private title')
      frames.length = 0
      await invalidateProjectAdmission({ principal: 'paired-a' })
      scan.partialSessions?.([row])
      expect(frames).toEqual([])
      scan.partialSessions?.([row, publicRow])
      expect(frames.map((frame) => frame.id).sort()).toEqual([1, 2])
      for (const { body } of frames) {
        expect(body).toContain('ordinary')
        expect(body).not.toContain('private')
        expect(body).not.toContain(row.sessionId)
        expect(body).not.toContain(record.sessionId)
      }
      frames.length = 0
      disconnect()
      scan.partialSessions?.([row, publicRow])
      expect(frames).toEqual([])
    } finally {
      done.resolve(page)
      scan.finish(null)
      const responses = await Promise.all(listeners.map((item) => item.result))
      windows.dispose()
      expect(responses.map((result) => result.sessions)).toEqual([[], []])
    }
  })
})

it('reconciles an offline registry removal before restoring the first queued grant', async () => {
  await withRoots(async ({ create, file, runtime }) => {
    const dir = dirname(file)
    const before = new DeviceRegistry(dir)
    const owner = before.addDevice('A', 'runtime')
    const sibling = before.addDevice('B', 'runtime')
    before.updateLastSeen(owner.deviceId)
    before.updateLastSeen(sibling.deviceId)
    const a = create(owner.deviceId),
      b = create(sibling.deviceId),
      local = create('trusted-local:desktop')
    const permit = structuredClone(captureThreadAdmission(a)!)
    const path = join(dir, DEVICE_REGISTRY_FILENAME)
    const rows: { deviceId: string }[] = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify(rows.filter((item) => item.deviceId !== owner.deviceId)))
    const after = new DeviceRegistry(dir)
    restoreProjectDevices(runtime, after)
    expect(() => verifyThreadAdmission(permit, a)).toThrow('thread_directory_changed')
    const restarted = new Database(file)
    try {
      expect(
        [a, b, local].map((record) => readProjectRoot(restarted, record.sessionId).paused)
      ).toEqual([true, false, false])
    } finally {
      restarted.close()
    }
  })
})

it('fences archive and restore on a real git workspace without pausing cosmetic project updates', async () => {
  const { createStore, testState, closeTestStores } =
    await import('../persistence/persistence-test-harness')
  await withRoots(async ({ create, file }) => {
    testState.dir = dirname(file)
    const store = createStore()
    try {
      const workspaceId = 'repo::/work/tree'
      const locator = hostWorktreeTarget({ id: workspaceId, hostId: 'local' })
      store.setWorktreeMeta(locator, { isArchived: false })
      const active = create('desk', { kind: 'workspace', workspaceId })
      const first = captureThreadAdmission(active)!
      store.setWorktreeMeta(locator, { isArchived: true })
      expect(() => verifyThreadAdmission(first, active)).toThrow('thread_directory_changed')
      const archived = create('desk', { kind: 'workspace', workspaceId })
      const second = captureThreadAdmission(archived)!
      store.setWorktreeMeta(locator, { isArchived: false })
      expect(() => verifyThreadAdmission(second, archived)).toThrow('thread_directory_changed')
      const other = create('desk', { kind: 'project', projectId: 'unrelated' })
      const grant = captureThreadAdmission(other)!
      const project = {
        id: 'unrelated',
        displayName: 'Untouched',
        badgeColor: 'blue',
        updatedAt: 1,
        createdAt: 1,
        sourceRepoIds: []
      }
      applyProjectRecordUpdates(
        project,
        { badgeColor: 'green', repoIcon: { type: 'letters', text: 'U' } },
        () => {}
      )
      verifyThreadAdmission(grant, other)
      const db = new Database(file)
      try {
        expect(
          [active, archived, other].map((r) => readProjectRoot(db, r.sessionId).paused)
        ).toEqual([true, true, false])
      } finally {
        db.close()
      }
    } finally {
      await closeTestStores()
    }
  })
})

it('requires every project member to have a ready setup at the registered host path', () => {
  const repos = ['a', 'b'].map((id) => ({
    id,
    displayName: id,
    path: `/${id}`,
    badgeColor: 'blue',
    addedAt: 1
  }))
  const members = repos.map((row) => ({
    id: row.id,
    repoId: row.id,
    displayName: row.id,
    kind: 'git' as const
  }))
  const project = {
    id: 'pair',
    displayName: 'Pair',
    badgeColor: 'blue',
    updatedAt: 1,
    createdAt: 1,
    sourceRepoIds: ['a'],
    members
  }
  const setups = repos.map((row) => ({
    id: row.id,
    repoId: row.id,
    projectId: 'pair',
    hostId: 'local' as const,
    setupState: 'ready' as const,
    setupMethod: 'legacy-repo' as const,
    path: row.path,
    displayName: row.id,
    createdAt: 1,
    updatedAt: 1
  }))
  const ready = () =>
    projectContextRepos(project, 'local', setups, (id) => repos.find((repo) => repo.id === id))
  expect(ready()).toEqual(repos)
  setups[1]!.path = '/elsewhere'
  expect(ready()).toBeUndefined()
  setups.pop()
  expect(ready()).toBeUndefined()
})

it('checks only the target checkout when a merged project has different repo IDs across hosts', () => {
  // 两端共享项目 ID，远端不同路径和未完成的 setup 不能污染本机。
  const catalog = (id: string, hostId: 'local' | 'runtime:desk') => {
    const repo = {
      id,
      executionHostId: hostId,
      path: `/${id}`,
      displayName: id,
      badgeColor: 'blue',
      addedAt: 1
    }
    const project = {
      id: 'project',
      displayName: 'Project',
      badgeColor: 'blue',
      sourceRepoIds: [id],
      createdAt: 1,
      updatedAt: 1,
      members: [{ id: 'member', repoId: id, kind: 'git' as const, displayName: id }]
    }
    const setup = {
      id,
      hostId,
      repoId: id,
      memberId: 'member',
      projectId: project.id,
      path: repo.path,
      displayName: id,
      createdAt: 1,
      updatedAt: 1,
      setupMethod: 'legacy-repo' as const,
      setupState: hostId === 'local' ? ('ready' as const) : ('setting-up' as const)
    }
    return { repo, projects: [project], projectHostSetups: [setup] }
  }
  const local = catalog('a', 'local')
  const remote = catalog('b', 'runtime:desk')
  const repos = [local.repo, remote.repo]
  const { projects, projectHostSetups } = mergeFetchedProjectCompatibilityForHost({
    previous: local,
    fetched: remote,
    repos,
    hostId: 'runtime:desk'
  })
  const project = projects[0]!
  expect(project.sourceRepoIds.toSorted()).toEqual(['a', 'b'])
  const available = (host: string) =>
    projectContextRepos(project, host, projectHostSetups, (id) =>
      repos.find((repo) => repo.executionHostId === host && repo.id === id)
    )
  expect(available('local')).toEqual([local.repo])
  expect(available('runtime:desk')).toBeUndefined()
  local.repo.path = '/changed'
  expect(available('local')).toBeUndefined()
})
