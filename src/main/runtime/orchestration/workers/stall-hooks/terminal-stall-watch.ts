import type { OrchestrationWorkerStallHookSettings } from '../../../../../shared/settings/orchestration-stall-settings'
import type { RuntimeTerminalRead } from '../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import type { WorkerTerminalHostScope } from '../../../../../shared/orchestration/workers/worker-terminal-host-scope'
import type { OrchestrationDb } from '../../db/orchestration-db'
import {
  writeStallEpisode,
  type StallEpisode,
  type TerminalDispatchKey
} from '../../db/dispatch-brief/dispatch-brief-store'
import { LiveDispatchOutputRing } from './live-dispatch-output-ring'
import { StallAdvisoryWake, persistStallAdvisory } from './terminal-worker-stall-advisory'
import { inspectStallOutput, meaningfulLiveToken } from './terminal-stall-screen-provenance'
import type { StallDispatch } from './terminal-stall-dispatch'

const WRITE_BACKOFF_MS = [2_000, 5_000, 10_000]
const WAIT_RECHECK_MS = 30_000

export type StallTerminal = {
  ptyId: string
  paneKey: string | null
  processIncarnation: string | null
  hostScope: WorkerTerminalHostScope
}

export type TerminalStallWatchDeps = {
  db: OrchestrationDb
  settings(): OrchestrationWorkerStallHookSettings
  subscribeRaw(ptyId: string, listener: (data: string) => void): () => void
  subscribeExit(ptyId: string, listener: () => void): () => void
  readScreen(handle: string): Promise<RuntimeTerminalRead>
  outputSequence(ptyId: string): number
  lifecycleGeneration(ptyId: string): number
  isWaitingForMail(mailbox: string): boolean
  notify(handle: string, type: string): void
  validate(): { dispatch: StallDispatch; status: 'live' | 'suspended' } | null
  remove(): void
}

export class TerminalStallWatch {
  readonly ring = new LiveDispatchOutputRing()
  private unsubscribeRaw: (() => void) | undefined
  private unsubscribeExit: (() => void) | undefined
  private timer: NodeJS.Timeout | undefined
  private readonly wake: StallAdvisoryWake
  private activityTimer: NodeJS.Timeout | undefined
  private writeRetry = 0
  private quotaChecked = false
  private lastToken: string | undefined
  private latestChunk = ''
  private active = false
  private disposed = false
  private suspended = false
  private checking = false

  constructor(
    readonly key: TerminalDispatchKey,
    readonly handle: string,
    readonly ptyId: string,
    private episode: StallEpisode,
    private readonly deps: TerminalStallWatchDeps
  ) {
    this.wake = new StallAdvisoryWake(deps.db, deps.notify, () => {
      if (this.validate()) {
        this.episode.wake_pending = 0
        this.save()
      }
    })
  }

  subscribe(): void {
    this.unsubscribeRaw = this.deps.subscribeRaw(this.ptyId, (data) => this.onLiveData(data))
    const disposeExit = this.deps.subscribeExit(this.ptyId, () => this.deps.remove())
    if (this.disposed) {
      disposeExit()
    } else {
      this.unsubscribeExit = disposeExit
    }
  }

  activate(): void {
    if (this.active || this.disposed || !this.validate()) {
      return
    }
    this.active = true
    this.save()
    this.wake.start(this.episode.wake_pending ? this.episode.last_message_id : null)
    this.reconcile()
  }

  dispose(preserve: boolean): void {
    if (preserve && this.active) {
      this.save()
    }
    this.disposed = true
    clearTimeout(this.timer)
    this.wake.stop()
    clearTimeout(this.activityTimer)
    this.unsubscribeRaw?.()
    this.unsubscribeExit?.()
  }

  reconcile(): void {
    if (this.active && this.validate()?.status === 'live' && !this.checking) {
      this.schedule()
    }
  }

  private get lastAdvisory() {
    return this.episode.last_notified_at !== null &&
      this.episode.last_meaningful_activity_at <= this.episode.last_notified_at
      ? this.episode.last_advisory_kind
      : null
  }

  private validate() {
    const current = this.deps.validate()
    if (!current) {
      this.deps.remove()
      return null
    }
    this.suspended = current.status === 'suspended'
    if (this.suspended) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    return current
  }

  private save(): void {
    try {
      writeStallEpisode(this.deps.db, this.key, this.episode)
    } catch (error) {
      console.warn('[orchestration] Could not persist a Dispatch stall episode', error)
    }
  }

  private onLiveData(data: string): void {
    if (this.suspended || !data.length) {
      return
    }
    this.latestChunk = data.slice(-8_192)
    this.episode.last_any_output_at = Date.now()
    const quotaWasChecked = this.quotaChecked
    const token = this.lastAdvisory ? meaningfulLiveToken(data) : undefined
    const recovered = token !== undefined && token !== this.lastToken
    this.quotaChecked = false
    this.writeRetry = 0
    if (recovered) {
      this.lastToken = token
      this.ring.resetForNewEpisode()
      this.episode.episode_seq += 1
      this.episode.last_meaningful_activity_at = Math.max(
        this.episode.last_any_output_at,
        (this.episode.last_notified_at ?? 0) + 1
      )
      this.save()
    }
    this.ring.append(data)
    if (this.active) {
      this.scheduleActivitySave()
      if (!this.checking && (recovered || quotaWasChecked || !this.timer)) {
        this.schedule()
      }
    }
  }

