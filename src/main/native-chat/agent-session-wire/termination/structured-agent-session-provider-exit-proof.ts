import { isAgentSessionWireRefusalCode } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import {
  AgentSessionAcquisitionExitProvenError,
  AgentSessionAcquisitionExitUnprovenError,
  AgentSessionAcquisitionRootExitObservedError
} from '../acquisition/structured-agent-session-acquisition-errors'
import {
  AgentSessionAcquisitionRefusal,
  isAgentSessionPreSpawnError
} from '../providers/structured-agent-session-adapter-errors'
import type { StructuredAgentSessionAdapter } from '../providers/structured-agent-session-adapter'

export async function rethrowAfterAgentSessionAcquisitionCleanup(
  adapter: Pick<StructuredAgentSessionAdapter, 'releaseAcquisition'>,
  sessionId: string,
  cause: unknown,
  exited?: () => void
): Promise<never> {
  // 已发出终止信号时，按会话 ID 重查得到的空结果不能证明原进程退出。
  if (
    cause instanceof AgentSessionAcquisitionRootExitObservedError &&
    cause.deathEvidenceKind === 'kill-delivered'
  ) {
    if (cause.pendingExit?.aborted) {
      exited?.()
    }
    throw cause
  }
  let released: boolean
  try {
    released = (await adapter.releaseAcquisition?.({ sessionId })) === true
  } catch (cleanupError) {
    if (
      cleanupError instanceof AgentSessionAcquisitionExitProvenError ||
      (cleanupError instanceof AgentSessionAcquisitionRootExitObservedError &&
        cleanupError.deathEvidenceKind === 'exit-observed')
    ) {
      exited?.()
    }
    // Preserve observed-exit classification/diagnostics; attach the triggering failure as cause.
    throw cleanupError instanceof AgentSessionAcquisitionRootExitObservedError
      ? new AgentSessionAcquisitionRootExitObservedError(
          new AggregateError([cause, cleanupError], cleanupError.message),
          cleanupError.deathEvidenceKind,
          cleanupError.pendingExit
        )
      : new AgentSessionAcquisitionExitUnprovenError(
          new AggregateError([cause, cleanupError], 'agent session acquisition cleanup failed')
        )
  }
  if (released) {
    // 退出证明独立于对外保留的拒绝类型。
    exited?.()
    throw provenExitAcquisitionFailure(cause)
  }
  throw new AgentSessionAcquisitionExitUnprovenError(cause)
}

/** Preserve typed refusal/exit/store verdicts after cleanup proves the child gone. */
function provenExitAcquisitionFailure(cause: unknown): unknown {
  const classified =
    cause instanceof AgentSessionAcquisitionRefusal ||
    cause instanceof AgentSessionAcquisitionRootExitObservedError ||
    cause instanceof AgentSessionAcquisitionExitUnprovenError ||
    isAgentSessionPreSpawnError(cause) ||
    (cause instanceof Error && isAgentSessionWireRefusalCode(cause.message))
  return classified ? cause : new AgentSessionAcquisitionExitProvenError(cause)
}

/** Root exit or processless proof releases ownership; report descendant/bookkeeping failures after proof. */
export async function stopAgentSessionProviderRoot(
  stop: () => Promise<boolean>,
  report?: (error: Error) => void
): Promise<boolean | 'kill-delivered'> {
  try {
    return (await stop()) === true
  } catch (error) {
    if (
      error instanceof AgentSessionAcquisitionRootExitObservedError ||
      error instanceof AgentSessionAcquisitionExitProvenError
    ) {
      report?.(error)
      return error instanceof AgentSessionAcquisitionRootExitObservedError &&
        error.deathEvidenceKind === 'kill-delivered'
        ? 'kill-delivered'
        : true
    }
    if (isAgentSessionPreSpawnError(error)) {
      return true
    }
    throw error
  }
}
