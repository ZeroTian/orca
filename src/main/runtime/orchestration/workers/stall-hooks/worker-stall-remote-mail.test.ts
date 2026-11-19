import { expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from '../../../orca-runtime'
import { OrchestrationDb } from '../../db/orchestration-db'
import { importRemoteOwnedItem } from '../../db/remote-owned/remote-owned-import'
import { openRemoteRunLink, remoteServerPin } from '../../db/remote-owned/remote-run-links'
import { syncFederatedDispatch } from '../../legacy-remote-home/federation-sync'
import { persistStallAdvisory } from './terminal-worker-stall-advisory'

const server = {
  environmentId: 'env_remote',
  name: 'Execution host',
  peerFingerprint: 'execution',
  homePeerFingerprint: 'home',
  pairingRevision: 1
}
const episode = {
  episode_seq: 1,
  last_any_output_at: 0,
  last_meaningful_activity_at: 0,
  last_notified_at: null,
  last_advisory_kind: null,
  last_message_id: null,
  last_mailbox_handle: null,
  wake_pending: 0
}
const paneKey = 'tab_worker:11111111-1111-4111-8111-111111111111'
const processIncarnation = 'pty_worker:process'
const handle = 'term_worker'

function createDispatch(db: OrchestrationDb, runId: string) {
  const task = db.createTask({ runId, spec: 'Check stall relay' })
  return db.createDispatchContext({
    taskId: task.id,
    assigneeHandle: handle,
    assigneePaneKey: paneKey,
    processIncarnation,
    creator: { kind: 'system' },
    maxDepth: 3
  })
}

it.each(['paired', 'federated'] as const)(
  'delivers a %s stall advisory to the home Run mailbox',
  async (mode) => {
    const home = new OrchestrationDb(':memory:')
    const execution = new OrchestrationDb(':memory:')
    try {
      const run = home.createRun({
        objective: 'Check remote stall mail',
        coordinatorHandle: null,
        coordinatorPaneKey: null
      })
      let messageId: string
      if (mode === 'paired') {
        const link = openRemoteRunLink(home, run.id, server)
        const peer = execution.admitPeerRun({
          peerFingerprint: server.homePeerFingerprint,
          peerRun: { runId: run.id, conversationId: link.conversation_id, label: 'Home' }
        })
        const local = createDispatch(execution, peer.run_id)
        const result = persistStallAdvisory({
          db: execution,
          key: { ownerKind: 'local', dispatchId: local.id },
          dispatch: {
            local,
            taskId: local.task_id,
            handle,
            paneKey,
            processIncarnation,
            hostScope: null
          },
          state: episode,
          handle,
          kind: 'worker_idle_stall',
          now: 180_000
        })
        messageId = result.last_message_id!
        const queued = execution
          .listPendingFederationRelay(link.conversation_id, 'to_home')
          .find((item) => item.message_id === messageId)!
        expect(queued.kind).toBe('worker_mail')
        expect(JSON.parse(queued.payload)).toMatchObject({
          dispatchId: local.id,
          taskId: local.task_id
        })
        importRemoteOwnedItem(home, remoteServerPin(server), {
          conversationId: link.conversation_id,
          sequence: queued.sequence,
          messageId,
          kind: queued.kind,
          payload: queued.payload
        })
        expect(result.wake_pending).toBe(0)
      } else {
        const local = createDispatch(home, run.id)
        home.db
          .prepare(`INSERT INTO federated_dispatches
        (dispatch_id, environment_id, environment_name, peer_fingerprint, protocol_version)
        VALUES (?, ?, ?, ?, 1)`)
          .run(local.id, server.environmentId, server.name, server.peerFingerprint)
        execution.createRemoteDispatchAttachment({
          runId: run.id,
          dispatchId: local.id,
          taskId: local.task_id,
          homePeerFingerprint: server.homePeerFingerprint,
          runtimeEpoch: 'runtime_remote',
          protocolVersion: 1,
          mutationReceipt: {
            callerFingerprint: server.homePeerFingerprint,
            requestId: 'attach-request',
            method: 'orchestration.federationAttachStart',
            payloadHash: 'attach-hash'
          }
        })
        const result = persistStallAdvisory({
          db: execution,
          key: { ownerKind: 'remote_attachment', dispatchId: local.id },
          dispatch: { taskId: local.task_id, handle, paneKey, processIncarnation, hostScope: null },
          state: episode,
          handle,
          kind: 'worker_idle_stall',
          now: 180_000
        })
        messageId = result.last_message_id!
        const runtime = new OrcaRuntimeService()
        vi.spyOn(runtime, 'getOrchestrationDb').mockReturnValue(home)
        vi.spyOn(runtime, 'resolveOrchestrationWorkerServer').mockResolvedValue(server)
        const notify = vi.spyOn(runtime, 'notifyMessageArrived').mockImplementation(() => undefined)
        vi.spyOn(runtime, 'callOrchestrationWorkerServer').mockImplementation(
          async (_server, method) => {
            if (method === 'orchestration.federationPull') {
              return {
                runtimeEpoch: 'runtime_remote',
                items: execution.listPendingFederationRelay(local.id, 'to_home')
              }
            }
            if (method === 'orchestration.federationAck') {
              return { acknowledgedThrough: 1 }
            }
            throw new Error(`Unexpected federation call ${method}`)
          }
        )
        expect(await syncFederatedDispatch(runtime, local.id)).toMatchObject({ imported: 1 })
        expect(notify).toHaveBeenCalledWith(`run:${run.id}`, 'escalation')
        expect(home.getDispatchContextById(local.id)?.status).toBe('dispatched')
      }

      const message = home.getMessageById(messageId)
      expect(message).toMatchObject({ to_handle: `run:${run.id}`, type: 'escalation' })
      const payload = JSON.parse(message!.payload!)
      expect(payload).toMatchObject({
        advisory: true,
        advisoryKind: 'worker_idle_stall',
        silenceSeconds: 180
      })
      expect(payload).not.toHaveProperty('stopReason')
    } finally {
      execution.close()
      home.close()
      vi.restoreAllMocks()
    }
  }
)
