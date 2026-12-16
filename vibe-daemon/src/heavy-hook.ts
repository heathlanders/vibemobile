// Heavy-command slots for worker sessions (proposal 78, step O1b). A worktree session's Bash command
// that looks like a build or test run (project setting heavy_patterns, else the defaults) waits for a
// governor heavy slot inside the PreToolUse hook, before the tool runs, and gives the slot back when
// the tool ends (PostToolUse / PostToolUseFailure / PermissionDenied), or when the turn is interrupted
// or the session stops. The wait happens in the hook, not in a turn timer, so nothing in the daemon
// times the turn out; a hook that waits is cancelled by interrupt() / stop().
//
// Limits: a command that backgrounds itself (run_in_background) frees its slot when the tool call
// returns, not when the process ends; a slot is also freed after HOLD_MAX_MS whatever happens.

import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import type { Governor } from "./governor.js";
import { heavyRegexes, isHeavyCommand } from "./worker-env.js";

export const WAIT_MAX_MS = 25 * 60_000; // longer than this: run anyway, audited
export const HOLD_MAX_MS = 60 * 60_000; // a slot is never held longer than this
/** Seconds the SDK should let the hook run (matcher timeout): above WAIT_MAX_MS so the SDK never cuts a wait short. */
export const HOOK_TIMEOUT_S = Math.ceil(WAIT_MAX_MS / 1000) + 60;

type Input = { tool_name?: unknown; tool_input?: unknown; tool_use_id?: unknown };
type Held = { release: () => void; timer: ReturnType<typeof setTimeout> };

export class HeavyHolds {
  private held = new Map<string, Held>();
  private waiting = new Set<AbortController>();
  private seq = 0;

  constructor(
    private readonly db: DB,
    private readonly sessionId: string,
    private readonly projectId: string | null,
    private readonly gov: () => Governor,
  ) {}

  get holding(): number {
    return this.held.size;
  }

  /** The PreToolUse part. Delays a heavy command until it has a slot; denies it only if the wait was cancelled. */
  async pre(input: Input, toolUseId?: string, hookSignal?: AbortSignal): Promise<Record<string, unknown>> {
    if (input?.tool_name !== "Bash") return {};
    const command = (input.tool_input as { command?: unknown } | undefined)?.command;
    if (typeof command !== "string" || !isHeavyCommand(heavyRegexes(this.db, this.projectId), command)) return {};
    const key = (typeof input.tool_use_id === "string" ? input.tool_use_id : toolUseId) ?? `anon-${++this.seq}`;
    if (this.held.has(key)) return {};
    const ac = new AbortController();
    this.waiting.add(ac);
    const timedOut = AbortSignal.timeout(WAIT_MAX_MS);
    const signal = AbortSignal.any([ac.signal, timedOut, ...(hookSignal ? [hookSignal] : [])]);
    try {
      const slot = await this.gov().acquireHeavy(this.sessionId, signal);
      if (ac.signal.aborted) {
        slot.release(); // cancelled in the instant it was granted
        throw new Error("cancelled");
      }
      const timer = setTimeout(() => this.release(key), HOLD_MAX_MS);
      timer.unref?.();
      this.held.set(key, { release: slot.release, timer });
    } catch {
      if (timedOut.aborted) {
        logEvent(this.db, "governor.heavy_wait_timeout", null, `${this.sessionId}:ran without a slot after ${WAIT_MAX_MS / 60_000} min`);
        return {};
      }
      // Cancelled (interrupt, stop, the SDK dropped the hook): the command must not slip through unslotted.
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "deny" as const,
          permissionDecisionReason: "Cancelled while waiting for a build/test slot.",
        },
      };
    } finally {
      this.waiting.delete(ac);
    }
    return {};
  }

  /** The tool ended (or was denied): give its slot back. */
  release(toolUseId: string): void {
    const h = this.held.get(toolUseId);
    if (!h) return;
    clearTimeout(h.timer);
    this.held.delete(toolUseId);
    h.release();
  }

  /** Interrupt or stop: cancel every wait and free every slot this session holds. */
  cancel(): void {
    for (const ac of this.waiting) ac.abort();
    this.waiting.clear();
    for (const key of [...this.held.keys()]) this.release(key);
  }
}
