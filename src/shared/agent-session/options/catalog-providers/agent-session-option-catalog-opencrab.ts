import { agentChoiceCliApply } from '../../../agent-launch/choices/agent-choice-cli-apply'
import type { AgentSessionOptionCatalog, CatalogOption } from './agent-session-option-catalog-types'

const OPENCRAB_EFFORT_CHOICES = [
  { value: 'none', label: 'None' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra' }
]

function opencrabEffort(
  defaultValue: string,
  supportedValues: readonly string[] = OPENCRAB_EFFORT_CHOICES.map((choice) => choice.value)
): CatalogOption {
  return {
    id: 'effort',
    label: 'Effort',
    category: 'thought_level',
    kind: {
      type: 'select',
      choices: OPENCRAB_EFFORT_CHOICES.filter((choice) => supportedValues.includes(choice.value)),
      defaultValue
    },
    apply: agentChoiceCliApply(
      'opencrab',
      [
        {
          kind: 'config',
          names: ['-c', '--config'],
          key: 'model_reasoning_effort',
          lift: 'codex-bare-string'
        }
      ],
      '-c'
    )
  }
}

export const OPENCRAB_SESSION_OPTION_CATALOG: AgentSessionOptionCatalog = {
  supportsWorkerLaunchPreferences: true,
  hostListingNamesConfiguredModel: true,
  models: [
    { id: 'gpt-6-astra', label: 'GPT-6-Astra', options: [opencrabEffort('medium')] },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', options: [opencrabEffort('low')] },
    { id: 'gpt-6-sol', label: 'GPT-6-Sol', options: [opencrabEffort('medium')] },
    {
      id: 'gpt-6-luna',
      label: 'GPT-6-Luna',
      options: [opencrabEffort('medium', ['low', 'medium', 'high', 'xhigh', 'max'])]
    },
    { id: 'gpt-6', label: 'GPT-6', options: [opencrabEffort('medium')] },
    { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', options: [opencrabEffort('low')] },
    { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra', options: [opencrabEffort('medium')] },
    {
      id: 'gpt-5.6-luna',
      label: 'GPT-5.6-Luna',
      options: [opencrabEffort('medium', ['low', 'medium', 'high', 'xhigh', 'max'])]
    },
    {
      id: 'gpt-5.5',
      label: 'GPT-5.5',
      options: [opencrabEffort('medium', ['low', 'medium', 'high', 'xhigh'])]
    },
    { id: 'glm-5.2', label: 'GLM-5.2', options: [opencrabEffort('high', ['high', 'max'])] },
    { id: 'glm-5.3', label: 'GLM-5.3', options: [opencrabEffort('high', ['low', 'high', 'max'])] },
    {
      id: 'glm-5.3-flash',
      label: 'GLM-5.3 Flash',
      options: [opencrabEffort('high', ['low', 'high', 'max'])]
    },
    {
      id: 'deepseek-v4-flash',
      label: 'DeepSeek V4.1 Flash (Friday)',
      options: [opencrabEffort('xhigh', ['none', 'high', 'xhigh'])]
    },
    {
      id: 'deepseek-v4-pro',
      label: 'DeepSeek V4 Pro (Friday)',
      options: [opencrabEffort('xhigh', ['none', 'high', 'xhigh'])]
    }
  ],
  modelApply: {
    ...agentChoiceCliApply(
      'opencrab',
      [
        {
          kind: 'value',
          names: ['-m', '--model'],
          lift: 'separate-and-long-equals'
        },
        { kind: 'config', names: ['-c', '--config'], key: 'model', lift: 'codex-bare-string' }
      ],
      '-m'
    ),
    midSession: { kind: 'agent-picker', command: '/model', delivery: 'type' }
  },
  unknownModelOptions: [opencrabEffort('ultra')]
}
