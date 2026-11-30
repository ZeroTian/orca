import { DISPATCH_BRIEF_ERROR_CODES } from '../../../../../shared/rpc-contract/orchestration/dispatch-brief-error-codes'
import { countAgentTuiInputLines } from '../../../../../shared/agent-launch/startup/agent-tui-input-clear'
import { ORCA_DISPATCH_PROMPT_LEAD_LINE } from '../../../../../shared/orchestration/workers/orca-dispatch-status-prompt'
import { OrchestrationError } from '../../orchestration-error'
import type { OrchestrationCliCommand } from './orchestration-cli-command'
import { windowsSandboxLine } from './worker-dispatch-preamble'

const MAX_BYTES = 2_500
const MAX_LINES = 40
const CLI_ID = /^[a-z0-9_:@./-]+$/i

function safeDisplay(value: string): string {
  return Array.from(value, (character) =>
    character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? ' ' : character
  ).join('')
}

export function shouldExternalizeTerminalPreamble(
  body: string,
  { maxInlineBytes = 4_096, maxInlineLines = 70 } = {}
): boolean {
  return Buffer.byteLength(body) > maxInlineBytes || countAgentTuiInputLines(body) > maxInlineLines
}

export function renderCompactTerminalDispatchEnvelope(args: {
  taskId: string
  dispatchId: string
  handle: string
  coordinator: string
  coordinatedFrom?: string
  cli: OrchestrationCliCommand
  runsOnNativeWindows?: boolean
  localFilePath?: string
}): string {
  const { taskId, dispatchId, handle, cli, localFilePath } = args
  const coordinator = safeDisplay(args.coordinator)
  const location = args.coordinatedFrom && safeDisplay(args.coordinatedFrom)
  const windowsHelp = windowsSandboxLine(cli, args.runsOnNativeWindows).trimEnd()
  const head = [
    ORCA_DISPATCH_PROMPT_LEAD_LINE,
    `Task: ${taskId} | Dispatch: ${dispatchId}`,
    ...(windowsHelp ? [windowsHelp] : []),
    `READ FULL BRIEF FIRST: ${cli} orchestration dispatch-show --dispatch ${dispatchId} --brief`
  ]
  const finish =
    `FINISH: ${cli} orchestration send --from ${handle} --type worker_done ` +
    `--task-id ${taskId} --dispatch-id ${dispatchId} --subject "<status>" --body "<what you did, found, and what remains>" --outcome succeeded`
  const ask = `ASK: ${cli} orchestration ask --from ${handle} --question "<your question>"`
  const idle = 'After worker_done, return to an idle prompt and wait for new work.'
  const full = [
    ...head,
    `Coordinator: ${coordinator}${location ? ` (from ${location})` : ''}`,
    ask,
    finish,
    idle,
    'Read the complete brief before beginning the task. It includes the task and reporting instructions.'
  ]
  const variants = [
    ...(localFilePath &&
    Buffer.byteLength(localFilePath) <= 512 &&
    safeDisplay(localFilePath) === localFilePath
      ? [[...head, `Local brief file: ${localFilePath}`, ...full.slice(head.length)]]
      : []),
    full,
    [...head, `Coordinator: ${coordinator}`, ask, finish, idle],
    [...head, finish]
  ]
  // The same command runs in POSIX, PowerShell and cmd; these tokens need no shell quoting.
  const validIds = [taskId, dispatchId, handle].every(
    (id) => CLI_ID.test(id) && !id.startsWith('-')
  )
  for (const lines of variants) {
    const rendered = lines.join('\n')
    if (
      validIds &&
      Buffer.byteLength(rendered) <= MAX_BYTES &&
      countAgentTuiInputLines(rendered) <= MAX_LINES
    ) {
      return rendered
    }
  }
  const shortest = variants.at(-1)!.join('\n')
  throw new OrchestrationError(
    DISPATCH_BRIEF_ERROR_CODES.envelopeTooLarge,
    'The compact Dispatch brief command cannot be rendered within the terminal input limits.',
    {
      effectsApplied: false,
      renderedBytes: Buffer.byteLength(shortest),
      renderedLines: countAgentTuiInputLines(shortest),
      maxBytes: MAX_BYTES,
      maxLines: MAX_LINES
    }
  )
}
