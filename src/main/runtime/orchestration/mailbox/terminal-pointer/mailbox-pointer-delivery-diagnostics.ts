import { recordCoalescedDurableCrashBreadcrumb } from '../../../../crash-reporting/breadcrumbs/durable-crash-breadcrumb'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type { OrchestrationMailboxTerminal } from '../routing/mailbox-owner'

type MailboxPointerGate =
  | 'no_terminal'
  | 'not_taking_input'
  | 'no_mailbox_owner'
  | 'error'
  | 'not_taking_input_or_unsettled'
  | 'flight_in_progress'
  | 'active_watermark'
  | 'unfiltered_waiter'
  | 'absence_probe_deferred'
  | 'owner_mismatch'
  | 'write_refused'
  | 'write_unverifiable'

type MailboxPointerGateContext = {
  handle: string
  terminal?: OrchestrationMailboxTerminal
  ptyId?: string
  refusalKind?: string
  writeReason?: string
}

const BREADCRUMB_NAME = 'mailbox_pointer_delivery_gate'

export function recordMailboxPointerDeliveryGate(
  reason: MailboxPointerGate,
  {
    handle,
    terminal,
    ptyId = terminal?.ptyId,
    refusalKind,
    writeReason
  }: MailboxPointerGateContext,
  readDbBeforeMailSelection?: () => OrchestrationDb | null
): void {
  try {
    if (
      readDbBeforeMailSelection &&
      !readDbBeforeMailSelection()?.getMailboxesWithPointerWork([handle]).has(handle)
    ) {
      return
    }
    recordCoalescedDurableCrashBreadcrumb({
      name: BREADCRUMB_NAME,
      coalesceKey: `${BREADCRUMB_NAME}:${reason}:${handle}:${ptyId ?? ''}:${refusalKind ?? ''}`,
      minIntervalMs: 60_000,
      data: {
        reason,
        handle,
        ...(ptyId !== undefined && { ptyId }),
        ...(terminal && {
          terminalHandle: terminal.handle,
          lastAgentStatus: terminal.lastAgentStatus,
          lastAgentStatusObservedLive: terminal.lastAgentStatusObservedLive
        }),
        ...(refusalKind && { refusalKind }),
        ...(writeReason && { writeReason })
      }
    })
  } catch {
    // Diagnostics must not interfere with delivery or its recovery.
  }
}
