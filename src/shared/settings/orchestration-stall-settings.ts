export type OrchestrationWorkerStallHookSettings = {
  enabled: boolean
  quotaSilenceMs: number
  idleSilenceMs: number
  notifyCooldownMs: number
  quotaErrorPatterns: string[]
}

export type OrchestrationDispatchExternalizationSettings = {
  enabled: boolean
  maxInlineBytes: number
  maxInlineLines: number
}

export type OrchestrationStallSettings = {
  orchestrationWorkerStallHooks?: Partial<OrchestrationWorkerStallHookSettings>
  orchestrationDispatchExternalization?: Partial<OrchestrationDispatchExternalizationSettings>
}

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.trunc(value)))
    : fallback
}

export function orchestrationStallSettings(
  settings?: OrchestrationStallSettings
): OrchestrationWorkerStallHookSettings {
  const stall = settings?.orchestrationWorkerStallHooks
  return {
    enabled: stall?.enabled !== false,
    quotaSilenceMs: bounded(stall?.quotaSilenceMs, 15_000, 5_000, 120_000),
    idleSilenceMs: bounded(stall?.idleSilenceMs, 180_000, 30_000, 1_800_000),
    notifyCooldownMs: bounded(stall?.notifyCooldownMs, 30_000, 5_000, 300_000),
    quotaErrorPatterns: Array.isArray(stall?.quotaErrorPatterns)
      ? stall.quotaErrorPatterns
          .filter((phrase) => typeof phrase === 'string')
          .map((phrase) => phrase.trim().replace(/\s+/g, ' ').toLowerCase())
          .filter((phrase) => phrase.length >= 4 && phrase.length <= 160)
          .slice(0, 32)
      : []
  }
}

export function dispatchExternalizationSettings(
  settings?: OrchestrationStallSettings
): OrchestrationDispatchExternalizationSettings {
  const brief = settings?.orchestrationDispatchExternalization
  return {
    enabled: brief?.enabled !== false,
    maxInlineBytes: bounded(brief?.maxInlineBytes, 4_096, 1_500, 16_384),
    maxInlineLines: bounded(brief?.maxInlineLines, 70, 25, 300)
  }
}
