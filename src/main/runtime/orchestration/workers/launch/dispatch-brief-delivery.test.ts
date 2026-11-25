import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from '../../../orca-runtime'
import { OrchestrationDb } from '../../db/orchestration-db'
import {
  getDispatchBrief,
  persistDispatchBrief,
  recordTerminalDelivery
} from '../../db/dispatch-brief/dispatch-brief-store'
import {
  deleteExpiredOrchestrationRows,
  EXPIRED_ROW_SWEEPS
} from '../../db/maintenance/settled-run-retention'
import { deliverTerminalDispatch } from './prepare-terminal-dispatch-body'
import * as briefFiles from './dispatch-brief-file-store'
import {
  dispatchBriefFileName,
  pruneDispatchBriefFiles,
  writeDispatchBriefFile
} from './dispatch-brief-file-store'
import { installTerminalDispatchCliAvailability } from './terminal-dispatch-cli-availability'

const key = { ownerKind: 'local', dispatchId: 'ctx_attempt' } as const
const remoteKey = { ownerKind: 'remote_attachment', dispatchId: 'ctx_attempt' } as const
const body = `${Array.from({ length: 85 }, (_, i) => `line ${i}: task details`).join('\r')}\r\nlast\0line\n`
let db: OrchestrationDb

beforeEach(() => {
  db = new OrchestrationDb(':memory:')
})
afterEach(() => {
  db.close()
})

function send(sendTerminalAgentPrompt = vi.fn().mockResolvedValue({ accepted: true })) {
  return deliverTerminalDispatch({
    runtime: { sendTerminalAgentPrompt },
    kind: 'terminal',
    key,
    body,
    db,
    handle: 'term_worker',
    taskId: 'task_work',
    coordinator: 'term_supervisor',
    coordinatedFrom: 'host'.repeat(800),
    operationId: 'operation'
  })
}

it('captures the complete CR-delimited preamble and submits only the compact retrieval command', async () => {
  const write = vi.fn().mockResolvedValue({ accepted: true })
  await send(write)

  expect(write).toHaveBeenCalledOnce()
  const envelope: string = write.mock.calls[0][1]
  expect(Buffer.byteLength(envelope)).toBeLessThanOrEqual(2_500)
  expect(envelope.split(/\r\n|\r|\n/)).toHaveLength(7)
  expect(envelope).toContain('orca orchestration dispatch-show --dispatch ctx_attempt --brief')
  expect(envelope).not.toContain('line 84: task details')
  expect(getDispatchBrief(db, key)?.body).toBe(body)
})

it.each(['original', 'replaced'] as const)(
  'only writes to the originally bound PTY after saving the brief (%s)',
  async (process) => {
    const runtime = new OrcaRuntimeService()
    const writes: string[] = []
    const ptyId = 'pty-brief'
    const tabId = 'tab_brief'
    const leafId = '11111111-1111-4111-8111-111111111111'
    const worktreeId = 'wt-brief'
    const fileReady = Promise.withResolvers<string>()
    vi.useFakeTimers()
    const directory = vi
      .spyOn(briefFiles, 'dispatchBriefDirectory')
      .mockReturnValue('/profile/briefs')
    const writeBrief = vi
      .spyOn(briefFiles, 'writeDispatchBriefFile')
      .mockReturnValue(fileReady.promise)
    try {
      runtime.setOrchestrationDb(db)
      runtime.setPtyController({
        write: (_ptyId, data) => {
          writes.push(data)
          return true
        },
        kill: () => true,
        getForegroundProcess: async () => 'codex',
        getSize: () => ({ cols: 100, rows: 30 })
      })
      runtime.registerPty(ptyId, worktreeId, null, { tabId, leafId, incarnationId: 'original' })
      runtime.onPtyData(ptyId, '\x1b[?2004h\x1b[?1049h› Ask Codex to do anything\r\n', 1)
      const handle = runtime.getTerminalHandleForPaneKey(`${tabId}:${leafId}`)
      if (!handle) {
        throw new Error('The test PTY has no terminal handle')
      }
      const delivery = deliverTerminalDispatch({
        kind: 'terminal',
        runtime,
        handle,
        db,
        key,
        taskId: 'task_work',
        body,
        coordinator: 'term_supervisor',
        operationId: 'dispatch-brief'
      })
      const result =
        process === 'replaced'
          ? expect(delivery).rejects.toThrow('terminal_handle_stale')
          : expect(delivery).resolves.toMatchObject({ accepted: true })
      if (process === 'replaced') {
        runtime.registerPty(ptyId, worktreeId, null, {
          tabId,
          leafId,
          terminalHandle: handle,
          incarnationId: 'replacement'
        })
        expect(runtime.getTerminalPromptRequestBinding(handle).processIncarnation).toBe(
          'replacement'
        )
      }
      fileReady.resolve('/profile/briefs/ctx_attempt.md')
      await Promise.all([vi.runAllTimersAsync(), result])
      if (process === 'replaced') {
        expect(writes).toEqual([])
      } else {
        expect(writes.join('')).toContain('dispatch-show --dispatch ctx_attempt --brief')
      }
    } finally {
      vi.useRealTimers()
      writeBrief.mockRestore()
      directory.mockRestore()
      await runtime.onPtyExit(ptyId, 0)
    }
  }
)

