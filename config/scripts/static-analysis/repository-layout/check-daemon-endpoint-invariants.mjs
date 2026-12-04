import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const daemonDirectory = 'src/main/daemon'
// Keep quoted text intact so a URL or a socket literal cannot be mistaken for a comment.
const commentsAndLiterals = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|\\./g
const birthtime = /\bbirthtimeMs\b/
const scratchPrefix = /\\\.b(?![\w])|['"`]\.b(?:[0-9a-f]{10})?(?=['"`]|\$\{)/

function checkDaemonEndpoints() {
  let violations = 0
  const files = readdirSync(daemonDirectory, { recursive: true, withFileTypes: true })
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.ts') || file.name.endsWith('.test.ts')) {
      continue
    }

    const path = join(file.parentPath, file.name)
    const source = readFileSync(path, 'utf8')
    const code = source.replace(commentsAndLiterals, (token) =>
      token.startsWith('/') ? token.replace(/[^\r\n]/g, ' ') : token
    )
    for (const [index, line] of code.split('\n').entries()) {
      const location = `${path}:${index + 1}`
      if (birthtime.test(line)) {
        console.error(`${location}: Probe endpoint liveness instead of checking birthtimeMs.`)
        violations++
      }
      if (scratchPrefix.test(line)) {
        console.error(`${location}: Use .p for scratch sockets because released builds sweep .b.`)
        violations++
      }
    }
  }

  if (violations === 0) {
    console.log('Daemon endpoint invariant guard passed.')
  }
  return violations === 0 ? 0 : 1
}

process.exitCode = checkDaemonEndpoints()
