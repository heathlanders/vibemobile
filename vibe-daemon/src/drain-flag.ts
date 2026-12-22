// The drain switch and its refusal text (proposal 82). No imports on purpose: governor.ts, merge-queue.ts,
// task-routes.ts and runs.ts read it, and drain.ts (which imports them) sets it, without an import cycle.

export const DRAIN_REASON = "draining before a restart";
let draining = false;
export const isDraining = (): boolean => draining;
export const setDraining = (on: boolean): void => {
  draining = on;
};
