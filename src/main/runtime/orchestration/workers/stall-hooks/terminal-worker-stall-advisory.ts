import { createHash } from 'node:crypto'
import type { OrchestrationDb } from '../../db/orchestration-db'
import {
  writeStallEpisode,
  type StallEpisode,
  type TerminalDispatchKey,
  type WorkerStallAdvisoryKind
} from '../../db/dispatch-brief/dispatch-brief-store'
import { dispatchReportMailbox } from '../reports/dispatch-report-mailbox'
import type { StallDispatch } from './terminal-stall-dispatch'

function advisoryMessageAwaitingWake(db: OrchestrationDb, id: string | null) {
  const message = id ? db.getMessageById(id) : undefined
  if (
    !message ||
    message.read !== 0 ||
    (message.delivered_at !== null && (message.pointer_enter_pending ?? 0) === 0) ||
    (message.to_handle.startsWith('run:') && db.getPeerRun(message.to_handle.slice(4)))
  ) {
    return undefined
  }
  return message
}

export function persistStallAdvisory(args: {
  db: OrchestrationDb
  key: TerminalDispatchKey
  dispatch: StallDispatch
  state: StallEpisode
  handle: string
  kind: WorkerStallAdvisoryKind
  now: number
  label?: string
  excerpt?: string
}): StallEpisode {
  const { db, key, dispatch, state, handle, kind, now, label, excerpt } = args
  const id = `msg_stall_${createHash('sha256')
    .update(JSON.stringify([key.ownerKind, key.dispatchId, kind, state.episode_seq]))
    .digest('hex')
    .slice(0, 24)}`
  const silenceSeconds = Math.floor((now - state.last_any_output_at) / 1_000)
  const subject =
    kind === 'worker_stalled_quota'
      ? 'Worker paused after a quota error'
      : 'Worker has stopped producing output'
  const body = [
    `Dispatch ${key.dispatchId} for task ${dispatch.taskId} has had no terminal output for ${silenceSeconds} seconds.`,
    ...(label ? [`Quota pattern: ${label}`] : []),
    ...(excerpt ? [excerpt] : []),
    `Inspect: orchestration worker-read --dispatch ${key.dispatchId}`
  ].join('\n')
  const payload = JSON.stringify({
    advisory: true,
    advisoryKind: kind,
    ...key,
    taskId: dispatch.taskId,
    terminalHandle: handle,
    silenceSeconds,
    episodeSeq: state.episode_seq,
    ...(label ? { matchedPatternLabel: label } : {}),
    ...(excerpt ? { excerpt } : {})
  })
  const next = {
    ...state,
    last_notified_at: now,
    last_advisory_kind: kind,
    last_message_id: id,
    last_mailbox_handle: null,
    wake_pending: 0
  } satisfies StallEpisode
  if (!dispatch.local) {
    db.enqueueFederationRelay({
      dispatchId: key.dispatchId,
      direction: 'to_home',
      kind: 'escalation',
      messageId: id,
      payload: JSON.stringify({
        from: handle,
        subject,
        body,
        type: 'escalation',
        priority: 'high',
        threadId: null,
        payload
      })
    })
    writeStallEpisode(db, key, next)
    return next
  }

  const local = dispatch.local
  const message =
    db.getMessageById(id) ??
    db.insertMessage({
      id,
      from: handle,
      to: dispatchReportMailbox(db, local),
      subject,
      body,
      payload,
      type: 'escalation',
      priority: 'high',
      senderPaneKey: dispatch.paneKey,
      senderDispatchId: local.id,
      runId: local.run_id
    })
  const episode = {
    ...next,
    last_mailbox_handle: message.to_handle,
    wake_pending: advisoryMessageAwaitingWake(db, id) ? 1 : 0
  }
  writeStallEpisode(db, key, episode)
  return episode
}

const WAKE_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000]

export class StallAdvisoryWake {
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly db: OrchestrationDb,
    private readonly notify: (handle: string, type: string) => void,
    private readonly confirmed: () => void
  ) {}

  start(messageId: string | null): void {
    this.stop()
    if (messageId) {
      this.check(messageId, 0)
    }
  }

  stop(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private check(messageId: string, attempt: number): void {
    const pending = advisoryMessageAwaitingWake(this.db, messageId)
    if (!pending) {
      this.confirmed()
      return
    }
    try {
      this.notify(pending.to_handle, 'escalation')
    } catch (error) {
      console.warn('[orchestration] Could not wake the stalled worker supervisor', error)
    }
    const delay = WAKE_BACKOFF_MS[attempt]
    if (delay !== undefined) {
      this.timer = setTimeout(() => this.check(messageId, attempt + 1), delay)
      this.timer.unref()
    } else {
      this.timer = setTimeout(() => {
        if (!advisoryMessageAwaitingWake(this.db, messageId)) {
          this.confirmed()
        }
      }, WAKE_BACKOFF_MS.at(-1))
      this.timer.unref()
    }
  }
}
