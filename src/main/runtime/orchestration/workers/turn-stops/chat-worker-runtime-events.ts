import { orchestrationStallSettings } from '../../../../../shared/settings/orchestration-stall-settings'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type { TerminalDispatchKey } from '../../db/dispatch-brief/dispatch-brief-store'
import { TerminalWorkerStallMonitor } from '../stall-hooks/terminal-worker-stall-monitor'
import type { OrcaRuntimeWithGetPtyRecordForPaneKey } from '../../mailbox/routing/terminal-pane-mail-routing'
import { escalateChatWorkerError } from './chat-worker-error-escalation'
import type {
  StructuredAgentSessionIdleDeath,
  StructuredAgentSessionRequestFailure
} from '../../../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import type { AdmittedMessage } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import {
  reportChatWorkerClosedByUser,
  reportChatWorkerProviderDeath
} from './chat-worker-provider-death'
import { RuntimeStructuredAgentHost } from '../../../agent-session/installation/runtime-structured-agent-host'

const stallMonitors = new WeakMap<
  object,
  {
    monitor: TerminalWorkerStallMonitor
    stopSettings?: () => void
  }
>()

export abstract class RuntimeChatWorkerEvents extends RuntimeStructuredAgentHost {
  abstract onStructuredSessionStatusForMail(
    ...args: Parameters<OrcaRuntimeWithGetPtyRecordForPaneKey['onStructuredSessionStatusForMail']>
  ): ReturnType<OrcaRuntimeWithGetPtyRecordForPaneKey['onStructuredSessionStatusForMail']>

  abstract onStructuredSessionTabHidden(
    ...args: Parameters<OrcaRuntimeWithGetPtyRecordForPaneKey['onStructuredSessionTabHidden']>
  ): ReturnType<OrcaRuntimeWithGetPtyRecordForPaneKey['onStructuredSessionTabHidden']>

  abstract structuredChatMailOwed(
    ...args: Parameters<OrcaRuntimeWithGetPtyRecordForPaneKey['structuredChatMailOwed']>
  ): ReturnType<OrcaRuntimeWithGetPtyRecordForPaneKey['structuredChatMailOwed']>

  /** A message a chat took; the connector seam keeps its turn's source for the chat's thread. */
  abstract onChatMessageAdmitted(message: AdmittedMessage): void

  getTerminalDispatchSettings() {
    return this.store?.getSettings()
  }

  protected override bindTerminalWorkerStallMonitor(db: OrchestrationDb): void {
    this.disposeTerminalWorkerStallMonitor()
    const monitor = new TerminalWorkerStallMonitor({
      db,
      currentDatabase: () => this._orchestrationDb === db,
      settings: () => orchestrationStallSettings(this.getTerminalDispatchSettings()),
      subscribeRaw: (ptyId, listener) => this.subscribeToLiveTerminalDataRaw(ptyId, listener),
      subscribeExit: (ptyId, listener) => this.subscribeToPtyExit(ptyId, listener),
      readScreen: (handle) => this.readTerminal(handle, { screen: true, limit: 60 }),
      outputSequence: (ptyId) => this.getPtyOutputSequence(ptyId),
      lifecycleGeneration: (ptyId) => this.getPtyLifecycleGeneration(ptyId),
      isWaitingForMail: (mailbox) => (this.messageWaiters.get(mailbox)?.size ?? 0) > 0,
      notify: (handle, type) => this.notifyMessageArrived(handle, type),
      authority: (handle) => this.getOrchestrationDispatchAuthority(handle),
      handleForIncarnation: (incarnation, host) =>
        this.resolveTerminalHandleByProcessIncarnation(incarnation, host),
      liveness: (handle) => this.getTerminalLivenessVerdict(handle),
      ptyAvailable: (ptyId) => this.ptysById.has(ptyId),
      ptyLastOutput: (ptyId) => this.ptysById.get(ptyId)?.lastOutputAt
    })
    const stopSettings = this.store?.onSettingsChanged?.((updates) => {
      if ('orchestrationWorkerStallHooks' in updates) {
        monitor.queueReconcile()
      }
    })
    db.onClose(() => {
      if (stallMonitors.get(this)?.monitor === monitor) {
        this.disposeTerminalWorkerStallMonitor()
      }
    })
    stallMonitors.set(this, { monitor, stopSettings })
  }

  protected override disposeTerminalWorkerStallMonitor(): void {
    const bound = stallMonitors.get(this)
    stallMonitors.delete(this)
    bound?.stopSettings?.()
    bound?.monitor.dispose()
  }

  protected override onPtyAvailableForStallMonitor(ptyId: string): void {
    stallMonitors.get(this)?.monitor.onPtyChanged(ptyId)
  }

  protected override onPtyLivenessChangedForStallMonitor(ptyId: string): void {
    stallMonitors.get(this)?.monitor.onPtyChanged(ptyId)
  }

  protected override reconcilePendingStallMonitorDispatches(): void {
    stallMonitors.get(this)?.monitor.queueReconcile()
  }

  beginLiveDispatchOutputCapture(key: TerminalDispatchKey, handle: string, ptyId: string): void {
    stallMonitors.get(this)?.monitor.begin(key, handle, ptyId)
  }

  discardLiveDispatchOutputCapture(key: TerminalDispatchKey): void {
    stallMonitors.get(this)?.monitor.discard(key)
  }

  activateTerminalWorkerStallMonitor(key: TerminalDispatchKey): void {
    stallMonitors.get(this)?.monitor.activate(key)
  }

  /** A chat worker whose request settled failed tells the Run that dispatched it; a bot, its senders. */
  onStructuredRequestFailureForErrorMail(failure: StructuredAgentSessionRequestFailure): void {
    void escalateChatWorkerError(failure, this.workerTurnStopReportDeps)
    this.botSessions.requestFailed(failure)
  }

  /** A chat worker whose provider died between turns tells the Run that dispatched it. */
  onStructuredIdleProviderDeathForMail(death: StructuredAgentSessionIdleDeath): void {
    reportChatWorkerProviderDeath(death, this.workerTurnStopReportDeps)
  }

  /** A chat worker a person closed mid-work fails its Dispatch and tells the Run, as a closed terminal does. */
  onStructuredUserClosedProviderForMail(closed: { sessionId: string; fence: number }): void {
    reportChatWorkerClosedByUser(closed, this.getRuntimeId(), this.workerTurnStopReportDeps)
  }
}
