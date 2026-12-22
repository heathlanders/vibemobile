// Shared tool-permission gate (security.md #5, ADR 0008). Lifted verbatim from
// ClaudeSession so BOTH engines — the Agent SDK (claude.ts) and the native Vercel
// AI SDK engine (native.ts) — approve tool calls through the SAME code path. A
// native tool that skips this gate is a shell-over-network hole; keeping one
// implementation (guarded by the existing claude.test.ts gate tests) is how we
// keep it correct.
//
// Behavior (unchanged from claude.ts): auto-allow is ON by default (every call
// approved immediately + audited); with it off, each call emits a
// `permission_request` frame and blocks until the phone answers, denies on
// timeout, and replays a pending request on reattach. Every decision
// (auto_allow / allow / deny / timeout) is written to the `events` audit log.
//
// AskUserQuestion and other `user_dialog` round-trips stay in claude.ts — they are
// Claude-specific and not a tool-permission decision.

import { randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { previewForTool } from "./diff-preview.js";
import { daemonPort, touchesPairing } from "./pairing-guard.js";

export type PermissionDecision =
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string };

type Pending = { resolve: (r: PermissionDecision) => void; req: Record<string, unknown>; guarded: boolean };

// What the call does, for the audit log (proposal 69 R6; security.md #5): the Bash
// command, or the path / URL / pattern a tool acts on. One line, 200 chars max —
// enough to tell what ran; the full input lives in the transcript.
const AUDIT_FIELDS = ["command", "file_path", "notebook_path", "path", "url", "pattern", "query"];
export function auditDetail(sessionId: string, toolName: string, input: Record<string, unknown>): string {
  const field = AUDIT_FIELDS.find((k) => typeof input[k] === "string" && (input[k] as string).trim());
  if (!field) return `${sessionId}:${toolName}`;
  const summary = (input[field] as string).replace(/\s+/g, " ").trim().slice(0, 200);
  return `${sessionId}:${toolName}:${summary}`;
}

export class PermissionGate {
  private pending = new Map<string, Pending>();
  private autoAllow = true; // default ON (claude-ws.md)

  constructor(
    private readonly db: DB,
    private readonly sessionId: string,
    private readonly send: (frame: Record<string, unknown>) => void,
    private readonly timeoutMs: number,
    // Session cwd, used only to render a project-relative path in the diff
    // preview. Absent ⇒ the absolute path is shown.
    private readonly cwd: string | null = null,
    // Called after a request is raised — the engine pushes to the phone from
    // here when no client is attached (push.ts, ADR 0013).
    private readonly onRequest: () => void = () => {},
    // Auto-allow applies only when this says the call is in scope (file-scope.ts);
    // out of scope → ask the phone even in Auto mode. Absent ⇒ everything in scope.
    private readonly inScope: (toolName: string, input: Record<string, unknown>) => boolean = () => true,
    // Called when the last waiting request is gone (answered, timed out, flushed or
    // denied at session end) so the engine can mark its inbox row done (ADR 0033).
    private readonly onSettled: () => void = () => {},
    // "Approve everything" (settings `permissions.approve_all`, ADR 0035): read per call
    // only when a call is out of scope, so flipping it needs no restart. Absent ⇒ off.
    private readonly approveAll: () => boolean = () => false,
  ) {}

  // A failed settings read asks (and is audited as out_of_scope), never approves.
  private approveAllOn(): boolean {
    try {
      return this.approveAll() === true;
    } catch {
      return false;
    }
  }

  get autoAllowOn(): boolean {
    return this.autoAllow;
  }

