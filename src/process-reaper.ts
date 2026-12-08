/**
 * Deterministic child-process reaper: sends SIGTERM, waits a short grace period,
 * and escalates to SIGKILL if the process is still alive.
 */
export async function reapPid(
  pid: number | null,
  graceMs = 2000,
): Promise<void> {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (!isProcessAlive(pid)) {
    return;
  }

  sendSignalSafe(pid, "SIGTERM");

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return;
    }
    await delay(50);
  }

  if (isProcessAlive(pid)) {
    sendSignalSafe(pid, "SIGKILL");
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sendSignalSafe(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited between alive check and signal delivery
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
