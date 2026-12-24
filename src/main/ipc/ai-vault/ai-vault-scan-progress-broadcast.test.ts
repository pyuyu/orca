// @orca-isolated-worker -- The first history request must start before the database module loads.
import { expect, it } from 'vitest'
import { aiVaultSessionAt } from '../../../shared/ai-vault/session-display/ai-vault-session-test-fixture'
import { searchResults } from '../../../shared/ai-vault/search/ai-vault-search-test-fixture'
import { aiVaultLocalScanKey } from '../../../shared/ai-vault/scanning/ai-vault-local-scan-key'
import { startLocalAiVaultScanProgress } from '../../ai-vault/scan-lifecycle/ai-vault-local-scan-progress'
import { searchWithStructuredOwners } from '../../ai-vault/structured-sessions/structured-session-ownership'
import { createBackendSyntheticSenderRegistry } from '../../backend/backend-core-ipc-host'
import { installProjectHost } from '../../bots/bot-session-project-access'
import { constructOrchestrationDb } from '../../runtime/orchestration/db/orchestration-db-class'
import { listForVaultReader } from './ai-vault-scan-progress-broadcast'

it('waits for cold ownership before showing ordinary history, but never trusts missing proof', async () => {
  const frames: unknown[] = []
  const windows = createBackendSyntheticSenderRegistry({
    send: (_id, _channel, args) => frames.push(args[0])
  })
  const scan = startLocalAiVaultScanProgress(aiVaultLocalScanKey(), 'cold')
  let db: ReturnType<typeof constructOrchestrationDb> | undefined
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: these projections only access the real receipt database.
  const detach = installProjectHost({
    getOrchestrationDbForReceipts: () => (db ??= constructOrchestrationDb(':memory:'))
  } as never)
  try {
    const search = () =>
      searchWithStructuredOwners(async () => searchResults(), { opensChat: () => true })
    const page = { sessions: [aiVaultSessionAt('/ordinary')], issues: [], scannedAt: '' }
    const list = () =>
      listForVaultReader(
        windows.get(1),
        () => 'trusted-local:desktop',
        undefined,
        undefined,
        async () => {
          scan.partialSessions?.(page.sessions)
          return page
        }
      )
    const [firstPage, firstSearch] = await Promise.all([list(), search()])
    expect(firstPage.sessions).toEqual(page.sessions)
    expect(firstSearch).toMatchObject({ hits: [{ sessionId: 'host-session' }] })
    expect(db).toBeDefined()
    expect(frames).toEqual([
      { scanKey: aiVaultLocalScanKey(), scanId: 'cold', sessions: page.sessions }
    ])
    frames.length = 0
    detach()
    await expect(search()).resolves.toMatchObject({ hits: [] })
    await expect(list()).resolves.toMatchObject({ sessions: [] })
    expect(frames).toEqual([])
  } finally {
    detach()
    db?.close()
    scan.finish(null)
    windows.dispose()
  }
})
