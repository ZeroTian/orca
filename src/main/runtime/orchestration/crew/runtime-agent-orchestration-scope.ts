import type { OrchestrationDb } from '../db/orchestration-db'
import type { DispatchContextRow } from '../db/orchestration-records'
import type { RuntimeAgentOrchestrationDependencies } from './runtime-agent-orchestration-projection'
import { createCanonicalSessionPaneResolver } from '../addressing/session-lineage/structured-session-lineage'
import { isStructuredWorkerHandle } from '../../../../shared/orchestration/workers/structured-worker-handle'
import {
  structuredAgentSessionPaneKey,
  structuredAgentSessionTabId
} from '../../../../shared/agent-session/view/structured-agent-session-projection'
import { parsePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'

export function createOrchestrationProjectionScope(
  db: OrchestrationDb | null,
  deps: RuntimeAgentOrchestrationDependencies,
  now = Date.now()
) {
  const tasks = new Map<string, ReturnType<OrchestrationDb['getTask']>>()
  const runs = new Map<string, ReturnType<OrchestrationDb['getRun']>>()
  const panes = new Map<string, ReturnType<OrchestrationDb['runsBoundToPane']>>()
  const records = deps.getSessionRecords()
  const resolve = createCanonicalSessionPaneResolver(records)
  const sessionDispatches = (sessions?: readonly string[]) => {
    const destinations = new Map<
      string,
      ReturnType<OrchestrationDb['listSessionDispatchesForPresentation']>[number]
    >()
    for (const candidate of db?.listSessionDispatchesForPresentation(now, sessions) ?? []) {
      if (!candidate.dispatch.assignee_orca_session_id) {
        continue
      }
      const paneKey = resolve(candidate.dispatch.assignee_orca_session_id)
      const previous = destinations.get(paneKey)
      const active =
        candidate.dispatch.status === 'pending' || candidate.dispatch.status === 'dispatched'
      const previousActive =
        previous?.dispatch.status === 'pending' || previous?.dispatch.status === 'dispatched'
      if (
        !previous ||
        (active && !previousActive) ||
        (active === previousActive && candidate.order > previous.order)
      ) {
        destinations.set(paneKey, candidate)
      }
    }
    return destinations
  }
  return {
    now,
    records,
    resolve,
    sessionDispatches,
    sessionDispatchForPane: (
      paneKey: string
    ): { dispatch: DispatchContextRow; order: number } | undefined => {
      const parsed = parsePaneKey(paneKey)
      const prefix = 'structured-agent-session-'
      if (!parsed?.tabId.startsWith(prefix)) {
        return undefined
      }
      const session = parsed.tabId.slice(prefix.length)
      if (
        structuredAgentSessionPaneKey(structuredAgentSessionTabId(session), session) !== paneKey
      ) {
        return undefined
      }
      const ids = new Set([session])
      const visit = (id: string) => {
        for (const predecessor of records?.listClearedFrom?.(id) ?? []) {
          if (!ids.has(predecessor)) {
            ids.add(predecessor)
            visit(predecessor)
          }
        }
      }
      visit(session)
      // Old record readers have no predecessor index; only their compatibility path enumerates.
      if (records && !records.listClearedFrom) {
        for (const record of records.listRecords()) {
          ids.add(record.sessionId)
        }
      }
      return sessionDispatches([...ids]).get(paneKey)
    },
    resolveTerminal: (storedHandle: string | null | undefined, storedPaneKey: string | null) =>
      resolveLivePane(deps, storedHandle, storedPaneKey),
    task: (id: string, run: string) => {
      const key = `${run}:${id}`
      if (!tasks.has(key)) {
        tasks.set(key, db?.getTask?.(id, run))
      }
      return tasks.get(key)
    },
    run: (id: string) => {
      if (!runs.has(id)) {
        runs.set(id, db?.getRun?.(id))
      }
      return runs.get(id)
    },
    paneRuns: (id: string) => {
      if (!panes.has(id)) {
        panes.set(id, db?.runsBoundToPane?.(id) ?? [])
      }
      return panes.get(id) ?? []
    }
  }
}

/** Never publish stale process-local handles; re-resolve the durable pane key, retaining it while offline so restored rows can nest again. */
function resolveLivePane(
  deps: RuntimeAgentOrchestrationDependencies,
  storedHandle: string | null | undefined,
  storedPaneKey: string | null
): { handle?: string; paneKey?: string } {
  // Structured mailbox panes are credentials, including stale rows with no current public proof.
  if (isStructuredWorkerHandle(storedHandle)) {
    return {}
  }
  if (storedHandle && deps.getWorktreeId(storedHandle) !== null) {
    return {
      handle: storedHandle,
      paneKey: deps.getPaneKey(storedHandle) ?? storedPaneKey ?? undefined
    }
  }
  if (storedPaneKey?.startsWith('structured-agent-session-')) {
    return {}
  }
  if (!storedPaneKey) {
    return {}
  }
  const liveHandle = deps.getHandleForPaneKey(storedPaneKey)
  if (isStructuredWorkerHandle(liveHandle)) {
    return {}
  }
  if (!liveHandle) {
    return { paneKey: storedPaneKey }
  }
  return { handle: liveHandle, paneKey: deps.getPaneKey(liveHandle) ?? storedPaneKey }
}