  private scheduleActivitySave(): void {
    if (this.activityTimer) {
      return
    }
    this.activityTimer = setTimeout(() => {
      this.activityTimer = undefined
      if (!this.validate()) {
        return
      }
      if (!this.lastAdvisory && meaningfulLiveToken(this.latestChunk)) {
        this.episode.last_meaningful_activity_at = Math.max(
          this.episode.last_meaningful_activity_at,
          this.episode.last_any_output_at
        )
      }
      this.save()
    }, 2_000)
    this.activityTimer.unref()
  }

  private schedule(delay?: number): void {
    clearTimeout(this.timer)
    this.timer = undefined
    if (
      this.disposed ||
      this.suspended ||
      (this.lastAdvisory === 'worker_idle_stall' && delay === undefined)
    ) {
      return
    }
    const settings = this.deps.settings()
    const threshold =
      this.lastAdvisory || this.quotaChecked
        ? settings.idleSilenceMs
        : Math.min(settings.idleSilenceMs, settings.quotaSilenceMs)
    const cooldown =
      this.episode.last_notified_at === null
        ? 0
        : this.episode.last_notified_at + settings.notifyCooldownMs
    const due = Math.max(this.episode.last_any_output_at + threshold, cooldown)
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        this.checking = true
        void this.inspect()
          .catch((error) => {
            console.warn('[orchestration] Dispatch stall check failed', error)
            this.schedule(WAIT_RECHECK_MS)
          })
          .finally(() => {
            this.checking = false
          })
      },
      delay ?? Math.max(0, due - Date.now())
    )
    this.timer.unref()
  }

  private async inspect(): Promise<void> {
    const current = this.validate()
    if (current?.status !== 'live' || this.lastAdvisory === 'worker_idle_stall') {
      return
    }
    const settings = this.deps.settings()
    const now = Date.now()
    const silence = now - this.episode.last_any_output_at
    const quota = !this.lastAdvisory && !this.quotaChecked && silence >= settings.quotaSilenceMs
    const idle = silence >= settings.idleSilenceMs
    if (
      (!quota && !idle) ||
      (this.episode.last_notified_at !== null &&
        now < this.episode.last_notified_at + settings.notifyCooldownMs)
    ) {
      this.save()
      this.schedule()
      return
    }
    const { db } = this.deps
    const { dispatchId, ownerKind } = this.key
    const federatedWait =
      ownerKind === 'remote_attachment' && db.hasPendingFederatedWorkerReport(dispatchId)
    const awaitsMailOrHelper = () =>
      this.deps.isWaitingForMail(`dispatch:${dispatchId}`) ||
      (ownerKind === 'local' &&
        (db.awaitsAnswerToLatestQuestion(dispatchId) || db.hasOpenHelperDispatch(dispatchId)))
    if (federatedWait || (!quota && awaitsMailOrHelper())) {
      this.schedule(WAIT_RECHECK_MS)
      return
    }

    const version = this.ring.version
    const pin = this.outputPin()
    const view = await this.deps.readScreen(this.handle).catch(() => undefined)
    const validated = this.disposed ? null : this.validate()
    if (validated?.status !== 'live') {
      return
    }
    if (this.outputPin() !== pin) {
      this.schedule(this.ring.version === version ? 1_000 : undefined)
      return
    }
    if (ownerKind === 'remote_attachment' && db.hasPendingFederatedWorkerReport(dispatchId)) {
      this.schedule(WAIT_RECHECK_MS)
      return
    }
    const idleWait = awaitsMailOrHelper()
    const output = inspectStallOutput(
      this.ring.snapshot(),
      view,
      settings.quotaErrorPatterns,
      quota
    )
    const kind = output.matchedPatternLabel ? 'worker_stalled_quota' : 'worker_idle_stall'
    if (!output.matchedPatternLabel) {
      this.quotaChecked ||= quota
      if (!idle || idleWait) {
        this.schedule(idleWait && idle ? WAIT_RECHECK_MS : undefined)
        return
      }
    }
    try {
      this.episode = persistStallAdvisory({
        db,
        key: this.key,
        dispatch: validated.dispatch,
        state: this.episode,
        handle: this.handle,
        kind,
        now: Date.now(),
        label: output.matchedPatternLabel,
        excerpt: kind === 'worker_stalled_quota' ? output.quotaExcerpt : output.idleExcerpt
      })
    } catch (error) {
      console.warn('[orchestration] Could not save a worker stall advisory', error)
      const retry = WRITE_BACKOFF_MS[this.writeRetry++]
      if (retry !== undefined) {
        this.schedule(retry)
      }
      return
    }
    this.lastToken = meaningfulLiveToken(this.latestChunk)
    this.wake.start(this.episode.wake_pending ? this.episode.last_message_id : null)
    this.schedule()
  }

  private outputPin(): string {
    return `${this.ring.version}:${this.deps.lifecycleGeneration(this.ptyId)}:${this.deps.outputSequence(this.ptyId)}:${this.episode.last_any_output_at}:${this.episode.episode_seq}`
  }
}