it('never reaches the PTY if the authoritative snapshot cannot be stored', async () => {
  db.db.exec(`CREATE TRIGGER reject_brief BEFORE INSERT ON dispatch_briefs
    BEGIN SELECT RAISE(ABORT, 'injected database failure'); END;`)
  const write = vi.fn()

  await expect(send(write)).rejects.toMatchObject({
    code: 'dispatch_brief_persist_failed',
    data: { effectsApplied: false, preambleLines: 87 }
  })
  expect(write).not.toHaveBeenCalled()
})

it('sweeps only the missing owner when an active attachment has the same Dispatch ID', () => {
  db.db
    .prepare(`INSERT INTO remote_dispatch_attachments
    (dispatch_id, home_run_id, task_id, home_peer_fingerprint, runtime_epoch, state, stage)
    VALUES (?, 'run_home', 'task_remote', 'fingerprint', 'runtime', 'starting', 'authority_attached')`)
    .run(key.dispatchId)
  persistDispatchBrief(db, key, 'task_local', 'local text')
  persistDispatchBrief(db, remoteKey, 'task_remote', 'remote text')
  recordTerminalDelivery(db, key, 'term_local', 'accepted')
  recordTerminalDelivery(db, remoteKey, 'term_remote', 'accepted')
  db.db.exec(`INSERT INTO dispatch_stall_episodes
    (owner_kind, dispatch_id, last_any_output_at, last_meaningful_activity_at)
    VALUES ('local', 'ctx_attempt', 1, 1), ('remote_attachment', 'ctx_attempt', 1, 1)`)

  for (let sweep = 0; sweep < EXPIRED_ROW_SWEEPS; sweep++) {
    deleteExpiredOrchestrationRows(db, sweep, 0, 100)
  }

  expect(getDispatchBrief(db, key)).toBeUndefined()
  expect(getDispatchBrief(db, remoteKey)?.body).toBe('remote text')
  expect(db.db.prepare('SELECT owner_kind FROM dispatch_terminal_deliveries').all()).toEqual([
    { owner_kind: 'remote_attachment' }
  ])
  expect(db.db.prepare('SELECT owner_kind FROM dispatch_stall_episodes').all()).toEqual([
    { owner_kind: 'remote_attachment' }
  ])
  expect(dispatchBriefFileName(remoteKey)).toBe('remote_attachment-7deb3ea93ddc47ddfd0e4213.md')
  expect(dispatchBriefFileName({ ...remoteKey, dispatchId: 'ctx_Attempt' })).not.toBe(
    dispatchBriefFileName(remoteKey)
  )
})

it('keeps the large preamble inline for a bridged terminal', async () => {
  const write = vi.fn().mockResolvedValue({ accepted: true })
  installTerminalDispatchCliAvailability((ptyId) => ptyId === 'pty_bridge')
  try {
    await deliverTerminalDispatch({
      runtime: {
        sendTerminalAgentPrompt: write,
        getOrchestrationDispatchAuthority: () => ({ ptyId: 'pty_bridge' })
      },
      kind: 'terminal',
      key,
      body,
      db,
      handle: 'term_worker',
      taskId: 'task_work',
      coordinator: 'term_supervisor',
      operationId: 'op'
    })
    expect(write.mock.calls[0][1]).toBe(body)
    expect(getDispatchBrief(db, key)).toBeUndefined()
  } finally {
    installTerminalDispatchCliAvailability(undefined)
  }
})

it('stores exact bytes and removes aged orphan files without deleting other profile files', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'orca-dispatch-brief-'))
  try {
    const live = await writeDispatchBriefFile(directory, remoteKey, body)
    const orphan = await writeDispatchBriefFile(directory, key, 'orphan')
    expect(await readFile(live!, 'utf8')).toBe(body)
    persistDispatchBrief(db, remoteKey, 'task_remote', body)
    const old = new Date('2020-01-01T00:00:00Z')
    await utimes(live!, old, old)
    await utimes(orphan!, old, old)
    await writeFile(path.join(directory, 'other.md'), 'keep this')
    await pruneDispatchBriefFiles(db, directory, new AbortController().signal)

    expect((await readdir(directory)).sort()).toEqual([
      'other.md',
      'remote_attachment-7deb3ea93ddc47ddfd0e4213.md'
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps an accepted send successful when storing its observation marker fails', async () => {
  db.db.exec(`CREATE TRIGGER reject_delivery BEFORE INSERT ON dispatch_terminal_deliveries
    BEGIN SELECT RAISE(ABORT, 'injected marker failure'); END;`)
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const result = await deliverTerminalDispatch({
      runtime: {
        beginLiveDispatchOutputCapture: () => undefined,
        async sendTerminalAgentPrompt(_handle, _prompt, options) {
          await options.beforeWrite?.('pty')
          return { accepted: true }
        }
      },
      kind: 'terminal',
      key,
      db,
      handle: 'term_worker',
      taskId: 'task_work',
      coordinator: 'term_supervisor',
      body: 'Run the task',
      operationId: 'marker-test'
    })
    expect(result).toEqual({ accepted: true })
    expect(db.db.prepare('SELECT dispatch_id FROM dispatch_terminal_deliveries').all()).toEqual([])
  } finally {
    warning.mockRestore()
  }
})
