import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readBotHomeInstructions, botHomeWriter } from '../../../bots/bot-home-instruction-access'
import { rethrowAfterAgentSessionAcquisitionCleanup } from '../../../native-chat/agent-session-wire/termination/structured-agent-session-provider-exit-proof'
import { homeExitProven } from '../../../native-chat/agent-session-wire/acquisition/structured-agent-session-attach-failure'
import { CodexStructuredSessionTeardown } from '../session-lifecycle/codex-structured-session-teardown'
import { assert, describe, expect, it, vi } from 'vitest'
import type {
  CodexAppServerConnection,
  CodexAppServerConnectionHandlers
} from '../../app-server/codex-app-server-connection-types'
import * as processClose from '../../../provider-process/provider-process-close'
import { spawnCodexAppServerConnection } from '../../app-server/codex-app-server-connection'
import { CodexStructuredSessionAdapter } from '../session-lifecycle/codex-structured-session-adapter'
import { acquireCodexStructuredSession } from './codex-structured-session-acquire'
import {
  CodexAcquisitionRegistry,
  type CodexSession
} from '../session-lifecycle/codex-structured-session-state'
import { createCodexStructuredNotificationRetry } from '../session-lifecycle/codex-structured-notification-retry'
import { AgentModelCatalogStore } from '../../../native-chat/agent-model-catalog/agent-model-catalog-store'

const HOME_A = '/profiles/codex-a'
const HOME_B = '/profiles/codex-b'

function fakeConnection(
  relay?: Partial<NonNullable<CodexAppServerConnection['relay']>>
): CodexAppServerConnection {
  return {
    pid: 4242,
    closed: false,
    request: vi.fn(async (method: string) => {
      if (method === 'thread/resume' || method === 'thread/start') {
        return { thread: { id: 'thread-1', turns: [] }, model: 'gpt-5', serviceTier: null }
      }
      return {}
    }),
    notify: vi.fn(),
    respond: vi.fn(() => true),
    respondWithError: vi.fn(),
    close: vi.fn(async () => true),
    ...(relay
      ? {
          relay: {
            reattached: false,
            ownServer: true,
            releaseOutput: vi.fn(),
            endedWork: () => undefined,
            openWork: () => undefined,
            ...relay
          }
        }
      : {})
  }
}

// 同时暴露获取中的注册表，便于在建立连接后注入失败。
function startCodexAcquire(
  connection: CodexAppServerConnection,
  opened?: (handlers?: CodexAppServerConnectionHandlers) => void
) {
  const acquisitions = new CodexAcquisitionRegistry()
  const sessions = new Map<string, CodexSession>()
  const notificationRetries = createCodexStructuredNotificationRetry({
    sessionFor: (id) => sessions.get(id),
    translate: () => ({ accepted: true })
  })
  const acquisition = acquireCodexStructuredSession({
    input: {
      identity: {
        sessionId: 'session-codex',
        workspaceId: 'ws-1',
        hostId: 'local',
        agent: 'codex',
        providerHandle: null
      },
      fence: 3,
      spawnToken: 'spawn-3'
    },
    deps: {
      modelCatalog: new AgentModelCatalogStore(),
      resolveLaunch: async () => ({
        command: 'codex',
        args: ['app-server'],
        cwd: '/work',
        codexHome: HOME_B,
        resumeThreadId: 'thread-1'
      }),
      openConnection: async (_launch, handlers) => {
        await handlers?.onSpawned?.(4242)
        opened?.(handlers)
        return connection
      },
      readProcessStartTime: async () => 1_000,
      mintAcquisitionGeneration: () => 'gen-3',
      resolveAccountKind: (home) => (home === HOME_A ? 'managed' : 'system')
    },
    sessions,
    acquisitions,
    notificationRetries,
    deliver: (_window, _sessionId, event) => event(),
    handleServerRequest: vi.fn(),
    handleUnhandledFrame: vi.fn(),
    forceCloseUnexpected: vi.fn(async () => true)
  })
  return { acquisition, acquisitions, sessions }
}