  // Approve a tool call. With auto-allow on, approve + audit immediately. Else ask
  // the phone and deny on timeout (or if no client is attached — the frame just
  // isn't delivered and the timeout fires). Resolved by onPermission().
  request(
    toolName: string,
    input: Record<string, unknown>,
    opts?: { toolUseID?: string; title?: string; displayName?: string; description?: string },
  ): Promise<PermissionDecision> {
    // A call that could pair a device always asks (pairing-guard.ts): no auto-allow, no approve_all.
    const guarded = touchesPairing(toolName, input, daemonPort());
    if (guarded) logEvent(this.db, "permission.guarded", null, auditDetail(this.sessionId, toolName, input));
    if (this.autoAllow && !guarded) {
      if (this.inScope(toolName, input)) {
        logEvent(this.db, "permission.auto_allow", null, auditDetail(this.sessionId, toolName, input));
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }
      // Auto mode only (this branch): the owner turned the scope tripwires off, so allow,
      // audited as an auto_allow that says why it would otherwise have asked.
      if (this.approveAllOn()) {
        logEvent(this.db, "permission.auto_allow", null, `${auditDetail(this.sessionId, toolName, input)} [approve_all: out of scope or ask-list]`);
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }
      logEvent(this.db, "permission.out_of_scope", null, auditDetail(this.sessionId, toolName, input));
    }
    const toolUseID = opts?.toolUseID ?? randomUUID();
    const req = {
      t: "permission_request",
      toolUseID,
      toolName,
      title: opts?.title,
      displayName: opts?.displayName,
      description: opts?.description,
      input,
      // Proposal 02: for file-writing tools, a diff of what will change. Built
      // from `input` — the very object resolved as `updatedInput` below — so
      // what the card renders is what the tool executes. Absent for every other
      // tool, and old clients simply ignore it.
      diffPreview: previewForTool(toolName, input, this.cwd) ?? undefined,
    };
    return new Promise((resolve) => {
      this.pending.set(toolUseID, { resolve, req, guarded });
      this.send(req);
      this.onRequest();
      setTimeout(() => {
        if (this.pending.delete(toolUseID)) {
          logEvent(this.db, "permission.timeout", null, auditDetail(this.sessionId, toolName, input));
          this.send({ t: "permission_closed", toolUseID }); // other devices drop the card
          resolve({ behavior: "deny", message: "Approval timed out" });
          this.settled();
        }
      }, this.timeoutMs);
    });
  }

  // `deviceId` is the paired device that answered — without it the audit log
  // records that a shell command was approved but not by whom (security.md #5).
  // Null only where there is genuinely no human actor (auto-allow, timeout).
  // False when nothing was waiting (already answered, timed out) — the REST
  // answer route turns that into a 410.
  onPermission(toolUseID: string, allow: boolean, deviceId: string | null = null): boolean {
    const p = this.pending.get(toolUseID);
    if (!p) return false;
    this.pending.delete(toolUseID);
    this.send({ t: "permission_closed", toolUseID }); // first answer wins; other devices drop the card
    logEvent(
      this.db,
      allow ? "permission.allow" : "permission.deny",
      deviceId,
      auditDetail(this.sessionId, p.req.toolName as string, p.req.input as Record<string, unknown>),
    );
    p.resolve(
      allow
        ? { behavior: "allow", updatedInput: p.req.input as Record<string, unknown> }
        : { behavior: "deny", message: "User denied" },
    );
    this.settled();
    return true;
  }

  // Toggle auto-approval. Turning it ON flushes any request already waiting on the
  // phone (a mid-approval toggle unblocks the turn), except a guarded one.
  setAutoAllow(on: boolean): void {
    this.autoAllow = on;
    if (!on) return;
    for (const [toolUseID, p] of this.pending) {
      if (p.guarded) continue;
      this.pending.delete(toolUseID);
      logEvent(this.db, "permission.auto_allow", null, auditDetail(this.sessionId, p.req.toolName as string, p.req.input as Record<string, unknown>));
      this.send({ t: "permission_closed", toolUseID });
      p.resolve({ behavior: "allow", updatedInput: p.req.input as Record<string, unknown> });
    }
    this.settled();
  }

  private settled(): void {
    if (!this.pending.size) this.onSettled();
  }

  // The waiting permission_request frames, for GET /sessions/:id/pending.
  pendingRequests(): Record<string, unknown>[] {
    return [...this.pending.values()].map((p) => p.req);
  }

  // Re-send pending requests to a freshly-attached client (roam mid-approval recovers).
  replay(send: (frame: Record<string, unknown>) => void): void {
    for (const { req } of this.pending.values()) send(req);
  }

  // Session ending, or a switch to Plan: resolve everything as deny so no turn hangs.
  resolveAllDenied(message = "session ended"): void {
    for (const [toolUseID, p] of this.pending) {
      this.send({ t: "permission_closed", toolUseID });
      logEvent(this.db, "permission.deny", null, auditDetail(this.sessionId, p.req.toolName as string, p.req.input as Record<string, unknown>));
      p.resolve({ behavior: "deny", message });
    }
    this.pending.clear();
    this.settled();
  }
}
