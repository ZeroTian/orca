import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RpcDispatcher } from '../../../dispatcher'
import { OrcaRuntimeService } from '../../../../orca-runtime'
import { OrchestrationDb } from '../../../../orchestration/db/orchestration-db'
import { persistDispatchBrief } from '../../../../orchestration/db/dispatch-brief/dispatch-brief-store'
import { ORCHESTRATION_DISPATCH_METHODS } from '../runs/dispatch-methods'
import { ORCHESTRATION_CONTRACT_VERSION } from '../../../../../../shared/orchestration/orchestration-runtime-capabilities'
import type { OrchestrationCompatibilityEvidence } from '../../../../../../shared/orchestration/orchestration-compatibility-evidence'
import { noteRemoteRunLinkPeerRun } from '../../../../orchestration/db/remote-owned/remote-placement-hold'
import { openRemoteRunLink } from '../../../../orchestration/db/remote-owned/remote-run-links'
import { ensureRemoteDispatchRecord } from '../../../../orchestration/db/remote-owned/remote-dispatch-identity'

const hostScope = { kind: 'local', hostId: 'local' } as const
const first = {
  terminalHandle: 'term_first',
  paneKey: 'tab_a:11111111-1111-4111-8111-111111111111',
  launchToken: 'first-secret'
}
const moved = { ...first, paneKey: 'tab_moved:11111111-1111-4111-8111-111111111111' }
const second = {
  terminalHandle: 'term_second',
  paneKey: 'tab_b:22222222-2222-4222-8222-222222222222',
  launchToken: 'second-secret'
}
const hash = (secret: string) => createHash('sha256').update(secret).digest('hex')
const PRIMARY_SERVER = {
  environmentId: 'env_remote',
  name: 'Paired execution host',
  peerFingerprint: 'execution_identity',
  homePeerFingerprint: 'home_identity',
  pairingRevision: 1
}
const fixture: { db: OrchestrationDb; runtime: OrcaRuntimeService }[] = []
let db: OrchestrationDb
let runtime: OrcaRuntimeService
let dispatcher: RpcDispatcher
let incarnation = 'first-pid:incarnation-1'
let firstPane = first.paneKey

function createRuntime() {
  const db = new OrchestrationDb(':memory:')
  const runtime = new OrcaRuntimeService()
  runtime.setOrchestrationDb(db)
  fixture.push({ runtime, db })
  return {
    runtime,
    db,
    dispatcher: new RpcDispatcher({ runtime, methods: ORCHESTRATION_DISPATCH_METHODS })
  }
}

beforeEach(() => {
  ;({ db, runtime, dispatcher } = createRuntime())
  incarnation = 'first-pid:incarnation-1'
  firstPane = first.paneKey
  vi.spyOn(runtime, 'getOrchestrationDispatchAuthority').mockImplementation((handle) => {
    const evidence = [first, second].find(({ terminalHandle }) => handle === terminalHandle)
    return evidence
      ? {
          terminalHandle: handle,
          ptyId: 'pty',
          worktreeId: 'wt',
          runtimeId: 'runtime',
          paneKey: handle === first.terminalHandle ? firstPane : evidence.paneKey,
          hostScope,
          processIncarnation: incarnation,
          launchTokenHash: hash(evidence.launchToken)
        }
      : null
  })
})

afterEach(() => {
  for (const { runtime, db } of fixture.splice(0)) {
    runtime.stopOrchestrationFederationRelay()
    db.close()
  }
  vi.restoreAllMocks()
})

function call(params: Record<string, unknown>, evidence?: OrchestrationCompatibilityEvidence) {
  return dispatcher.dispatch({
    id: 'request',
    authToken: 'test',
    method: 'orchestration.dispatchShow',
    params,
    orchestrationContractVersion: ORCHESTRATION_CONTRACT_VERSION,
    orchestrationCompatibilityEvidence: evidence
  })
}

function createDispatch(db: OrchestrationDb, runId: string) {
  const task = db.createTask({ spec: 'A mutable task spec', runId })
  const dispatch = db.createDispatchContext({
    taskId: task.id,
    assigneeHandle: first.terminalHandle,
    assigneePaneKey: first.paneKey,
    processIncarnation: incarnation,
    launchTokenHash: hash(first.launchToken),
    hostScope: JSON.stringify(hostScope),
    creator: { kind: 'system' },
    maxDepth: 3
  })
  return { task, dispatch }
}

function createRun(caller: typeof first) {
  return db.createRun({
    objective: 'Check brief access',
    coordinatorHandle: caller.terminalHandle,
    coordinatorPaneKey: caller.paneKey
  })
}

