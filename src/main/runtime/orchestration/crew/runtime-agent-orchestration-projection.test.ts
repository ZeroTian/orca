import { describe, expect, it, vi } from 'vitest'
import { runLifecycleWriteTransaction } from '../db/lifecycle-write-transaction-runner'
import {
  RuntimeAgentOrchestrationProjection,
  type RuntimeAgentOrchestrationDependencies
} from './runtime-agent-orchestration-projection'
import { OrchestrationDb } from '../db/orchestration-db'

const TERMINAL_WORKER_HANDLE = 'term_worker'
const TERMINAL_WORKER_PANE = 'tab_w:11111111-1111-4111-8111-111111111111'
const PARENT_PANE = 'tab_p:22222222-2222-4222-8222-222222222222'
const STALE_WORKER_HANDLE = 'term_old_worker'

const asleepProjection = (db: OrchestrationDb) =>
  new RuntimeAgentOrchestrationProjection({
    getDb: () => db,
    getLeaves: () => [],
    getPtys: () => [],
    paneOf: () => ({ tabId: null, paneKey: null, recordedAtGraphSequence: 0 }),
    issueLeafHandle: () => '',
    issuePtyHandle: () => '',
    makePaneKey: () => '',
    getWorktreeId: () => null,
    getHandleForPaneKey: () => null,
    getPaneKey: () => null,
    getDispatchAuthority: () => null,
    getAgentStatusSnapshot: () => [],
    getAgentStatusForPaneKey: () => [],
    getSessionRecords: () => null
  } satisfies RuntimeAgentOrchestrationDependencies)

