import { loadOrchestrationDbClass } from '../../runtime/orchestration/db/orchestration-db-class'
import {
  OPENS_EVERY_STRUCTURED_CHAT,
  projectStructuredAiVaultSessions
} from '../../ai-vault/structured-sessions/structured-session-ownership'
import type {
  AiVaultListArgs,
  AiVaultListResult
} from '../../../shared/ai-vault/contracts/ai-vault-types'
import { aiVaultLocalScanKey } from '../../../shared/ai-vault/scanning/ai-vault-local-scan-key'
import {
  LOCAL_EXECUTION_HOST_ID,
  requestedExecutionHostScope
} from '../../../shared/execution-host/execution-host'
import {
  AI_VAULT_SCAN_PARTIAL_SESSIONS_CHANNEL,
  type AiVaultScanProgressUpdate
} from '../../../shared/ai-vault/scanning/ai-vault-scan-progress'
import type { IpcHandleListener, IpcHandleRegistrar } from '../lazy-ipc-handle-group'
import {
  localAiVaultScanProgress,
  onLocalAiVaultScanPartialSessions,
  onLocalAiVaultScanProgress
} from '../../ai-vault/scan-lifecycle/ai-vault-local-scan-progress'

let unsubscribeProgress: (() => void) | null = null
type Sender = Parameters<IpcHandleListener>[0]['sender']
export type ScanReader = (sender: Sender) => string | null

/** Windows receive keyed changes; a late opener asks for its own scan entry. */
export function registerAiVaultScanProgressBroadcast(
  ipc: IpcHandleRegistrar,
  broadcast: (update: AiVaultScanProgressUpdate) => void
): void {
  ipc.handle('aiVault:getScanProgress', (_event, scanKey: string) =>
    localAiVaultScanProgress(scanKey)
  )
  unsubscribeProgress?.()
  unsubscribeProgress = onLocalAiVaultScanProgress(broadcast)
}

// 增量正文只发给正在请求同一范围的窗口，每帧按当前接收者重新查询归属。
export async function listForVaultReader(
  sender: Sender,
  resolve: ScanReader | undefined,
  args: AiVaultListArgs | undefined,
  signal: AbortSignal | undefined,
  list: () => Promise<AiVaultListResult>
) {
  await loadOrchestrationDbClass()
  const reader = () =>
    signal?.aborted || !resolve || sender.isDestroyed() ? null : resolve(sender)
  const key = aiVaultLocalScanKey(args)
  const stop =
    requestedExecutionHostScope(args?.executionHostScope) === LOCAL_EXECUTION_HOST_ID
      ? onLocalAiVaultScanPartialSessions((frame) => {
          if (frame.scanKey !== key) {
            return
          }
          try {
            const principal = reader()
            if (!principal) {
              return
            }
            const { sessions } = projectStructuredAiVaultSessions(
              { sessions: frame.sessions, issues: [], scannedAt: '' },
              OPENS_EVERY_STRUCTURED_CHAT,
              false,
              principal
            )
            if (sessions.length) {
              sender.send(AI_VAULT_SCAN_PARTIAL_SESSIONS_CHANNEL, { ...frame, sessions })
            }
          } catch {
            // 单个接收者失效或归属不明不应中断其它窗口的扫描。
          }
        })
      : undefined
  try {
    const result = await list()
    return projectStructuredAiVaultSessions(result, OPENS_EVERY_STRUCTURED_CHAT, true, reader())
  } finally {
    stop?.()
  }
}
