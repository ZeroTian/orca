const LEADING_BANNER = [
  'individual quota reached',
  "you've hit your usage limit",
  'you have hit your usage limit',
  "you've reached your usage limit",
  'you have reached your usage limit',
  'usage limit reached',
  'daily quota exceeded',
  'monthly quota exceeded',
  'quota exceeded',
  'selected model is at capacity',
  'model is at capacity',
  'resource has been exhausted'
]

const PROVIDER_TOKENS = [
  'insufficient_quota',
  'rate_limit_exceeded',
  'resource_exhausted',
  'overloaded_error',
  'tokens_limit_reached',
  'http 429',
  'status 429',
  '429 too many requests',
  'error 429',
  'api error: 429'
]

const GENERIC_PHRASES = [
  'quota reached',
  'rate limit',
  'too many requests',
  'at capacity',
  'out of credits',
  'credit balance is too low'
]

function containsPhrase(line: string, phrase: string): boolean {
  const start = line.indexOf(phrase)
  return (
    start !== -1 &&
    !/[a-z0-9_]/.test(line[start - 1] ?? '') &&
    !/[a-z0-9_]/.test(line[start + phrase.length] ?? '')
  )
}

export function matchWorkerQuotaLine(raw: string, custom: readonly string[]): string | undefined {
  const line = raw.trim().toLowerCase()
  if (
    /^(?:[+-]|@@|\/\/|\/\*|[*#>|$❯›] |\S+:\d+:)/.test(line) ||
    /^(?:example|e\.g\.|for example|sample|note|docs?|test|fixture|spec|expected|actual|assert|mock|stub)\s*[:-]/.test(
      line
    ) ||
    /^(?:["'`]).*(?:["'`])$/.test(line)
  ) {
    return undefined
  }
  const positive = line.replace(/["`][^"`]*["`]|(?<!\w)'[^']*'(?!\w)/g, ' ')
  const banner = positive.replace(/^[⚠✖✘✕■●•│┃╰╭├└─\s]*/, '')
  const leading = LEADING_BANNER.find(
    (phrase) =>
      banner.startsWith(phrase) &&
      (banner.length === phrase.length || /^[.!…,;:\s—–-]/.test(banner.slice(phrase.length)))
  )
  const token = PROVIDER_TOKENS.find((phrase) => containsPhrase(positive, phrase))
  if (leading || token) {
    return leading ?? token
  }
  if (
    /^(?:⚠|✖|error|warn(?:ing)?|failed)\b|^[⚠✖]|\b(?:retry|try again|reset|upgrade|wait)\b/.test(
      positive
    )
  ) {
    const generic = GENERIC_PHRASES.find((phrase) => containsPhrase(positive, phrase))
    if (generic) {
      return generic
    }
  }
  const customIndex = custom.findIndex((phrase) => positive.includes(phrase))
  return customIndex === -1 ? undefined : `custom-${customIndex + 1}`
}
