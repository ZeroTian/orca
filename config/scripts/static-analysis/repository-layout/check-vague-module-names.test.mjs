import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const guardScript = join(import.meta.dirname, 'check-vague-module-names.mjs')

function runGuard(args, cwd) {
  return spawnSync(process.execPath, [guardScript, ...args], { cwd, encoding: 'utf8' })
}

test('rejects vague file stems and folder segments in the guarded directories', () => {
  const paths = [
    'src/renderer/src/tabs-helpers.ts',
    'src/main/terminal-utils.ts',
    'src/shared/misc/foo.ts',
    'src/shared/shared-stuff.ts',
    'mobile/terminal.shared-stuff.ts',
    'src/main/common.ts',
    'tests/HELPERS/workspace.test.ts',
    'mobile/terminal_COMMON.integration.test.ts',
    'config/scripts/launch_misc.e2e.mjs'
  ]
  const result = runGuard(['--files', ...paths])

  assert.equal(result.status, 1, result.stderr)
  for (const path of paths) {
    assert.ok(result.stderr.includes(path), path)
  }
  assert.match(result.stderr, /tab-group-state/)
})

test('allows domain names and ignores paths outside the guarded directories', () => {
  const result = runGuard([
    '--files',
    'src/shared/git/metadata/git-common-directory.ts',
    'src/main/tab-group-state.ts',
    'src/main/runtime/orchestration/db/messages/helper-mailbox-hand-back.ts',
    'docs/common.ts',
    'config/utils/foo.ts'
  ])

  assert.equal(result.status, 0, result.stderr)
})

test('failed Git diff cannot pass as an empty addition list', () => {
  const result = runGuard(['--base', 'invalid ref', '--head', 'HEAD'])

  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /git diff/i)
})

test('checks added and renamed Git paths and ignores modified legacy files', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'orca-vague-module-guard-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Vague Module Guard Test',
        '-c',
        'user.email=guard-test@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=.git/no-hooks',
        ...args
      ],
      { cwd, encoding: 'utf8' }
    ).trim()
  const write = (path, contents) => {
    const file = join(cwd, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents)
  }

  git('init', '--quiet')
  write('src/main/common.ts', 'existing legacy module\n')
  write('src/shared/git-paths.ts', 'rename source content\n')
  git('add', '-A')
  git('commit', '--quiet', '-m', 'base')
  const base = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/main', base)

  write('src/main/common.ts', 'modified legacy module\n')
  write('src/new path/terminal-utils.ts', 'new vague module\n')
  git('mv', 'src/shared/git-paths.ts', 'src/shared/git-common.ts')
  git('add', '-A')
  git('commit', '--quiet', '-m', 'head')
  const head = git('rev-parse', 'HEAD')

  for (const args of [[], ['--base', base, '--head', head]]) {
    const result = runGuard(args, cwd)

    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /src\/new path\/terminal-utils\.ts/)
    assert.match(result.stderr, /src\/shared\/git-common\.ts/)
    assert.doesNotMatch(result.stderr, /src\/main\/common\.ts/)
  }
})
