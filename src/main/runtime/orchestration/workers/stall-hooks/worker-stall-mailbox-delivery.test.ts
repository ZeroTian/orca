import { expect, it, vi } from 'vitest'
import { OrchestrationDb } from '../../db/orchestration-db'
import {
  readStallEpisode,
  recordTerminalDelivery
} from '../../db/dispatch-brief/dispatch-brief-store'
import { OrchestrationMailboxNotificationCoordinator } from '../../mailbox/notifications/mailbox-notification-coordinator'
import { OrchestrationMailboxDeliveryTarget } from '../../mailbox/routing/mailbox-delivery-target'
import { OrchestrationMailboxOwner } from '../../mailbox/routing/mailbox-owner'
import { OrchestrationMailboxPointerDelivery } from '../../mailbox/terminal-pointer/mailbox-pointer-delivery'
import { TerminalWorkerStallMonitor } from './terminal-worker-stall-monitor'
import { orchestrationStallSettings } from '../../../../../shared/settings/orchestration-stall-settings'
import {
  WRITE_ACCEPTED,
  writeRefused
} from '../../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

it('retries the async wake for the direct supervisor until pointer delivery is durable', async () => {
  vi.useFakeTimers()
  const db = new OrchestrationDb(':memory:')
  const supervisor = {
    ptyId: 'pty_supervisor',
    handle: 'term_supervisor',
    paneKeys: ['tab_supervisor:11111111-1111-4111-8111-111111111111'],
    lastAgentStatus: 'idle',
    lastAgentStatusObservedLive: true
  } as const
  const paneKey = 'tab_worker:22222222-2222-4222-8222-222222222222'
  const hostScope = { kind: 'local', hostId: 'local' } as const
  const run = db.createRun({
    objective: 'Nested worker delivery',
    coordinatorHandle: null,
    coordinatorPaneKey: null
  })
  const parentTask = db.createTask({ runId: run.id, spec: 'Coordinate the nested worker' })
  const parent = db.createDispatchContext({
    taskId: parentTask.id,
    assigneeHandle: supervisor.handle,
    assigneePaneKey: supervisor.paneKeys[0],
    processIncarnation: 'supervisor-process',
    creator: { kind: 'system' },
    maxDepth: 3
  })
  const childTask = db.createTask({ runId: run.id, spec: 'Do the nested work' })
  const child = db.createDispatchContext({
    taskId: childTask.id,
    assigneeHandle: 'term_worker',
    assigneePaneKey: paneKey,
    processIncarnation: 'worker-process',
    hostScope: JSON.stringify(hostScope),
    creator: { kind: 'terminal', handle: supervisor.handle, paneKey: supervisor.paneKeys[0] },
    maxDepth: 3
  })
  const key = { ownerKind: 'local', dispatchId: child.id } as const
  const getDb = () => db
  const getTerminal = () => supervisor
  const getMessageWaiters = () => undefined
  const owner = new OrchestrationMailboxOwner({
    getDb,
    getTerminal,
    getTerminalProcessIncarnation: () => 'supervisor-process',
    onRoutedMessageTypes: () => undefined,
    onForeignMailboxRouted: () => undefined
  })
  const deliveryTarget = new OrchestrationMailboxDeliveryTarget({
    getDb,
    getTerminalForHandle: getTerminal,
    getMailboxTerminalForPaneKey: () => supervisor,
    hasTerminalHandle: (handle) => handle === supervisor.handle,
    isStructuredSessionOwner: () => false,
    canProbePtyLiveness: () => false,
    controllerKnowsPtyIsLive: () => true,
    isLeafPtyProvenAbsent: async () => false,
    foregroundShellProbe: () => null
  })
  let writable = false
  const pointer = new OrchestrationMailboxPointerDelivery({
    mailboxOwner: owner,
    deliveryTarget,
    getDb,
    getTerminal,
    getMessageWaiters,
    getCliCommand: () => 'orca',
    getWindowsPointerEnterDelayMs: () => null,
    isAgentSettledForDelivery: () => true,
    isPtyAwaitingUserInput: () => false,
    resolveSubmitTarget: () => ({ terminal: supervisor, processIncarnation: 'supervisor-process' }),
    isLeafPtyProvenAbsent: async () => false,
    redriveMailbox: () => undefined,
    armSubmitCheck: () => null,
    reportHeldNotice: () => undefined,
    writePty: async () => (writable ? WRITE_ACCEPTED : writeRefused('provider_refused_write'))
  })
  const notifications = new OrchestrationMailboxNotificationCoordinator({
    mailboxOwner: owner,
    pointerDelivery: pointer,
    getDb,
    getMessageWaiters,
    hasTerminalHandle: (handle) => handle === supervisor.handle,
    getTerminalForHandle: getTerminal,
    getPaneKeyForHandle: () => supervisor.paneKeys[0],
    deliverForHandle: (handle, reserved) => pointer.deliverForHandle(handle, reserved),
    notifyMessageArrived: () => undefined,
    resolveMessageWaiters: () => undefined
  })
  const monitor = new TerminalWorkerStallMonitor({
    db,
    currentDatabase: () => true,
    notify: (handle, type) => notifications.notifyMessageArrived(handle, type),
    settings: () =>
      orchestrationStallSettings({ orchestrationWorkerStallHooks: { idleSilenceMs: 30_000 } }),
    subscribeRaw: () => () => undefined,
    subscribeExit: () => () => undefined,
    readScreen: async () => ({
      handle: 'term_worker',
      status: 'running',
      tail: [],
      truncated: false,
      nextCursor: null
    }),
    outputSequence: () => 0,
    lifecycleGeneration: () => 1,
    isWaitingForMail: () => false,
    authority: () => ({
      ptyId: 'pty_worker',
      paneKey,
      processIncarnation: 'worker-process',
      hostScope
    }),
    handleForIncarnation: () => 'term_worker',
    liveness: () => null,
    ptyAvailable: () => true,
    ptyLastOutput: () => undefined
  })
  try {
    monitor.begin(key, 'term_worker', 'pty_worker')
    recordTerminalDelivery(db, key, 'term_worker', 'accepted')
    monitor.activate(key)
    await vi.advanceTimersByTimeAsync(30_000)

    const state = readStallEpisode(db, key)
    expect(state).toMatchObject({ wake_pending: 1, last_mailbox_handle: `dispatch:${parent.id}` })
    expect(db.getMessageById(state!.last_message_id!)).toMatchObject({ delivered_at: null })

    writable = true
    await vi.advanceTimersByTimeAsync(7_000)

    expect(db.getMessageById(state!.last_message_id!)).toMatchObject({
      delivered_at: expect.any(String),
      pointer_enter_pending: 0
    })
    expect(readStallEpisode(db, key)?.wake_pending).toBe(0)
    expect(
      db.db.prepare("SELECT COUNT(*) AS count FROM messages WHERE type = 'escalation'").get()
    ).toEqual({ count: 1 })
  } finally {
    monitor.dispose()
    pointer.retirePty(supervisor.ptyId)
    db.close()
    vi.useRealTimers()
  }
})
