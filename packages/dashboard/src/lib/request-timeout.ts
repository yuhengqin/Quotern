/** Older WebViews lack AbortSignal.any, and a Desktop IPC read cannot itself be cancelled. */
export async function withRequestTimeout<T>(
  owner: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 30_000,
): Promise<T> {
  if (owner.aborted) throw owner.reason;
  const controller = new AbortController();
  const cancel = () => controller.abort(owner.reason);
  owner.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);
  try {
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([stopped, read(controller.signal)]);
  } finally {
    clearTimeout(timer);
    owner.removeEventListener('abort', cancel);
  }
}