describe('Codex reattach account attribution', () => {
  it.each([
    ['dedicated', { reattached: true }, HOME_A],
    ['pooled', { rebuilt: true, ownServer: false }, HOME_A],
    ['unknown', { reattached: true }, null],
    ['fresh relay', { reattached: false }, HOME_B],
    ['direct', undefined, HOME_B]
  ] as const)('opens the %s session under its proved account', async (_, relay, home) => {
    const {
      acquisition: pending,
      acquisitions,
      sessions
    } = startCodexAcquire(fakeConnection(relay))
    const acquisition = await pending
    if (home === HOME_B) {
      expect(acquisition.launchAccount).toEqual({
        kind: 'fresh',
        route: 'unknown',
        accountHome: { variable: 'CODEX_HOME', path: HOME_B }
      })
    } else {
      expect(acquisition.launchAccount).toEqual({ kind: 'kept' })
    }
    const id = 'session-codex'
    await acquisitions.get(id)!.open!({
      sessionId: id,
      fence: 3,
      acquisitionGeneration: acquisition.acquisitionGeneration,
      signal: new AbortController().signal,
      ...(home ? { accountHome: { variable: 'CODEX_HOME', path: home } } : {})
    })
    const session = sessions.get(id)
    expect(session?.codexHome).toBe(home)
    expect(session?.account).toBe(home === HOME_A ? 'managed' : home ? 'system' : undefined)
    expect(session?.catalogAccess?.accountHomePath).toBe(home ?? undefined)
  })
})

