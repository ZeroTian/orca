import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const guardScript = join(import.meta.dirname, 'check-daemon-endpoint-invariants.mjs')

function runGuard(t, files) {
  const cwd = mkdtempSync(join(tmpdir(), 'orca-daemon-endpoint-guard-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  for (const [path, contents] of Object.entries(files)) {
    const file = join(cwd, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents)
  }
  return spawnSync(process.execPath, [guardScript], { cwd, encoding: 'utf8' })
}

test('rejects birthtimeMs reads in nested daemon production files with their locations', (t) => {
  const result = runGuard(t, {
    'src/main/daemon/endpoint/identity.ts': [
      "// Do not use 'birthtimeMs' to identify an entry.",
      '',
      'const identity = stat.birthtimeMs',
      'const otherIdentity = stat["birthtimeMs"]'
    ].join('\n')
  })

  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /identity\.ts:3:.*birthtimeMs/)
  assert.match(result.stderr, /identity\.ts:4:.*birthtimeMs/)
  assert.doesNotMatch(result.stderr, /identity\.ts:1:/)
})

test('rejects the old scratch socket prefix in literals and regexes', (t) => {
  const result = runGuard(t, {
    'src/main/daemon/endpoint/publication.ts': [
      "const localPrefix = '.b'",
      'const remotePrefix = ".b"',
      'const socket = `.b${token}`',
      'const legacyPattern = /^\\.b[0-9a-f]{10}$/',
      "const legacySocket = '.b0123456789'",
      'const fromUrl = "https://example.invalid"; const prefix = ".b"',
      '/* Avoid ".b" in socket names. */ const afterComment = ".b"'
    ].join('\n')
  })

  assert.equal(result.status, 1, result.stderr)
  for (const line of [1, 2, 3, 4, 5, 6, 7]) {
    assert.match(result.stderr, new RegExp('publication\\.ts:' + line + ':.*\\.b'))
  }
})

test('ignores rationale comments, tests and files outside the daemon TypeScript scope', (t) => {
  const result = runGuard(t, {
    'src/main/daemon/endpoint/ownership.ts': [
      '// Avoid ".b" socket names because released versions sweep them.',
      '/* Avoid birthtimeMs for entry identity.',
      " * Avoid /^\\.b[0-9a-f]{10}$/ and '.b' socket names. */",
      "const prefix = '.p'",
      "const suffix = '.backup'",
      'const identity = stat.ino'
    ].join('\n'),
    'src/main/daemon/endpoint/ownership.test.ts': "const fake = { birthtimeMs: 0, prefix: '.b' }",
    'src/main/daemon/legacy.js': "const legacy = { birthtimeMs: 0, prefix: '.b' }",
    'src/main/other.ts': "const unrelated = { birthtimeMs: 0, prefix: '.b' }"
  })

  assert.equal(result.status, 0, result.stderr)
})
