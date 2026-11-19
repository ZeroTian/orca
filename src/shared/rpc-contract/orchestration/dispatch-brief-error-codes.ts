export const DISPATCH_BRIEF_ERROR_CODES = {
  persistFailed: 'dispatch_brief_persist_failed',
  envelopeTooLarge: 'dispatch_brief_envelope_too_large',
  snapshotUnavailable: 'snapshot_unavailable',
  ambiguousOwner: 'ambiguous_dispatch_owner',
  storedOnExecutionHost: 'brief_stored_on_execution_host'
} as const
