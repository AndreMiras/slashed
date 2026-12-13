/** Link actual transports without retaining listeners after their scope exits. */
export const linkAbortSignals = (
  signals: readonly (AbortSignal | undefined)[],
) => {
  const controller = new AbortController();
  const parents = signals.filter((s): s is AbortSignal => s !== undefined);
  const abort = () => controller.abort();
  parents.forEach((s) => s.addEventListener("abort", abort, { once: true }));
  if (parents.some((s) => s.aborted)) abort();
  return {
    signal: controller.signal,
    dispose: () => {
      parents.forEach((s) => s.removeEventListener("abort", abort));
      controller.abort();
    },
  };
};
