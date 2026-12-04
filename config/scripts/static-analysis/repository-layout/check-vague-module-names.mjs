import { execFileSync } from 'node:child_process'
import { posix } from 'node:path'
import { parseArgs } from 'node:util'

const checkedDirectories = ['src/', 'tests/', 'mobile/', 'config/scripts/']
const vagueFolderNames = new Set(['helpers', 'utils', 'common', 'misc', 'shared-stuff'])
const vagueFileSuffix = /(?:[-_](?:helpers|utils|common|misc)|shared-stuff)$/

function checkNames(args) {
  let paths
  if (args[0] === '--files') {
    paths = args.slice(1)
  } else {
    try {
      const {
        values: { base, head }
      } = parseArgs({
        args,
        options: {
          base: { type: 'string', default: 'origin/main' },
          head: { type: 'string', default: 'HEAD' }
        }
      })
      if (base.startsWith('-') || head.startsWith('-')) {
        throw new Error('Git refs must not start with a dash.')
      }
      // A rename introduces a new path even when the blob was already present.
      paths = execFileSync(
        'git',
        ['diff', '--diff-filter=A', '--name-only', '-z', '--no-renames', base, head, '--'],
        { encoding: 'utf8' }
      ).split('\0')
    } catch (error) {
      console.error(error.message)
      console.error(
        'Usage: check-vague-module-names.mjs [--base <ref>] [--head <ref>] | --files <path>...'
      )
      return 2
    }
  }

  const violations = paths.filter((path) => {
    if (!checkedDirectories.some((directory) => path.startsWith(directory))) {
      return false
    }

    const segments = path.toLowerCase().split('/')
    const filename = segments.pop()
    const stem = posix
      .basename(filename, posix.extname(filename))
      .replace(/(?:\.(?:test|spec|integration|e2e))+$/, '')
    return (
      segments.some((segment) => vagueFolderNames.has(segment)) ||
      vagueFolderNames.has(stem) ||
      vagueFileSuffix.test(stem)
    )
  })

  if (violations.length === 0) {
    console.log('Vague module name guard passed.')
    return 0
  }

  for (const path of violations) {
    console.error(`Vague module name in ${JSON.stringify(path)}`)
  }
  console.error(
    'Use a concrete domain name, such as tab-group-state.ts or terminal-orphan-cleanup.ts.'
  )
  return 1
}

process.exitCode = checkNames(process.argv.slice(2))
