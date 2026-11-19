import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OrchestrationDb } from '../../db/orchestration-db'
import {
  readStallEpisode,
  recordTerminalDelivery
} from '../../db/dispatch-brief/dispatch-brief-store'
import { RuntimeTerminalStreamConsumers } from '../../../terminal/output/runtime-terminal-stream-consumers'
import { TerminalWorkerStallMonitor } from './terminal-worker-stall-monitor'
import { orchestrationStallSettings } from '../../../../../shared/settings/orchestration-stall-settings'
import type { RuntimeTerminalRead } from '../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import type { PtyLivenessVerdict } from '../../../../../shared/terminal/pty/lifecycle/pty-liveness-verdict'
import type { WorkerTerminalHostScope } from '../../../../../shared/orchestration/workers/worker-terminal-host-scope'
import { deliverTerminalDispatch } from '../launch/prepare-terminal-dispatch-body'

const pane = 'tab_worker:11111111-1111-4111-8111-111111111111'
const localHost = { kind: 'local', hostId: 'local' } as const
const fixedTime = new Date('2026-08-14T00:00:00Z')
let db: OrchestrationDb
let monitor: TerminalWorkerStallMonitor
let stream: RuntimeTerminalStreamConsumers
let hostScope: WorkerTerminalHostScope
let verdict: PtyLivenessVerdict | null
let screen: RuntimeTerminalRead
let sequence: number

