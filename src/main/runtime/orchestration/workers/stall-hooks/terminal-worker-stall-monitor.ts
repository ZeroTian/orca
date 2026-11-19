import { parseWorkerTerminalHostScope } from '../../../../../shared/orchestration/workers/worker-terminal-host-scope'
import type { PtyLivenessVerdict } from '../../../../../shared/terminal/pty/lifecycle/pty-liveness-verdict'
import {
  readStallEpisode,
  type TerminalDispatchKey
} from '../../db/dispatch-brief/dispatch-brief-store'
import {
  activeStallDispatchKeys,
  eligibleStallDispatch,
  type StallDispatch
} from './terminal-stall-dispatch'
import {
  TerminalStallWatch,
  type StallTerminal,
  type TerminalStallWatchDeps
} from './terminal-stall-watch'

type MonitorDeps = Omit<TerminalStallWatchDeps, 'validate' | 'remove'> & {
  authority(handle: string): StallTerminal | null
  handleForIncarnation(incarnation: string, host: string | null): string | null
  liveness(handle: string): PtyLivenessVerdict | null
  ptyAvailable(ptyId: string): boolean
  ptyLastOutput(ptyId: string): number | null | undefined
  currentDatabase(): boolean
}

function keyString(key: TerminalDispatchKey): string {
  return `${key.ownerKind}:${key.dispatchId}`
}

export class TerminalWorkerStallMonitor {
  private readonly watches = new Map<string, TerminalStallWatch>()
  private readonly pending = new Set<string>()
  private readonly unsubscribe: () => void
  private queued = false
  private disposed = false

  constructor(private readonly deps: MonitorDeps) {
    this.unsubscribe = deps.db.crewChanges.subscribe((facets) => {
      if (facets.has('topology')) {
        this.queueReconcile()
      }
    })
    this.queueReconcile()
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe()
    for (const watch of this.watches.values()) {
      watch.dispose(true)
    }
    this.watches.clear()
    this.pending.clear()
  }

  begin(key: TerminalDispatchKey, handle: string, ptyId: string): void {
    if (!this.disposed && this.deps.settings().enabled && !this.watches.has(keyString(key))) {
      this.capture(key, handle, ptyId, Date.now())
    }
  }

  discard(key: TerminalDispatchKey): void {
    const existing = this.watches.get(keyString(key))
    if (existing) {
      this.remove(existing)
    }
  }

  activate(key: TerminalDispatchKey): void {
    this.watches.get(keyString(key))?.activate()
    this.queueReconcile()
  }

  onPtyChanged(ptyId: string): void {
    for (const watch of this.watches.values()) {
      if (watch.ptyId === ptyId) {
        watch.reconcile()
      }
    }
    if (this.pending.size) {
      this.queueReconcile()
    }
  }

  queueReconcile(): void {
    if (this.disposed || this.queued) {
      return
    }
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      if (this.disposed || !this.deps.currentDatabase() || this.deps.db.db.isTransaction) {
        return
      }
      try {
        this.reconcile()
      } catch (error) {
        console.warn('[orchestration] Could not reconcile Dispatch stall watches', error)
      }
    })
  }

  private reconcile(): void {
    this.pending.clear()
    if (!this.deps.settings().enabled) {
      for (const watch of this.watches.values()) {
        watch.dispose(true)
      }
      this.watches.clear()
      return
    }
    const { db } = this.deps
    for (const key of activeStallDispatchKeys(db)) {
      const dispatch = eligibleStallDispatch(db, key)
      if (dispatch && !this.watches.has(keyString(key))) {
        this.restore(key, dispatch)
      }
    }
    for (const watch of this.watches.values()) {
      watch.reconcile()
    }
  }

  private restore(key: TerminalDispatchKey, dispatch: StallDispatch): void {
    const recovered = this.deps.handleForIncarnation(
      dispatch.processIncarnation,
      dispatch.hostScope
    )
    const handle = recovered ?? dispatch.handle
    const terminal = this.deps.authority(handle)
    if (!terminal || !this.matchesTerminal(dispatch, terminal)) {
      this.pending.add(keyString(key))
      return
    }
    const watch = this.capture(
      key,
      handle,
      terminal.ptyId,
      this.deps.ptyLastOutput(terminal.ptyId) ?? Date.now()
    )
    watch.activate()
  }

  private capture(
    key: TerminalDispatchKey,
    handle: string,
    ptyId: string,
    lastOutput: number
  ): TerminalStallWatch {
    const { db } = this.deps
    const episode = readStallEpisode(db, key) ?? {
      episode_seq: 1,
      last_any_output_at: lastOutput,
      last_meaningful_activity_at: lastOutput,
      last_notified_at: null,
      last_advisory_kind: null,
      last_message_id: null,
      last_mailbox_handle: null,
      wake_pending: 0
    }
    if (
      episode.last_notified_at === null ||
      episode.last_meaningful_activity_at > episode.last_notified_at
    ) {
      episode.last_any_output_at = Math.max(episode.last_any_output_at, lastOutput)
    }
    const generation = this.deps.lifecycleGeneration(ptyId)
    const watch: TerminalStallWatch = new TerminalStallWatch(key, handle, ptyId, episode, {
      ...this.deps,
      remove: () => this.remove(watch),
      validate: () => this.validate(key, handle, ptyId, generation)
    })
    this.watches.set(keyString(key), watch)
    watch.subscribe()
    return watch
  }

  private validate(key: TerminalDispatchKey, handle: string, ptyId: string, generation: number) {
    const { db, ptyAvailable, liveness, authority, lifecycleGeneration } = this.deps
    const dispatch = eligibleStallDispatch(db, key)
    if (!dispatch || !ptyAvailable(ptyId) || generation !== lifecycleGeneration(ptyId)) {
      return null
    }
    const verdict = liveness(handle)
    if (verdict?.status === 'exited') {
      return null
    }
    const terminal = authority(handle)
    if (
      verdict?.status === 'unverifiable' ||
      (verdict === null &&
        (parseWorkerTerminalHostScope(dispatch.hostScope)?.kind === 'ssh' ||
          terminal?.hostScope.kind === 'ssh'))
    ) {
      return { dispatch, status: 'suspended' } as const
    }
    return terminal?.ptyId === ptyId && this.matchesTerminal(dispatch, terminal)
      ? ({ dispatch, status: 'live' } as const)
      : null
  }

  private matchesTerminal(dispatch: StallDispatch, terminal: StallTerminal): boolean {
    return (
      terminal.processIncarnation === dispatch.processIncarnation &&
      terminal.paneKey === dispatch.paneKey &&
      (dispatch.hostScope === null || JSON.stringify(terminal.hostScope) === dispatch.hostScope)
    )
  }

  private remove(watch: TerminalStallWatch): void {
    const id = keyString(watch.key)
    if (this.watches.get(id) === watch) {
      this.watches.delete(id)
      watch.dispose(false)
    }
  }
}
