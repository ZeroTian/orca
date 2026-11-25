import type { DirectoryAccountAgentDefinition } from '../../../native-chat/agent-session-wire/providers/structured-agent-definition'
import { CODEX_STRUCTURED_HANDLE_NAMESPACE } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { isCodexTurnOptionKey } from '../turns/codex-turn-option-keys'

export const OPENCRAB_STRUCTURED_AGENT: DirectoryAccountAgentDefinition = {
  agent: 'opencrab',
  handleTransport: CODEX_STRUCTURED_HANDLE_NAMESPACE.transport,
  accountHomeVariable: 'CODEX_HOME',
  instructionsEachStart: false,
  capabilities: {
    rewind: true,
    fork: 'checkpoint',
    compact: true,
    mcpServers: true,
    threadGoal: true,
    contextUsage: true,
    imagePrompts: true,
    steering: 'inject',
    approvalEnforcement: 'provider'
  },
  restingOptions: {
    acceptsKey: isCodexTurnOptionKey,
    fallbackModels: () => null,
    effortDefaultsToModel: false
  }
}
