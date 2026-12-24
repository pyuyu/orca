import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, expect, it, vi } from 'vitest'
import { botHomeWriter, readBotHomeInstructions } from '../../../bots/bot-home-instruction-access'
import * as projects from '../../../bots/bot-session-project-access'
import { spawnCodexAppServerConnection } from '../../../codex/app-server/codex-app-server-connection'
import { CodexStructuredSessionAdapter } from '../../../codex/structured/session-lifecycle/codex-structured-session-adapter'
import * as processClose from '../../../provider-process/provider-process-close'
import { hostTestAttachParams } from '../host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createRestTestRig,
  REST_TEST_CALLER
} from '../host/testing/structured-agent-session-rest-test-rig.test-fixture'

it('releases only the failed child’s Home lease on exit even if both identity and settlement writes fail', async () => {
  const home = await mkdtemp(join(tmpdir(), 'orca-attach-home-'))
  const adapter = new CodexStructuredSessionAdapter({
    resolveLaunch: async () => ({
      command: process.execPath,
      args: ['-e', 'process.stdin.resume()'],
      cwd: home,
      codexHome: join(home, '.codex'),
      resumeThreadId: null
    }),
    openConnection: spawnCodexAppServerConnection,
    readProcessStartTime: async () => 1000
  })
  const rig = await createRestTestRig({ adapter })
  let finishChild: (() => Promise<void>) | undefined
  try {
    const sibling = await readBotHomeInstructions(home, [])
    await sibling.spawned(process.pid)
    const retained = await readdir(home)
    vi.spyOn(projects, 'holdProjectHome').mockResolvedValueOnce(
      await readBotHomeInstructions(home, [])
    )
    vi.spyOn(rig.store, 'commitProcessIdentity').mockRejectedValueOnce(new Error('identity failed'))
    vi.spyOn(rig.store, 'settleFailedAcquisition').mockRejectedValueOnce(
      new Error('settlement failed')
    )
    // 先返回信号送达回执，等宿主处理完双重失败再让子进程收到 EOF。
    vi.spyOn(processClose, 'closeProviderProcess').mockImplementation(
      async ({ child, exitPromise }) => {
        finishChild = () => {
          child.stdin?.end()
          return exitPromise
        }
        return { root: 'live', tree: null, killDelivered: true }
      }
    )

    await expect(
      rig.host.attach(REST_TEST_CALLER, hostTestAttachParams(null))
    ).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [
        { deathEvidenceKind: 'kill-delivered', cause: { cause: { message: 'identity failed' } } },
        { message: 'settlement failed' }
      ]
    })
    await expect(readBotHomeInstructions(home, [])).rejects.toThrow('bot_context_home_in_use')
    await expect(botHomeWriter(home, true)).rejects.toThrow('bot_context_home_in_use')
    assert.isDefined(finishChild)
    await finishChild()
    finishChild = undefined
    await expect.poll(() => readdir(home)).toEqual(retained)
    await sibling.verify()
    const next = await readBotHomeInstructions(home, [])
    await next.release()
    await expect(botHomeWriter(home, true)).rejects.toThrow('bot_context_home_in_use')
    await sibling.release()
    const release = await botHomeWriter(home, true)
    await release?.()
    expect(await readdir(home)).toEqual([])
  } finally {
    vi.restoreAllMocks()
    await finishChild?.()
    await rig.dispose()
    await rm(home, { recursive: true, force: true })
  }
})
