import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  getAppEnvironment,
  hasAppEnvironment
} from '../../../../../shared/app-lifecycle/app-environment'
import type { TerminalDispatchKey } from '../../db/dispatch-brief/dispatch-brief-store'
import type { OrchestrationDb } from '../../db/orchestration-db'
import { potentiallyLiveRemoteAttachmentSql } from '../../db/federation/remote-attachment-liveness'

const BRIEF_FILE = /^(local|remote_attachment)-[0-9a-f]{24}\.md$/
const BRIEF_TEMP = /^(local|remote_attachment)-[0-9a-f]{24}\.md\.[0-9a-f-]{36}\.tmp$/
const HOUR_MS = 3_600_000

export function dispatchBriefFileName({ ownerKind, dispatchId }: TerminalDispatchKey): string {
  return `${ownerKind}-${createHash('sha256').update(dispatchId).digest('hex').slice(0, 24)}.md`
}

export function dispatchBriefDirectory(): string | undefined {
  if (!hasAppEnvironment()) {
    return undefined
  }
  return path.resolve(getAppEnvironment().getPath('userData'), 'orchestration-dispatches')
}

function withinDirectory(dir: string, fileName: string): string {
  const target = path.resolve(dir, fileName)
  if (path.dirname(target) !== path.resolve(dir)) {
    throw new Error('Dispatch brief path escaped its profile directory.')
  }
  return target
}

export async function writeDispatchBriefFile(
  dir: string,
  key: TerminalDispatchKey,
  body: string
): Promise<string | undefined> {
  const target = withinDirectory(dir, dispatchBriefFileName(key))
  const temp = withinDirectory(dir, `${path.basename(target)}.${randomUUID()}.tmp`)
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!(await lstat(dir)).isDirectory()) {
      throw new Error('Dispatch brief directory is not a real directory.')
    }
    await writeFile(temp, body, { mode: 0o600, flag: 'wx' })
    await rename(temp, target)
    return target
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    console.warn('[orchestration] Dispatch brief file unavailable; use the CLI', error)
    return undefined
  }
}

const PROTECTED_BRIEFS_SQL = `
  SELECT 'local' AS owner_kind, id AS dispatch_id FROM dispatch_contexts
  WHERE status IN ('pending', 'dispatched')
  UNION SELECT 'local', dispatch_id FROM worker_dispatches
  WHERE ${potentiallyLiveRemoteAttachmentSql()}
  UNION SELECT 'remote_attachment', dispatch_id FROM remote_dispatch_attachments
  WHERE ${potentiallyLiveRemoteAttachmentSql()}
  UNION SELECT owner_kind, dispatch_id FROM dispatch_briefs
  WHERE julianday(created_at) > julianday('now', '-24 hours')
`

export async function pruneDispatchBriefFiles(
  db: OrchestrationDb,
  dir: string,
  signal: AbortSignal
): Promise<void> {
  const root = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return null
  })
  if (!root?.isDirectory() || signal.aborted) {
    return
  }
  const files = await readdir(dir, { withFileTypes: true })
  if (signal.aborted) {
    return
  }
  const protectedNames = new Set(
    db.db
      .prepare(PROTECTED_BRIEFS_SQL)
      .all()
      .flatMap(({ owner_kind, dispatch_id }) =>
        (owner_kind === 'local' || owner_kind === 'remote_attachment') &&
        typeof dispatch_id === 'string'
          ? [dispatchBriefFileName({ ownerKind: owner_kind, dispatchId: dispatch_id })]
          : []
      )
  )
  for (const file of files) {
    if (signal.aborted) {
      return
    }
    const temp = BRIEF_TEMP.test(file.name)
    if (
      !file.isFile() ||
      (!temp && (!BRIEF_FILE.test(file.name) || protectedNames.has(file.name)))
    ) {
      continue
    }
    const target = withinDirectory(dir, file.name)
    try {
      const stat = await lstat(target)
      if (
        !signal.aborted &&
        stat.isFile() &&
        stat.mtimeMs < Date.now() - (temp ? HOUR_MS : 24 * HOUR_MS)
      ) {
        await unlink(target)
      }
    } catch (error) {
      if ((error instanceof Error && 'code' in error ? error.code : undefined) !== 'ENOENT') {
        console.warn('[orchestration] Dispatch brief cleanup failed', error)
      }
    }
  }
}
