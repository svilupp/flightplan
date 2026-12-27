const SNAPSHOT_RETRY_MS = 3000;

/** Browser Pilot reports a stale read by name without exporting its error class. */
export function isSnapshotConflict(error: unknown): boolean {
  return error instanceof Error && error.name === "SnapshotRefConflict";
}

/** An in-flight read can settle, but no further read starts after the retry or run deadline. */
export async function retrySnapshotConflict<T>(
  read: () => Promise<T>,
  timeoutMs = SNAPSHOT_RETRY_MS,
  scope?: { deadline?: number; signal: AbortSignal },
): Promise<T> {
  const deadline = Math.min(
    Date.now() + Math.min(timeoutMs, SNAPSHOT_RETRY_MS),
    scope?.deadline ?? Infinity,
  );
  let pause = 20;
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (!isSnapshotConflict(error) || scope?.signal.aborted || Date.now() + pause >= deadline)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, pause));
      if (scope?.signal.aborted || Date.now() >= deadline) throw error;
      pause = Math.min(pause * 2, 100);
    }
  }
}
