// The desktop installs its PTY bridge lookup; the managed server needs no override.
let unavailable: ((ptyId: string) => boolean) | undefined

export function installTerminalDispatchCliAvailability(
  isUnavailable: ((ptyId: string) => boolean) | undefined
): void {
  unavailable = isUnavailable
}

export function terminalDispatchBriefCliUnavailable(ptyId: string | undefined): boolean {
  return ptyId !== undefined && unavailable?.(ptyId) === true
}