describe('keyed orchestration presentation', () => {
  it('reads current task facts across commits, rollback and completion expiry', () => {
    const db = new OrchestrationDb(':memory:')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-09T12:00:00Z'))
    try {
      const run = db.createRun({
        objective: 'Keyed presentation',
        coordinatorHandle: 'coordinator',
        coordinatorPaneKey: null
      })
      const task = db.createTask({ runId: run.id, spec: 'Original title' })
      const dispatch = db.createDispatchContext({
        taskId: task.id,
        assigneeHandle: TERMINAL_WORKER_HANDLE,
        assigneePaneKey: TERMINAL_WORKER_PANE,
        creator: { kind: 'system' },
        maxDepth: 99
      })
      const projection = new RuntimeAgentOrchestrationProjection({
        getDb: () => db,
        getLeaves: () => [],
        getPtys: () => [],
        paneOf: () => ({ tabId: null, paneKey: null, recordedAtGraphSequence: 0 }),
        issueLeafHandle: () => '',
        issuePtyHandle: () => '',
        makePaneKey: () => '',
        getWorktreeId: (handle) => (handle === TERMINAL_WORKER_HANDLE ? 'folder:/workspace' : null),
        getHandleForPaneKey: (pane) =>
          pane === TERMINAL_WORKER_PANE ? TERMINAL_WORKER_HANDLE : null,
        getPaneKey: (handle) => (handle === TERMINAL_WORKER_HANDLE ? TERMINAL_WORKER_PANE : null),
        getDispatchAuthority: () => null,
        getAgentStatusSnapshot: () => [],
        getAgentStatusForPaneKey: () => [],
        getSessionRecords: () => null
      })
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.taskTitle).toBe('Original title')
      db.db.prepare('UPDATE tasks SET task_title = ? WHERE id = ?').run('Committed title', task.id)
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.taskTitle).toBe('Committed title')
      expect(() =>
        runLifecycleWriteTransaction(db.db, 'projection_rollback', () => {
          db.db
            .prepare('UPDATE tasks SET task_title = ? WHERE id = ?')
            .run('Rolled back title', task.id)
          expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.taskTitle).toBe(
            'Rolled back title'
          )
          throw new Error('rollback')
        })
      ).toThrow('rollback')
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.taskTitle).toBe('Committed title')
      db.db
        .prepare("UPDATE dispatch_contexts SET status = 'completed', completed_at = ? WHERE id = ?")
        .run('2026-11-09 12:00:00', dispatch.id)
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.dispatchStatus).toBe('completed')
      clock.mockReturnValue(Date.parse('2026-11-10T12:00:00Z'))
      // Past the presentation window but inside hydration retention, lineage still resolves.
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.dispatchId).toBe(dispatch.id)
      clock.mockReturnValue(Date.parse('2026-11-09T12:00:00Z'))
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.dispatchId).toBe(dispatch.id)
    } finally {
      db.close()
      clock.mockRestore()
    }
  })

  it('nests a stale completed worker under its asleep parent without attention', () => {
    const db = new OrchestrationDb(':memory:')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-20T12:00:00Z'))
    try {
      const run = db.createRun({
        objective: 'Restart lineage',
        coordinatorHandle: 'coordinator_old',
        coordinatorPaneKey: PARENT_PANE
      })
      const task = db.createTask({ runId: run.id, spec: 'Restarted worker task' })
      const dispatch = db.createDispatchContext({
        taskId: task.id,
        assigneeHandle: STALE_WORKER_HANDLE,
        assigneePaneKey: TERMINAL_WORKER_PANE,
        creator: { kind: 'system' },
        maxDepth: 99
      })
      db.db
        .prepare("UPDATE dispatch_contexts SET status = 'completed', completed_at = ? WHERE id = ?")
        .run('2026-11-19 17:00:00', dispatch.id)
      const projection = asleepProjection(db)
      const contexts = projection.buildByPaneKey()
      expect(contexts?.[TERMINAL_WORKER_PANE]).toMatchObject({
        taskId: task.id,
        dispatchId: dispatch.id,
        dispatchStatus: 'completed',
        parentPaneKey: PARENT_PANE,
        taskTitle: 'Restarted worker task'
      })
      expect(contexts?.[TERMINAL_WORKER_PANE]?.attention).toBeUndefined()
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)).toMatchObject({
        dispatchId: dispatch.id,
        parentPaneKey: PARENT_PANE
      })
    } finally {
      db.close()
      clock.mockRestore()
    }
  })

  it('resolves the newest dispatch for a restored pane, including one still active', () => {
    const db = new OrchestrationDb(':memory:')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-20T12:00:00Z'))
    try {
      const run = db.createRun({
        objective: 'Restart lineage',
        coordinatorHandle: 'coordinator_old',
        coordinatorPaneKey: PARENT_PANE
      })
      const firstTask = db.createTask({ runId: run.id, spec: 'Older task' })
      const firstDispatch = db.createDispatchContext({
        taskId: firstTask.id,
        assigneeHandle: STALE_WORKER_HANDLE,
        assigneePaneKey: TERMINAL_WORKER_PANE,
        creator: { kind: 'system' },
        maxDepth: 99
      })
      db.db
        .prepare("UPDATE dispatch_contexts SET status = 'completed', completed_at = ? WHERE id = ?")
        .run('2026-11-19 17:00:00', firstDispatch.id)
      const newerTask = db.createTask({ runId: run.id, spec: 'Newer task' })
      const newerDispatch = db.createDispatchContext({
        taskId: newerTask.id,
        assigneeHandle: STALE_WORKER_HANDLE,
        assigneePaneKey: TERMINAL_WORKER_PANE,
        creator: { kind: 'system' },
        maxDepth: 99
      })
      const projection = asleepProjection(db)
      expect(projection.buildByPaneKey()?.[TERMINAL_WORKER_PANE]).toMatchObject({
        dispatchId: newerDispatch.id,
        dispatchStatus: 'dispatched'
      })
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.dispatchId).toBe(newerDispatch.id)
    } finally {
      db.close()
      clock.mockRestore()
    }
  })

  it('keeps stale structured-session dispatches off the terminal lineage path', () => {
    const db = new OrchestrationDb(':memory:')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-20T12:00:00Z'))
    try {
      const run = db.createRun({
        objective: 'Structured lineage guard',
        coordinatorHandle: 'coordinator_old',
        coordinatorPaneKey: PARENT_PANE
      })
      const task = db.createTask({ runId: run.id, spec: 'Structured worker task' })
      const dispatch = db.createDispatchContext({
        taskId: task.id,
        assigneeHandle: STALE_WORKER_HANDLE,
        assigneePaneKey: TERMINAL_WORKER_PANE,
        creator: { kind: 'system' },
        maxDepth: 99
      })
      db.db
        .prepare(
          "UPDATE dispatch_contexts SET status = 'completed', completed_at = ?, assignee_orca_session_id = 'sess_worker' WHERE id = ?"
        )
        .run('2026-11-19 17:00:00', dispatch.id)
      const projection = asleepProjection(db)
      expect(projection.buildByPaneKey()).toBeUndefined()
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)).toBeUndefined()
      expect(projection.getForPaneKey('structured-agent-session-sess_worker')).toBeUndefined()
    } finally {
      db.close()
      clock.mockRestore()
    }
  })

  it('finds a recently completed dispatch by pane after a handle remint', () => {
    const db = new OrchestrationDb(':memory:')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-20T12:00:00Z'))
    try {
      const run = db.createRun({
        objective: 'Reminted handle',
        coordinatorHandle: 'coordinator_old',
        coordinatorPaneKey: PARENT_PANE
      })
      const task = db.createTask({ runId: run.id, spec: 'Recently completed task' })
      const dispatch = db.createDispatchContext({
        taskId: task.id,
        assigneeHandle: STALE_WORKER_HANDLE,
        assigneePaneKey: TERMINAL_WORKER_PANE,
        creator: { kind: 'system' },
        maxDepth: 99
      })
      db.db
        .prepare("UPDATE dispatch_contexts SET status = 'completed', completed_at = ? WHERE id = ?")
        .run('2026-11-20 11:50:00', dispatch.id)
      const projection = new RuntimeAgentOrchestrationProjection({
        getDb: () => db,
        getLeaves: () => [],
        getPtys: () => [],
        paneOf: () => ({ tabId: null, paneKey: null, recordedAtGraphSequence: 0 }),
        issueLeafHandle: () => '',
        issuePtyHandle: () => '',
        makePaneKey: () => '',
        getWorktreeId: (handle) => (handle === 'term_new_worker' ? 'folder:/workspace' : null),
        getHandleForPaneKey: (pane) => (pane === TERMINAL_WORKER_PANE ? 'term_new_worker' : null),
        getPaneKey: (handle) => (handle === 'term_new_worker' ? TERMINAL_WORKER_PANE : null),
        getDispatchAuthority: () => null,
        getAgentStatusSnapshot: () => [],
        getAgentStatusForPaneKey: () => [],
        getSessionRecords: () => null
      } satisfies RuntimeAgentOrchestrationDependencies)
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)?.dispatchId).toBe(dispatch.id)
      expect(projection.buildByPaneKey()?.[TERMINAL_WORKER_PANE]).toMatchObject({
        dispatchId: dispatch.id,
        dispatchStatus: 'completed'
      })
    } finally {
      db.close()
      clock.mockRestore()
    }
  })

  it('still drops lineage beyond the hydration window', () => {
    const db = new OrchestrationDb(':memory:')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-20T12:00:00Z'))
    try {
      const run = db.createRun({
        objective: 'Expired lineage',
        coordinatorHandle: 'coordinator_old',
        coordinatorPaneKey: PARENT_PANE
      })
      const task = db.createTask({ runId: run.id, spec: 'Expired task' })
      const dispatch = db.createDispatchContext({
        taskId: task.id,
        assigneeHandle: STALE_WORKER_HANDLE,
        assigneePaneKey: TERMINAL_WORKER_PANE,
        creator: { kind: 'system' },
        maxDepth: 99
      })
      db.db
        .prepare("UPDATE dispatch_contexts SET status = 'completed', completed_at = ? WHERE id = ?")
        .run('2026-11-12 12:00:00', dispatch.id)
      const projection = asleepProjection(db)
      expect(projection.buildByPaneKey()).toBeUndefined()
      expect(projection.getForPaneKey(TERMINAL_WORKER_PANE)).toBeUndefined()
    } finally {
      db.close()
      clock.mockRestore()
    }
  })
})
