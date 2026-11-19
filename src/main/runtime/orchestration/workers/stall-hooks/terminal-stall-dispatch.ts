import { isStructuredWorkerHandle } from '../../../../../shared/orchestration/workers/structured-worker-handle'
import type { TerminalDispatchKey } from '../../db/dispatch-brief/dispatch-brief-store'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type { DispatchContextRow } from '../../db/orchestration-records'

export type StallDispatch = {
  handle: string
  taskId: string
  paneKey: string
  processIncarnation: string
  hostScope: string | null
  local?: DispatchContextRow
}

const OPEN_START = ['starting', 'ready', 'start_unknown']

function acceptedInput(effects: string): boolean {
  try {
    const value: unknown = JSON.parse(effects)
    return (
      Array.isArray(value) &&
      value.some((effect) => effect?.kind === 'dispatch_input' && effect.state === 'accepted')
    )
  } catch {
    return false
  }
}

export function eligibleStallDispatch(
  db: OrchestrationDb,
  key: TerminalDispatchKey
): StallDispatch | undefined {
  const { ownerKind, dispatchId } = key
  const marker = db.db
    .prepare(
      'SELECT terminal_handle FROM dispatch_terminal_deliveries WHERE owner_kind = ? AND dispatch_id = ?'
    )
    .get(ownerKind, dispatchId)
  if (ownerKind === 'remote_attachment') {
    const row = db.getRemoteDispatchAttachment(dispatchId)
    if (
      row?.terminal_handle &&
      !isStructuredWorkerHandle(row.terminal_handle) &&
      row.pane_key &&
      row.process_incarnation &&
      OPEN_START.includes(row.state) &&
      (marker || (row.state !== 'starting' && acceptedInput(row.effects)))
    ) {
      return {
        handle: row.terminal_handle,
        taskId: row.task_id,
        paneKey: row.pane_key,
        processIncarnation: row.process_incarnation,
        hostScope: db.getWorkerTerminalResourceByOwner(dispatchId)?.host_scope ?? null
      }
    }
    return undefined
  }
  const row = db.getDispatchContextById(dispatchId)
  const worker = db.getWorkerDispatch(dispatchId)
  if (
    row?.assignee_handle &&
    !isStructuredWorkerHandle(row.assignee_handle) &&
    row.assignee_orca_session_id === null &&
    row.assignee_pane_key &&
    row.process_incarnation &&
    (row.status === 'pending' || row.status === 'dispatched') &&
    (!worker || OPEN_START.includes(worker.state)) &&
    (marker || (worker && worker.state !== 'starting' && acceptedInput(worker.effects)))
  ) {
    return {
      handle: row.assignee_handle,
      taskId: row.task_id,
      paneKey: row.assignee_pane_key,
      processIncarnation: row.process_incarnation,
      hostScope: row.host_scope,
      local: row
    }
  }
  return undefined
}

export function* activeStallDispatchKeys(db: OrchestrationDb): Generator<TerminalDispatchKey> {
  const rows = db.db
    .prepare(`
    SELECT 'local' AS owner_kind, d.id AS dispatch_id FROM dispatch_contexts d
    WHERE d.status IN ('pending', 'dispatched') AND d.assignee_orca_session_id IS NULL
      AND (EXISTS (SELECT 1 FROM dispatch_terminal_deliveries m WHERE m.owner_kind = 'local' AND m.dispatch_id = d.id)
        OR EXISTS (SELECT 1 FROM worker_dispatches w WHERE w.dispatch_id = d.id AND w.state IN ('ready', 'start_unknown')))
    UNION ALL
    SELECT 'remote_attachment', a.dispatch_id FROM remote_dispatch_attachments a
    WHERE a.state IN ('starting', 'ready', 'start_unknown')
  `)
    .all()
  for (const { owner_kind, dispatch_id } of rows) {
    if (
      (owner_kind === 'local' || owner_kind === 'remote_attachment') &&
      typeof dispatch_id === 'string'
    ) {
      yield { ownerKind: owner_kind, dispatchId: dispatch_id }
    }
  }
}
