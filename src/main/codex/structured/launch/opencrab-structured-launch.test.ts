import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { codexStructuredLaunchPart } from './codex-structured-launch-resolution'
import { agentSessionRecordFixture } from '../../../native-chat/testing/agent-session-record-test-fixture'
import { NO_LINKED_SKILLS } from '../../../native-chat/native-chat-skill-roots'
import { SessionMcpTools } from '../../../mcp-servers/session-mcp-tools'

it('selects the OpenCrab binary for an OpenCrab structured invocation when Codex is also installed', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'orca-opencrab-launch-'))
  try {
    const suffix = process.platform === 'win32' ? '.exe' : ''
    const opencrab = path.join(directory, `opencrab${suffix}`)
    await Promise.all([
      writeFile(opencrab, '', { mode: 0o755 }),
      writeFile(path.join(directory, `codex${suffix}`), '', { mode: 0o755 })
    ])
    const resolveLaunch = codexStructuredLaunchPart({
      agent: 'opencrab',
      resolveLaunchArgs: () => [],
      savedSession: { hasProviderTurn: async () => false }
    })
    const record = agentSessionRecordFixture({
      sessionId: 'sess_opencrab',
      provider: 'opencrab',
      accountHome: { variable: 'CODEX_HOME', path: directory }
    })
    const environment = async () => ({ PATH: directory })
    const { launch } = await resolveLaunch(
      {
        record,
        launchDirectory: async () => directory,
        environment,
        baseEnvironment: environment,
        launchEnv: () => ({}),
        visuals: async () => null,
        instructions: async () => null,
        toolServers: async () => SessionMcpTools.none,
        linkedSkills: async () => NO_LINKED_SKILLS,
        linkedSkillsRefused: () => undefined,
        commandSettings: () => ({}),
        readOnly: null,
        toolFree: false
      },
      {
        sessionId: record.sessionId,
        agent: 'opencrab',
        workspaceId: record.location.workspaceId,
        hostId: record.location.executionHostId,
        providerHandle: null
      }
    )
    expect(launch.command).toBe(opencrab)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
