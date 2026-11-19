import type { OrchestrationDb } from '../orchestration-db'

export type DispatchBriefOwnerKind = 'local' | 'remote_attachment'
export type TerminalDispatchKey = { ownerKind: DispatchBriefOwnerKind; dispatchId: string }
export type WorkerStallAdvisoryKind = 'worker_stalled_quota' | 'worker_idle_stall'
export type DispatchBrief = { task_id: string; body: string; created_at: string }
export type StallEpisode = {
  episode_seq: number
  last_any_output_at: number
  last_meaningful_activity_at: number
  last_notified_at: number | null
  last_advisory_kind: WorkerStallAdvisoryKind | null
  last_message_id: string | null
  last_mailbox_handle: string | null
  wake_pending: number
}
export type DispatchDeliveryState = 'accepted' | 'unobserved'

export function persistDispatchBrief(
  db: OrchestrationDb,
  key: TerminalDispatchKey,
  taskId: string,
  body: string
): string {
  db.db
    .prepare(
      `INSERT INTO dispatch_briefs (owner_kind, dispatch_id, task_id, body) VALUES (?, ?, ?, ?)
     ON CONFLICT(owner_kind, dispatch_id) DO NOTHING`
    )
    .run(key.ownerKind, key.dispatchId, taskId, body)
  const snapshot = getDispatchBrief(db, key)
  if (!snapshot || snapshot.task_id !== taskId || snapshot.body !== body) {
    throw new Error('The Dispatch brief already has a different snapshot.')
  }
  return snapshot.body
}

export function getDispatchBrief(
  db: OrchestrationDb,
  key: TerminalDispatchKey
): DispatchBrief | undefined {
  const row = db.db
    .prepare(
      'SELECT task_id, CAST(body AS BLOB) AS body, created_at FROM dispatch_briefs WHERE owner_kind = ? AND dispatch_id = ?'
    )
    .get(key.ownerKind, key.dispatchId)
  if (!row) {
    return undefined
  }
  // SQLite TEXT reads in node:sqlite stop at NUL; the blob projection preserves all UTF-8 bytes.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The SELECT names both TEXT fields and casts body to SQLite BLOB.
  const snapshot = row as Omit<DispatchBrief, 'body'> & { body: Uint8Array }
  return { ...snapshot, body: Buffer.from(snapshot.body).toString('utf8') }
}

export function recordTerminalDelivery(
  db: OrchestrationDb,
  key: TerminalDispatchKey,
  handle: string,
  state: DispatchDeliveryState
): void {
  db.db
    .prepare(
      `INSERT INTO dispatch_terminal_deliveries (owner_kind, dispatch_id, terminal_handle, delivery_state)
     VALUES (?, ?, ?, ?) ON CONFLICT(owner_kind, dispatch_id) DO NOTHING`
    )
    .run(key.ownerKind, key.dispatchId, handle, state)
}

export function readStallEpisode(db: OrchestrationDb, key: TerminalDispatchKey) {
  const row = db.db
    .prepare('SELECT * FROM dispatch_stall_episodes WHERE owner_kind = ? AND dispatch_id = ?')
    .get(key.ownerKind, key.dispatchId)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The episode columns come from the stall schema.
  return row as StallEpisode | undefined
}

export function writeStallEpisode(
  db: OrchestrationDb,
  key: TerminalDispatchKey,
  state: StallEpisode
): void {
  db.db
    .prepare(
      `INSERT INTO dispatch_stall_episodes (
       owner_kind, dispatch_id, episode_seq, last_any_output_at, last_meaningful_activity_at,
       last_notified_at, last_advisory_kind, last_message_id, last_mailbox_handle, wake_pending
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_kind, dispatch_id) DO UPDATE SET
       episode_seq = excluded.episode_seq, last_any_output_at = excluded.last_any_output_at,
       last_meaningful_activity_at = excluded.last_meaningful_activity_at,
       last_notified_at = excluded.last_notified_at, last_advisory_kind = excluded.last_advisory_kind,
       last_message_id = excluded.last_message_id, last_mailbox_handle = excluded.last_mailbox_handle,
       wake_pending = excluded.wake_pending, updated_at = datetime('now')`
    )
    .run(
      key.ownerKind,
      key.dispatchId,
      state.episode_seq,
      state.last_any_output_at,
      state.last_meaningful_activity_at,
      state.last_notified_at,
      state.last_advisory_kind,
      state.last_message_id,
      state.last_mailbox_handle,
      state.wake_pending
    )
}

export function ownerScopedDispatchGone(table: string): string {
  return `(${table}.owner_kind = 'local' AND NOT EXISTS (
    SELECT 1 FROM dispatch_contexts d WHERE d.id = ${table}.dispatch_id
  )) OR (${table}.owner_kind = 'remote_attachment' AND NOT EXISTS (
    SELECT 1 FROM remote_dispatch_attachments a WHERE a.dispatch_id = ${table}.dispatch_id
  ))`
}
