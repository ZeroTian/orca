import { DISPATCH_BRIEF_ERROR_CODES } from '../../../../../shared/rpc-contract/orchestration/dispatch-brief-error-codes'
import { countAgentTuiInputLines } from '../../../../../shared/agent-launch/startup/agent-tui-input-clear'
import {
  dispatchExternalizationSettings,
  type OrchestrationStallSettings
} from '../../../../../shared/settings/orchestration-stall-settings'
import type { OrchestrationDb } from '../../db/orchestration-db'
import {
  persistDispatchBrief,
  recordTerminalDelivery,
  type DispatchDeliveryState,
  type TerminalDispatchKey
} from '../../db/dispatch-brief/dispatch-brief-store'
import { OrchestrationError } from '../../orchestration-error'
import { isAgentPromptStalledError } from '../../../terminal/input/agent-prompt-submission-verification'
import { sendAgentTurn, type TerminalTurnSend } from '../../turn-delivery/send-agent-turn'
import type { WorkerTerminalHostScope } from '../../../../../shared/orchestration/workers/worker-terminal-host-scope'
import { dispatchBriefDirectory, writeDispatchBriefFile } from './dispatch-brief-file-store'
import {
  renderCompactTerminalDispatchEnvelope,
  shouldExternalizeTerminalPreamble
} from './dispatch-brief-envelope'
import { terminalDispatchBriefCliUnavailable } from './terminal-dispatch-cli-availability'
import type { AgentPromptExpectedBinding } from '../../../terminal/input/agent-prompt-write-options'
import type { OrchestrationCliTarget } from './orchestration-cli-command'

export type TerminalDispatchRuntime = {
  getTerminalDispatchSettings?(): OrchestrationStallSettings | undefined
  getTerminalPromptRequestBinding?(handle: string): AgentPromptExpectedBinding | undefined
  getOrchestrationDispatchAuthority?(handle: string): {
    ptyId?: string
    hostScope?: WorkerTerminalHostScope
  } | null
  getTerminalOrchestrationCliTarget?(handle: string): OrchestrationCliTarget
  beginLiveDispatchOutputCapture?(key: TerminalDispatchKey, handle: string, ptyId: string): void
  discardLiveDispatchOutputCapture?(key: TerminalDispatchKey): void
  activateTerminalWorkerStallMonitor?(key: TerminalDispatchKey, handle: string): void
}

export async function prepareTerminalDispatchBody(args: {
  db: OrchestrationDb
  runtime: TerminalDispatchRuntime
  key: TerminalDispatchKey
  taskId: string
  body: string
  handle: string
  coordinator: string
  coordinatedFrom?: string
  devMode?: boolean
}): Promise<string> {
  const { db, runtime, key, taskId, body, handle } = args
  const settings = dispatchExternalizationSettings(runtime.getTerminalDispatchSettings?.())
  if (!settings.enabled || !shouldExternalizeTerminalPreamble(body, settings)) {
    return body
  }
  const authority = runtime.getOrchestrationDispatchAuthority?.(handle)
  if (terminalDispatchBriefCliUnavailable(authority?.ptyId)) {
    return body
  }
  try {
    persistDispatchBrief(db, key, taskId, body)
  } catch (error) {
    throw new OrchestrationError(
      DISPATCH_BRIEF_ERROR_CODES.persistFailed,
      'Could not save the Dispatch brief.',
      {
        ...key,
        taskId,
        effectsApplied: false,
        preambleBytes: Buffer.byteLength(body),
        preambleLines: countAgentTuiInputLines(body),
        reason: error instanceof Error ? error.message : String(error)
      }
    )
  }

  const dir = authority?.hostScope?.kind === 'local' ? dispatchBriefDirectory() : undefined
  const localFilePath = dir ? await writeDispatchBriefFile(dir, key, body) : undefined
  const cliTarget = runtime.getTerminalOrchestrationCliTarget?.(handle)
  return renderCompactTerminalDispatchEnvelope({
    ...args,
    dispatchId: key.dispatchId,
    cli: args.devMode ? 'orca-dev' : (cliTarget?.cliCommand ?? 'orca'),
    runsOnNativeWindows: cliTarget?.runsOnNativeWindows,
    localFilePath
  })
}

export async function deliverTerminalDispatch<T>(
  send: Omit<TerminalTurnSend<T>, 'runtime' | 'turn'> & {
    runtime: TerminalTurnSend<T>['runtime'] & TerminalDispatchRuntime
    body: string
    operationId: string
  } & Omit<Parameters<typeof prepareTerminalDispatchBody>[0], 'runtime'>
): Promise<T> {
  const { runtime, key, handle, beforeWrite, db } = send
  const expectedBinding = send.expectedBinding ?? tryReadExpectedBinding(runtime, handle)
  const body = await prepareTerminalDispatchBody(send)
  let opened = false
  let closed = false
  let receipt: T
  try {
    receipt = await sendAgentTurn({
      kind: 'terminal',
      runtime,
      handle,
      turn: { purpose: 'dispatch-preamble', body, operationId: send.operationId },
      signal: send.signal,
      onPermission: send.onPermission,
      withholdSubmitOnDialog: send.withholdSubmitOnDialog,
      expectedBinding,
      beforeWrite: runtime.beginLiveDispatchOutputCapture
        ? async (ptyId) => {
            await beforeWrite?.(ptyId)
            if (!closed && !opened) {
              opened = true
              try {
                runtime.beginLiveDispatchOutputCapture?.(key, handle, ptyId)
              } catch (error) {
                console.warn('[orchestration] Dispatch output capture could not start', error)
              }
            }
          }
        : beforeWrite
    })
  } catch (error) {
    closed = true
    if (
      opened &&
      (isAgentPromptStalledError(error) ||
        (error instanceof OrchestrationError && error.code === 'operation_unknown'))
    ) {
      markDelivery(db, runtime, key, handle, 'unobserved')
    } else if (opened) {
      runtime.discardLiveDispatchOutputCapture?.(key)
    }
    throw error
  }
  if (opened) {
    markDelivery(db, runtime, key, handle, 'accepted')
  }
  return receipt
}

function tryReadExpectedBinding(
  runtime: TerminalDispatchRuntime,
  handle: string
): AgentPromptExpectedBinding | undefined {
  try {
    return runtime.getTerminalPromptRequestBinding?.(handle)
  } catch {
    return undefined
  }
}

function markDelivery(
  db: OrchestrationDb,
  runtime: TerminalDispatchRuntime,
  key: TerminalDispatchKey,
  handle: string,
  state: DispatchDeliveryState
): void {
  try {
    recordTerminalDelivery(db, key, handle, state)
    runtime.activateTerminalWorkerStallMonitor?.(key, handle)
  } catch (error) {
    runtime.discardLiveDispatchOutputCapture?.(key)
    // An accepted paste cannot be retried just because the observation marker failed.
    console.warn('[orchestration] Dispatch delivery marker failed', error)
  }
}