function startMonitor() {
  monitor = new TerminalWorkerStallMonitor({
    db,
    currentDatabase: () => true,
    notify: () => undefined,
    settings: () => orchestrationStallSettings(),
    subscribeRaw: (ptyId, listener) => stream.subscribeRaw(ptyId, listener),
    subscribeExit: () => () => undefined,
    readScreen: async () => screen,
    outputSequence: () => sequence,
    lifecycleGeneration: () => 1,
    isWaitingForMail: () => false,
    authority: () => ({
      ptyId: 'pty',
      paneKey: pane,
      processIncarnation: 'pty:process',
      hostScope
    }),
    handleForIncarnation: () => 'term_worker',
    liveness: () => verdict,
    ptyAvailable: () => true,
    ptyLastOutput: () => fixedTime.getTime()
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(fixedTime)
  db = new OrchestrationDb(':memory:')
  stream = new RuntimeTerminalStreamConsumers()
  verdict = null
  hostScope = localHost
  screen = {
    handle: 'term_worker',
    status: 'running',
    tail: [],
    truncated: false,
    nextCursor: null,
    source: 'screen'
  }
  sequence = 0
  startMonitor()
})

afterEach(() => {
  monitor.dispose()
  db.close()
  vi.useRealTimers()
})

function dispatch() {
  const run = db.createRun({
    objective: 'Check worker silence',
    coordinatorHandle: null,
    coordinatorPaneKey: null
  })
  const task = db.createTask({ runId: run.id, spec: 'Write the feature' })
  const row = db.createDispatchContext({
    taskId: task.id,
    assigneeHandle: 'term_worker',
    assigneePaneKey: pane,
    processIncarnation: 'pty:process',
    hostScope: JSON.stringify(hostScope),
    creator: { kind: 'system' },
    maxDepth: 3
  })
  return { key: { ownerKind: 'local', dispatchId: row.id } as const, taskId: task.id }
}

function publish(data: string) {
  stream.publish('pty', data, () => ({ seq: ++sequence }))
}

function begin(key: ReturnType<typeof dispatch>['key']) {
  monitor.begin(key, 'term_worker', 'pty')
  recordTerminalDelivery(db, key, 'term_worker', 'accepted')
  monitor.activate(key)
}

function advisories() {
  return db.db
    .prepare("SELECT body, payload FROM messages WHERE type = 'escalation' ORDER BY sequence")
    .all()
}

function advisoryKinds() {
  return advisories().map(({ payload }) => JSON.parse(String(payload)).advisoryKind)
}

it('ignores output during the pre-write guard and replayed screen text, and matches a live quota repaint', async () => {
  const { key, taskId } = dispatch()
  screen.tail = ['Individual quota reached', 'SECRET_FROM_PRIOR_DISPATCH']
  screen.tailRows = screen.tail.map(() => ({ wrapped: false, trailingSpaces: 0 }))

  await deliverTerminalDispatch({
    runtime: {
      async sendTerminalAgentPrompt(_handle, _prompt, options) {
        await options.beforeWrite?.('pty')
        publish('Starting the dispatch\r\n')
        return { accepted: true }
      },
      beginLiveDispatchOutputCapture: (k, handle, ptyId) => monitor.begin(k, handle, ptyId),
      activateTerminalWorkerStallMonitor: (k) => monitor.activate(k)
    },
    kind: 'terminal',
    key,
    taskId,
    db,
    handle: 'term_worker',
    coordinator: 'term_coordinator',
    body: 'Begin this task',
    operationId: 'op',
    beforeWrite: () => publish('Individual quota reached\r\n')
  })

  await vi.advanceTimersByTimeAsync(15_000)
  expect(advisories()).toEqual([])
  publish('Individual quota reached')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(advisoryKinds()).toEqual(['worker_stalled_quota'])
  expect(advisories()[0].body).toContain('Individual quota reached')
  expect(advisories()[0].payload).not.toContain('SECRET_FROM_PRIOR_DISPATCH')
})

it('omits both excerpts for a quota banner following clipped live output', async () => {
  const { key } = dispatch()
  begin(key)
  publish(`${'x'.repeat(9_000)}\r\nIndividual quota reached`)
  screen.tail = ['Individual quota reached']
  screen.tailRows = [{ wrapped: false, trailingSpaces: 0 }]

  await vi.advanceTimersByTimeAsync(15_000)

  expect(advisoryKinds()).toEqual(['worker_stalled_quota'])
  expect(advisories()[0].body).not.toContain('Individual quota reached')
  expect(JSON.parse(String(advisories()[0].payload))).not.toHaveProperty('excerpt')
})

it('keeps output and recovery clocks separate across restart and drops the previous episode quota text', async () => {
  const { key } = dispatch()
  begin(key)
  for (let i = 0; i < 48; i++) {
    publish('⠋ Thinking...\r')
    await vi.advanceTimersByTimeAsync(5_000)
  }
  expect(advisories()).toEqual([])

  publish('Individual quota reached')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(advisoryKinds()).toEqual(['worker_stalled_quota'])
  monitor.dispose()
  startMonitor()
  for (let i = 0; i < 120; i++) {
    publish('⠙ Working...\r')
    await vi.advanceTimersByTimeAsync(5_000)
  }
  expect(advisoryKinds()).toEqual(['worker_stalled_quota'])
  expect(readStallEpisode(db, key)?.episode_seq).toBe(1)

  publish('Compiling module B...\r\n')
  screen.tail = ['Individual quota reached']
  screen.tailRows = [{ wrapped: false, trailingSpaces: 0 }]
  await vi.advanceTimersByTimeAsync(15_000)
  expect(advisoryKinds()).toEqual(['worker_stalled_quota'])
  await vi.advanceTimersByTimeAsync(165_000)
  expect(advisoryKinds()).toEqual(['worker_stalled_quota', 'worker_idle_stall'])
  expect(readStallEpisode(db, key)?.episode_seq).toBe(2)
})

it.each(['Compiling module B', '- Updated file.ts'] as const)(
  'rearms quota detection after recovery output %j',
  async (recovery) => {
    const { key } = dispatch()
    begin(key)
    publish('Individual quota reached')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(advisoryKinds()).toEqual(['worker_stalled_quota'])

    await vi.advanceTimersByTimeAsync(5_000)
    publish(`${recovery}\n`)
    await vi.advanceTimersByTimeAsync(5_000)
    publish('Error: insufficient_quota')
    await vi.advanceTimersByTimeAsync(19_999)
    expect(advisoryKinds()).toEqual(['worker_stalled_quota'])

    await vi.advanceTimersByTimeAsync(1)
    expect(advisoryKinds()).toEqual(['worker_stalled_quota', 'worker_stalled_quota'])
    expect(JSON.parse(String(advisories()[1].payload))).toMatchObject({
      episodeSeq: 2,
      silenceSeconds: 20,
      matchedPatternLabel: 'insufficient_quota'
    })
  }
)

it('includes quota output in the same chunk as recovery after a spinner repaint', async () => {
  const { key } = dispatch()
  begin(key)
  publish('Individual quota reached')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(advisoryKinds()).toEqual(['worker_stalled_quota'])

  await vi.advanceTimersByTimeAsync(5_000)
  publish('\r⠋ Done\r\nCompiling module B...\r\nError: insufficient_quota')
  await vi.advanceTimersByTimeAsync(25_000)

  expect(advisoryKinds()).toEqual(['worker_stalled_quota', 'worker_stalled_quota'])
  expect(JSON.parse(String(advisories()[1].payload))).toMatchObject({
    episodeSeq: 2,
    matchedPatternLabel: 'insufficient_quota'
  })
})

it('suspends on SSH without a verdict and resumes on a quiet liveness change', async () => {
  hostScope = { kind: 'ssh', targetId: 'ssh_host' }
  const { key } = dispatch()
  begin(key)

  await vi.advanceTimersByTimeAsync(300_000)
  expect(advisories()).toEqual([])
  verdict = { status: 'live', ptyIds: ['pty'] }
  monitor.onPtyChanged('pty')
  await vi.advanceTimersByTimeAsync(1)
  expect(advisoryKinds()).toEqual(['worker_idle_stall'])
})

it.each(['wrapped', 'limited', 'missing'] as const)(
  'omits screen excerpts when the leading row is %s',
  async (boundary) => {
    const { key } = dispatch()
    begin(key)
    publish('Individual quota reached')
    screen.tail = ['Individual quota reached']
    screen.limited = boundary === 'limited'
    screen.tailRows =
      boundary === 'missing' ? undefined : [{ wrapped: boundary === 'wrapped', trailingSpaces: 0 }]

    await vi.advanceTimersByTimeAsync(15_000)

    expect(advisoryKinds()).toEqual(['worker_stalled_quota'])
    expect(advisories()[0].body).not.toContain('Individual quota reached')
    expect(JSON.parse(String(advisories()[0].payload))).not.toHaveProperty('excerpt')
  }
)