it('requires the stored process for terminal callers and never regenerates a snapshot', async () => {
  const run = createRun(second)
  const { task, dispatch } = createDispatch(db, run.id)
  const body = 'original\r\nwith CR\rverbatim\n'
  const params = { dispatch: dispatch.id, brief: true }

  await expect(call(params)).resolves.toMatchObject({
    ok: false,
    error: { code: 'snapshot_unavailable' }
  })
  persistDispatchBrief(db, { ownerKind: 'local', dispatchId: dispatch.id }, task.id, body)
  await expect(call(params, first)).resolves.toMatchObject({ ok: true, result: { brief: body } })
  await expect(call(params, { terminalHandle: first.terminalHandle })).resolves.toMatchObject({
    ok: false,
    error: { code: 'forbidden' }
  })
  await expect(call(params, { ...first, launchToken: 'bogus' })).resolves.toMatchObject({
    ok: false,
    error: { code: 'forbidden' }
  })
  firstPane = moved.paneKey
  await expect(call(params, moved)).resolves.toMatchObject({ ok: true, result: { brief: body } })
  incarnation = 'first-pid:incarnation-2'
  await expect(call(params, moved)).resolves.toMatchObject({
    ok: false,
    error: { code: 'forbidden' }
  })
  await expect(call(params)).resolves.toMatchObject({ ok: true, result: { brief: body } })
  await expect(call({ ...params, from: first.terminalHandle })).resolves.toMatchObject({
    ok: false,
    error: { code: 'invalid_argument' }
  })
})

it('forwards a home owner and a bound terminal coordinator to the real paired-host access check', async () => {
  const execution = createRuntime()
  const homeRun = createRun(first)
  createRun(second)
  const link = openRemoteRunLink(db, homeRun.id, PRIMARY_SERVER)
  const peer = execution.db.admitPeerRun({
    peerFingerprint: PRIMARY_SERVER.homePeerFingerprint,
    peerRun: { runId: homeRun.id, conversationId: link.conversation_id, label: 'Home' }
  })
  noteRemoteRunLinkPeerRun(db, link.conversation_id, peer.run_id)
  const { task, dispatch } = createDispatch(execution.db, peer.run_id)
  const body = `Original mentions execution Run ${peer.run_id}\r\n\rUnchanged\n`
  persistDispatchBrief(execution.db, { ownerKind: 'local', dispatchId: dispatch.id }, task.id, body)
  ensureRemoteDispatchRecord(db, link, { dispatchId: dispatch.id, taskId: task.id })
  vi.spyOn(runtime, 'resolveOrchestrationWorkerServer').mockResolvedValue(PRIMARY_SERVER)
  const forward = vi
    .spyOn(runtime, 'callOrchestrationWorkerServer')
    .mockImplementation(async (_server, method, params, _timeout, envelope) => {
      const response = await execution.dispatcher.dispatch(
        {
          id: 'peer-request',
          authToken: 'test',
          method,
          params,
          orchestrationContractVersion: ORCHESTRATION_CONTRACT_VERSION,
          orchestrationPeerRun: envelope?.orchestrationPeerRun
        },
        {
          clientKind: 'runtime',
          pairedDeviceId: 'paired_home',
          callerScope: { kind: 'runtime-paired', grants: [] },
          authenticatedCallerFingerprint: PRIMARY_SERVER.homePeerFingerprint
        }
      )
      if (!response.ok) {
        throw Object.assign(new Error(response.error.message), { code: response.error.code })
      }
      return response.result
    })

  const params = { dispatch: dispatch.id, brief: true }
  await expect(call(params, second)).resolves.toMatchObject({
    ok: false,
    error: { code: 'forbidden' }
  })
  expect(forward).not.toHaveBeenCalled()
  await expect(call(params)).resolves.toMatchObject({ ok: true, result: { brief: body } })
  await expect(call(params, first)).resolves.toMatchObject({ ok: true, result: { brief: body } })
})

it('allows a starting attachment to read its own brief with WSL evidence', async () => {
  const wsl = { kind: 'wsl', hostId: 'local', distro: 'Ubuntu' } as const
  vi.mocked(runtime.getOrchestrationDispatchAuthority).mockReturnValue({
    ...moved,
    hostScope: wsl,
    ptyId: 'pty_wsl',
    worktreeId: 'wt',
    runtimeId: 'runtime',
    processIncarnation: incarnation,
    launchTokenHash: hash(first.launchToken)
  })
  const dispatchId = 'ctx_remote_Abc'
  db.createRemoteDispatchAttachment({
    runId: 'run_home',
    dispatchId,
    taskId: 'task_remote',
    homePeerFingerprint: 'home',
    runtimeEpoch: 'runtime',
    protocolVersion: 1,
    mutationReceipt: {
      callerFingerprint: 'home',
      requestId: 'request',
      method: 'orchestration.federationAttachStart',
      payloadHash: 'request-hash'
    }
  })
  db.prepareRemoteAttachmentAuthority({
    dispatchId,
    terminalHandle: first.terminalHandle,
    worktreeId: 'wt',
    paneKey: first.paneKey,
    processIncarnation: incarnation,
    hostScope: JSON.stringify(wsl),
    setupState: 'not_applicable',
    effects: []
  })
  const body = 'Exact remote task\r\nwithout a local task record.'
  persistDispatchBrief(db, { ownerKind: 'remote_attachment', dispatchId }, 'task_remote', body)

  const params = { dispatch: dispatchId, brief: true }
  await expect(call(params, { ...moved, host: wsl })).resolves.toMatchObject({
    ok: true,
    result: { brief: body, ownerKind: 'remote_attachment' }
  })
  await expect(
    call(params, { ...moved, host: { ...wsl, distro: 'Debian' } })
  ).resolves.toMatchObject({
    ok: false,
    error: { code: 'forbidden' }
  })
})
