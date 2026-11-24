// Event-loop delay for the in-browser server's load shedding: measured with a timer.
export function monitorEventLoopDelay() {
  let worst = 0;
  let last = performance.now();
  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    enable() { timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 20); last = now; }, 20); },
    disable() { if (timer) clearInterval(timer); },
    reset() { worst = 0; },
    percentile() { return worst * 1e6; },
  };
}
export const performance = globalThis.performance;
export default { monitorEventLoopDelay, performance };
