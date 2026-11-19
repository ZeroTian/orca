import { isEquivalentPaneKey } from '../../../../orchestration/db/pane-key-match'
import { DISPATCH_BRIEF_ERROR_CODES } from '../../../../../../shared/rpc-contract/orchestration/dispatch-brief-error-codes'
import type { z } from 'zod'
import type { DispatchShowParams } from '../../../../../../shared/rpc-contract/orchestration/orchestration-params'
import type { DispatchContextRow } from '../../../../orchestration/db/orchestration-records'
import type { OrchestrationSessionCaller } from '../../../../orchestration/addressing/orchestration-caller-identity'
import { getRemoteDispatch } from '../../../../orchestration/db/remote-owned/remote-dispatch-records'
import { getRemoteRunLink } from '../../../../orchestration/db/remote-owned/remote-run-links'
import {
  getDispatchBrief,
  type TerminalDispatchKey
} from '../../../../orchestration/db/dispatch-brief/dispatch-brief-store'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import type { OrchestrationAccessRuleInput } from './orchestration-method-access'
import type { OrcaRuntimeService } from '../../../../orca-runtime'

type BriefReadGrant =
  | { mode: 'task_preview' }
  | { mode: 'dispatch_brief'; key: TerminalDispatchKey }
  | { mode: 'dispatch_brief_forward'; dispatchId: string; runId: string }

type TerminalCaller = NonNullable<
  ReturnType<OrcaRuntimeService['verifyDispatchBriefTerminalCaller']>
>

function ownsLocalDispatch(
  row: DispatchContextRow | undefined,
  verified: TerminalCaller | null,
  session: OrchestrationSessionCaller | undefined
): boolean {
  return (
    !!row &&
    (row.status === 'pending' || row.status === 'dispatched') &&
    (session
      ? row.assignee_orca_session_id === session.orcaSessionId
      : !!verified &&
        !!row.assignee_pane_key &&
        isEquivalentPaneKey(row.assignee_pane_key, verified.paneKey) &&
        row.process_incarnation === verified.processIncarnation &&
        row.host_scope === JSON.stringify(verified.hostScope) &&
        (!row.launch_token_hash || row.launch_token_hash === verified.launchTokenHash))
  )
}

function forbidden(): never {
  throw new OrchestrationError('forbidden', 'This caller cannot read the Dispatch brief.')
}

export function dispatchBriefReadAccess({
  params,
  ctx
}: OrchestrationAccessRuleInput<z.infer<typeof DispatchShowParams>>): BriefReadGrant {
  const { dispatch: dispatchId, ownerKind } = params
  if (!dispatchId || params.brief !== true) {
    return { mode: 'task_preview' }
  }
  const { runtime, orchestrationCaller: caller, orchestrationCompatibilityEvidence: evidence } = ctx
  const db = runtime.getOrchestrationDb()
  const local = db.getDispatchContextById(dispatchId)
  const grant = (kind: TerminalDispatchKey['ownerKind']): BriefReadGrant => ({
    mode: 'dispatch_brief',
    key: { ownerKind: kind, dispatchId }
  })
  if (caller?.kind === 'peer') {
    return ownerKind !== 'remote_attachment' && local?.run_id === caller.peerRun.run_id
      ? grant('local')
      : forbidden()
  }
  if (
    ctx.plugin ||
    ctx.clientKind === 'mobile' ||
    (ctx.callerScope && ctx.callerScope.kind !== 'owner')
  ) {
    return forbidden()
  }

  // The local owner socket grants OS-user access. Once it carries terminal evidence, require a
  // verified live process and restrict hookless receipts to their own Dispatch.
  const verified = !caller && evidence ? runtime.verifyDispatchBriefTerminalCaller(evidence) : null
  if (evidence !== undefined && !caller && !verified) {
    return forbidden()
  }
  const callerKey = caller ?? (verified ? { ...verified, orcaSessionId: null } : null)
  const remote = ownerKind !== 'remote_attachment' ? getRemoteDispatch(db, dispatchId) : undefined
  if (remote && getRemoteRunLink(db, remote.conversation_id)) {
    if (
      callerKey &&
      (verified?.selfDispatchOnly || !db.getCoordinatedRun(callerKey, remote.run_id))
    ) {
      return forbidden()
    }
    return { mode: 'dispatch_brief_forward', dispatchId, runId: remote.run_id }
  }

  const attachment = ownerKind !== 'local' ? db.getRemoteDispatchAttachment(dispatchId) : undefined
  if (callerKey) {
    if (ownerKind !== 'remote_attachment' && ownsLocalDispatch(local, verified, caller)) {
      return grant('local')
    }
    if (
      verified &&
      attachment &&
      ['starting', 'ready', 'start_unknown'].includes(attachment.state) &&
      db.isRemoteAttachmentProcessCurrent({ dispatchId, ...verified })
    ) {
      return grant('remote_attachment')
    }
    if (
      ownerKind !== 'remote_attachment' &&
      local &&
      !verified?.selfDispatchOnly &&
      (db.getCoordinatedRun(callerKey, local.run_id) ||
        (local.creator_dispatch_id &&
          ownsLocalDispatch(
            db.getDispatchContextById(local.creator_dispatch_id),
            verified,
            caller
          )))
    ) {
      return grant('local')
    }
    return forbidden()
  }
  if (ownerKind) {
    return grant(ownerKind)
  }
  const hasLocal = local || getDispatchBrief(db, { ownerKind: 'local', dispatchId })
  const hasAttachment =
    attachment || getDispatchBrief(db, { ownerKind: 'remote_attachment', dispatchId })
  if (hasLocal && hasAttachment) {
    throw new OrchestrationError(
      DISPATCH_BRIEF_ERROR_CODES.ambiguousOwner,
      'Specify --owner-kind to pick the Dispatch brief.'
    )
  }
  if (hasLocal || hasAttachment) {
    return grant(hasLocal ? 'local' : 'remote_attachment')
  }
  if (db.getFederatedDispatch(dispatchId)) {
    throw new OrchestrationError(
      DISPATCH_BRIEF_ERROR_CODES.storedOnExecutionHost,
      'Read the Dispatch brief on its execution host.'
    )
  }
  throw new OrchestrationError('dispatch_not_found', 'Dispatch not found.')
}
