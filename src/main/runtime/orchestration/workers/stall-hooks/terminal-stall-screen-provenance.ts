import { stripAnsiEscapeSequences } from '../../../../../shared/terminal/protocol/escape/ansi-escape-sequences'
import { stripTerminalControl } from '../../../../../shared/terminal/protocol/escape/terminal-control-stripping'
import type { RuntimeTerminalRead } from '../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import { redactString } from '../../../../../shared/observability/redactor'
import {
  replaceDispatchCapabilities,
  validWorkerTerminalWrapRows
} from '../../terminal-authority/views/worker-terminal-redaction'
import { matchWorkerQuotaLine } from './worker-quota-pattern-matcher'

const CURSOR_FORWARD = new RegExp(`${String.fromCharCode(27)}\\[\\d*C`, 'g')

function visibleText(text: string): string {
  return stripTerminalControl(
    stripAnsiEscapeSequences(text.replace(CURSOR_FORWARD, ' ').replace(/\t/g, ' '))
  ).replace(/\r\n|\r/g, '\n')
}

function normalizeLine(text: string): string {
  return text.trim().replace(/[^\S\n]+/g, ' ')
}

export function meaningfulLiveToken(raw: string): string | undefined {
  const tokens = visibleText(raw)
    .split('\n')
    .map((line) => line.trim())
    // A dash can introduce a list item. A bare spinner glyph leaves no token.
    .filter((line) => !/^(?:[\u2800-\u28ff]|[|/\\](?=\s|$))/.test(line))
    .map((line) => line.replace(/[|/\\\-\s\u2800-\u28ff]/g, ''))
    .filter((token) => token.length >= 4)
  return tokens.join('\n') || undefined
}

function liveScreenLines(view: RuntimeTerminalRead | undefined, liveLines: readonly string[]) {
  if (
    view?.source !== 'screen' ||
    !validWorkerTerminalWrapRows(view.tail, view.tailRows) ||
    view.tailRows[0]?.wrapped !== false
  ) {
    return []
  }
  const rows = view.tailRows
  const logical: string[] = []
  for (const [i, line] of view.tail.entries()) {
    if (rows[i].wrapped) {
      logical[logical.length - 1] += (rows[i - 1].trailingSpaces > 0 ? ' ' : '') + line
    } else {
      logical.push(line)
    }
  }
  const known = new Set(liveLines)
  return logical.flatMap((line, index) => {
    const normalized = normalizeLine(line)
    return (index > 0 || (!view.limited && !view.truncated)) &&
      normalized.length >= 4 &&
      known.has(normalized)
      ? [normalized]
      : []
  })
}

function excerptOf(
  lines: readonly string[],
  maxLines: number,
  maxChars: number
): string | undefined {
  const complete = lines
    .slice(-maxLines)
    .map((line) => redactString(replaceDispatchCapabilities(line).value))
  const excerpt = complete.join('\n')
  return excerpt && excerpt.length <= maxChars && Buffer.byteLength(excerpt) <= 3_000
    ? excerpt
    : undefined
}

/** Call only after revalidating the pinned dispatch, process and output sequence. */
export function inspectStallOutput(
  ring: { text: string; truncated: boolean },
  view: RuntimeTerminalRead | undefined,
  custom: readonly string[],
  checkQuota: boolean
): { matchedPatternLabel?: string; quotaExcerpt?: string; idleExcerpt?: string } {
  const liveLines = visibleText(ring.text).split('\n').map(normalizeLine)
  // A clipped head cannot prove a line's beginning, even for matching alone.
  if (ring.truncated) {
    liveLines.shift()
  }
  const screen = ring.truncated ? [] : liveScreenLines(view, liveLines)
  const quotaLines = checkQuota ? screen.filter((line) => matchWorkerQuotaLine(line, custom)) : []
  const recentLiveLines = liveLines.filter(Boolean).slice(-30)
  let remainingBytes = 4_096
  const recentCandidates = recentLiveLines.toReversed().filter((line) => {
    remainingBytes -= Buffer.byteLength(line) + 1
    return remainingBytes >= 0
  })
  const candidate = checkQuota
    ? [...quotaLines.toReversed(), ...recentCandidates]
        .map((line) => matchWorkerQuotaLine(line, custom))
        .find((match) => match !== undefined)
    : undefined
  return {
    matchedPatternLabel: candidate,
    quotaExcerpt: excerptOf(quotaLines, 3, 2_000),
    idleExcerpt: excerptOf(
      screen.filter((line) => meaningfulLiveToken(line)),
      5,
      1_000
    )
  }
}