it('keeps the failed connection’s Home lease through duplicate cleanup until its own exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-killed-codex-'))
  try {
    const reader = await readBotHomeInstructions(dir, [])
    await reader.spawning()
    const sessionId = 'session-codex'
    let exit: CodexAppServerConnectionHandlers['onExit']
    const { acquisition, acquisitions, sessions } = startCodexAcquire(
      {
        ...fakeConnection(),
        closed: true,
        closeResult: { root: 'unverifiable', tree: null, killDelivered: true }
      },
      (handlers) => {
        exit = handlers?.onExit
      }
    )
    const failure = await acquisition.catch((error: unknown) => error)
    expect(failure).toMatchObject({ deathEvidenceKind: 'kill-delivered' })
    const teardown = new CodexStructuredSessionTeardown({
      acquisitions,
      sessions,
      forgetNotificationRetries: () => {}
    })
    let proven = false
    const adapter = { releaseAcquisition: () => teardown.close(sessionId) }
    for (let index = 0; index < 2; index++) {
      await expect(adapter.releaseAcquisition()).resolves.toBe(false)
      await expect(
        rethrowAfterAgentSessionAcquisitionCleanup(adapter, sessionId, failure, () => {
          proven = true
        })
      ).rejects.toMatchObject({ deathEvidenceKind: 'kill-delivered' })
    }
    // 即使路由已忘记旧会话，空路由的成功清理也不是这一代的退出证明。
    await expect(
      rethrowAfterAgentSessionAcquisitionCleanup(
        { releaseAcquisition: async () => true },
        sessionId,
        failure,
        () => {
          proven = true
        }
      )
    ).rejects.toBe(failure)
    expect(proven).toBe(false)
    await reader.release(proven || homeExitProven(failure, reader))
    await expect(botHomeWriter(dir, true)).rejects.toThrow('bot_context_home_in_use')
    await expect(readBotHomeInstructions(dir, [])).rejects.toThrow('bot_context_home_in_use')
    exit?.(new Error('child exited'), { expected: true })
    await expect.poll(() => readdir(dir)).toEqual([])
    await expect(adapter.releaseAcquisition()).resolves.toBe(true)
    const writer = await botHomeWriter(dir, true)
    await writer?.()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it.each(['onSpawned', 'initialize'])(
  'keeps the Home isolated until the rejected Codex child actually exits after %s',
  async (stage) => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-codex-home-'))
    const sessionId = 'session-codex'
    const accountId = 'test-account'
    const codexHome = join(dir, '.codex')
    // 仅控制终止回执。让真实子进程在重复清理后才收到 EOF，由生产连接观察退出。
    let finishChild: (() => Promise<void>) | undefined
    const close = vi
      .spyOn(processClose, 'closeProviderProcess')
      .mockImplementation(async ({ child, exitPromise }) => {
        finishChild = () => {
          child.stdin?.end()
          return exitPromise
        }
        return { root: 'live', tree: null, killDelivered: true }
      })
    try {
      vi.stubEnv('HOME', dir)
      vi.stubEnv('USERPROFILE', dir)
      const reader = await readBotHomeInstructions(dir, [])
      await reader.spawning()
      const adapter = new CodexStructuredSessionAdapter({
        resolveLaunch: async () => ({
          command: process.execPath,
          args: [
            '-e',
            "require('node:readline').createInterface({input:process.stdin}).on('line', line => {" +
              'const {id,method}=JSON.parse(line);console.log(JSON.stringify({id,error:{code:-32602,message:method}}))})'
          ],
          cwd: dir,
          env: { CODEX_HOME: codexHome },
          envToDelete: Object.keys(process.env).filter(
            (key) => /^(OPENAI_|CODEX_)/i.test(key) && key !== 'CODEX_HOME'
          ),
          codexHome,
          resumeThreadId: null,
          checkNamed: async () => {},
          launchAccount: { route: 'managed' as const, accountId, codexHome }
        }),
        openConnection: spawnCodexAppServerConnection,
        readProcessStartTime: async () => 1_000
      })
      const failure = await adapter
        .acquire({
          identity: {
            sessionId,
            workspaceId: 'ws-1',
            hostId: 'local',
            agent: 'codex',
            providerHandle: null
          },
          fence: 3,
          spawnToken: 'spawn-3',
          ...(stage === 'initialize' ? { targetAccount: { accountId, current: () => true } } : {}),
          onSpawned: async ({ pid }) => {
            if (stage === 'onSpawned') {
              throw new Error('identity write failed')
            }
            await reader.spawned(pid)
          }
        })
        .catch((error: unknown) => error)
      expect(failure).toMatchObject({
        deathEvidenceKind: 'kill-delivered',
        cause:
          stage === 'onSpawned'
            ? {
                name: 'CodexAppServerHandshakeExitUnprovenError',
                cause: { message: 'identity write failed' }
              }
            : { retry: 'never', cause: { method: 'initialize' } }
      })
      for (let i = 0; i < 2; i++) {
        await expect(adapter.releaseAcquisition({ sessionId })).resolves.toBe(false)
        await expect(
          rethrowAfterAgentSessionAcquisitionCleanup(adapter, sessionId, failure)
        ).rejects.toBe(failure)
      }
      // 清理本身也可能返回这次获取的失败，聚合两层错误后仍须等同一进程。
      const wrapped = await rethrowAfterAgentSessionAcquisitionCleanup(
        {
          releaseAcquisition: async () => {
            throw failure
          }
        },
        sessionId,
        new Error('attach failed')
      ).catch((error: unknown) => error)
      await reader.release(homeExitProven(wrapped, reader))
      await expect(botHomeWriter(dir, true)).rejects.toThrow('bot_context_home_in_use')
      await expect(readBotHomeInstructions(dir, [])).rejects.toThrow('bot_context_home_in_use')
      assert.isDefined(finishChild)
      await finishChild()
      finishChild = undefined
      await expect.poll(() => readdir(dir)).toEqual([])
      await expect(adapter.releaseAcquisition({ sessionId })).resolves.toBe(true)
      const writer = await botHomeWriter(dir, true)
      await writer?.()
      const next = await readBotHomeInstructions(dir, [])
      await next.release()
    } finally {
      close.mockRestore()
      vi.unstubAllEnvs()
      await finishChild?.()
      await rm(dir, { recursive: true, force: true })
    }
  }
)
