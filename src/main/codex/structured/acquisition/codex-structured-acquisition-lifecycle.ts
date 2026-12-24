import {
  agentSessionFailureFact,
  providerDiagnosticOf
} from '../../../../shared/agent-session/failures/agent-session-failure'
import { providerSpawnAbsent } from '../../../provider-process/provider-executable-missing'
import { providerOutcomeLost } from '../../../provider-process/provider-process-exit-status'
import { providerStartupFailureFact } from '../../../native-chat/agent-session-wire/startup/structured-agent-session-failure-text'
import { cancelProcessAcquisition } from '@orca/process-host/cancel-process-acquisition'
import {
  AgentSessionAcquisitionExitUnprovenError,
  AgentSessionAcquisitionRootExitObservedError
} from '../../../native-chat/agent-session-wire/acquisition/structured-agent-session-acquisition-errors'
import { isCodexAppServerHandshakeExitUnprovenError } from '../../app-server/codex-app-server-handshake-exit-proof'
import { CodexAcquisitionWindow } from '../acquisition/codex-structured-acquisition-window'
import { snapshotCodexCliFreshness } from '../launch/codex-launched-cli-freshness'
import type {
  CodexAcquisitionAttempt,
  CodexAcquisitionRegistry
} from '../session-lifecycle/codex-structured-session-state'

export function createCodexAcquisitionAttempt(): CodexAcquisitionAttempt {
  let finish = (): void => {}
  const finished = new Promise<void>((resolve) => {
    finish = resolve
  })
  return {
    window: new CodexAcquisitionWindow(),
    freshness: snapshotCodexCliFreshness(),
    cancelled: false,
    exitProven: false,
    finished,
    finish
  }
}

export async function stopSupersededCodexAcquisition(input: {
  sessionId: string
  registry: CodexAcquisitionRegistry
  replacement: CodexAcquisitionAttempt
  previous: CodexAcquisitionAttempt | undefined
}): Promise<void> {
  try {
    if (!(await cancelCodexAcquisitionAttempt(input.previous))) {
      throw new AgentSessionAcquisitionExitUnprovenError(
        new Error(`codex acquisition for session ${input.sessionId} could not be stopped`)
      )
    }
  } catch (error) {
    if (input.previous) {
      input.registry.restoreIfCurrent(input.sessionId, input.replacement, input.previous)
    }
    throw error
  }
}

export async function closeFailedCodexAcquisition(input: {
  sessionId: string
  registry: CodexAcquisitionRegistry
  attempt: CodexAcquisitionAttempt
  cause: unknown
  dispose: () => void
}): Promise<never> {
  if (isCodexAppServerHandshakeExitUnprovenError(input.cause)) {
    input.attempt.window.connection = input.cause.connection
  }
  input.dispose()
  try {
    if (!(await input.registry.closeFailedAttempt(input.sessionId, input.attempt))) {
      throw new AgentSessionAcquisitionExitUnprovenError(input.cause)
    }
  } catch (cleanupError) {
    if (cleanupError instanceof AgentSessionAcquisitionExitUnprovenError) {
      throw cleanupError
    }
    throw new AgentSessionAcquisitionExitUnprovenError(
      new AggregateError([input.cause, cleanupError], 'codex acquisition cleanup failed')
    )
  }
  if (input.attempt.pendingExit && !input.attempt.pendingExit.signal.aborted) {
    throw new AgentSessionAcquisitionRootExitObservedError(
      input.cause,
      'kill-delivered',
      input.attempt.pendingExit.signal
    )
  }
  throw input.cause
}

// 同一 sessionId 可以复用，只有原连接的退出证明能解除隔离。
export function waitingForRootExit(
  registry: CodexAcquisitionRegistry,
  sessionId: string,
  attempt: CodexAcquisitionAttempt
) {
  const result = attempt.window.connection?.closeResult
  if (result?.root === 'exited') {
    attempt.pendingExit?.abort()
    return false
  }
  if (!attempt.pendingExit && result?.killDelivered) {
    attempt.pendingExit = new AbortController()
    attempt.pendingExit.signal.addEventListener(
      'abort',
      () => {
        attempt.exitProven = true
        registry.deleteIfCurrent(sessionId, attempt)
      },
      { once: true }
    )
  }
  return !!attempt.pendingExit && !attempt.pendingExit.signal.aborted
}

export async function cancelCodexAcquisitionAttempt(
  attempt: CodexAcquisitionAttempt | undefined,
  requestedClose = true
): Promise<boolean> {
  if (!attempt) {
    return true
  }
  const closed = await cancelProcessAcquisition({
    cancel: () => {
      attempt.historyCatchUp?.abort()
      attempt.cancelled = true
      attempt.requestedClose = requestedClose
    },
    connection: () => attempt.window.connection,
    exitProven: () => attempt.exitProven,
    finished: attempt.finished
  })
  if (attempt.pendingExit && !attempt.pendingExit.signal.aborted) {
    if (attempt.window.connection?.closeResult?.root !== 'exited') {
      return false
    }
    attempt.pendingExit.abort()
  }
  if (closed) {
    attempt.exitProven = true
    attempt.dispose?.()
  }
  return closed
}

export function codexAcquisitionOutcomeLost(
  error: Error,
  connection?: { readonly relay?: { outcomeLost?: () => boolean } } | null
): { outcomeLost?: true } {
  return providerOutcomeLost(error) || connection?.relay?.outcomeLost?.()
    ? { outcomeLost: true as const }
    : {}
}

/** Lost transport outcomes cannot be attributed to the agent. */
export function codexAcquisitionExitFailure(error: Error, cancelled: boolean) {
  if (cancelled || providerOutcomeLost(error)) {
    return agentSessionFailureFact('hostFault')
  }
  return providerSpawnAbsent(error)
    ? providerStartupFailureFact(error)
    : agentSessionFailureFact('providerExited', { detail: providerDiagnosticOf(error) })
}
