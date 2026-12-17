// Daemon entrypoint. Binds localhost only — `tailscale serve` is the sole
// ingress (PLAN §5 / security #1 / ADR 0005). Never bind 0.0.0.0.

import { openDb } from "./db.js";
import { buildApp } from "./app.js";
import { realTmux } from "./tmux.js";
import { startIdleReaper, type ClaudeRegistry } from "./claude.js";
import { startSystemMonitor } from "./system.js";
import { startUsageNudger } from "./usage.js";
import { startHookSocket } from "./hook.js";
import { startDiscordSocket, startTicketAutoClose } from "./discord-socket.js";
import { startScheduler } from "./schedule.js";
import { startContinuer } from "./limit.js";
import { purgeInternalTranscriptRows } from "./discover.js";
import { recoverMergeQueue } from "./merge-queue.js";
import { sweepRuns } from "./runs.js";
import { stopDaemon } from "./shutdown.js";
import { governor, reapOneIdle } from "./governor.js";
import { startMaintenance } from "./maintenance.js";
import { sweepOrphans } from "./worker-db.js";
import { startInboxMaintenance, resolveStaleOnStartup } from "./inbox.js";
import { startTaskMergeWatch } from "./task-merge-watch.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8787);

// One bad handler must not take down the daemon and every SDK subprocess with it:
// log and keep serving (proposal 69 R1).
process.on("uncaughtException", (err) => console.error("[vibe-daemon] uncaughtException", err));
process.on("unhandledRejection", (err) => console.error("[vibe-daemon] unhandledRejection", err));

const db = openDb();
const tmux = realTmux();
await tmux.ensureGlobals(); // tmux -L vibe globals before any session create
await tmux.sweepStale(db); // mark sessions whose tmux died (e.g. reboot) as stale
resolveStaleOnStartup(db); // permission/question rows whose gate died with the last process
purgeInternalTranscriptRows(db); // hide titler/Improve-prompt transcripts listed as sessions

const registry: ClaudeRegistry = new Map();
const app = await buildApp(db, tmux, registry, undefined, undefined, { logger: true });
await app.listen({ host: HOST, port: PORT });
await recoverMergeQueue({ db, registry }); // abort/clean items a restart left mid-rebase or mid-test, requeue them (ADR 0032 §3)
sweepRuns(db, (id) => registry.has(id)); // runs a restart interrupted are marked failed (proposal 78 O2)
startIdleReaper(registry, db); // evict detached, idle claude SDK subprocesses
governor.start(db, () => reapOneIdle(registry, db)); // admission control + budgets; gates schedules, continuer, dispatch, test runs (proposal 78 O1)
void sweepOrphans(db).catch((e) => console.error("[worker-db] sweep failed", e?.message ?? e)); // drop clones whose session is gone (only ones recorded in worker_dbs; proposal 78 O1b)
startSystemMonitor(db); // low memory/disk → phone push (ADR 0019)
startUsageNudger(db); // plan window resetting with capacity unused → phone push (ADR 0020)
startScheduler(db, registry); // scheduled prompts (proposal 44)
startContinuer(db, registry); // continue sessions after the usage limit resets (proposal 67)
startHookSocket(db, registry); // CLI-session pushes via a Claude Code hook (ADR 0014)
const discord = startDiscordSocket(db); // vibe-discord bot: allowlisted ticket ops, mode 600 (ADR 0034)
const ticketAutoClose = startTicketAutoClose(db); // unconfirmed ready_for_review → done after 3 days (74 Q4)
startInboxMaintenance(db); // wake snoozed inbox rows, purge old done ones (ADR 0033)
startTaskMergeWatch(db); // review/ready tasks whose branch landed on origin outside the queue → done
startMaintenance(db); // nightly event prune, vacuum, backup to VIBE_BACKUP_DIR (proposal 69 R7)
console.log(`[vibe-daemon] listening http://${HOST}:${PORT} (localhost only)`);

// systemd stop / Ctrl-C: close sockets 1012 and the DB cleanly; force out after 10 s.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    console.log(`[vibe-daemon] ${sig}: stopping`);
    setTimeout(() => process.exit(1), 10_000).unref();
    ticketAutoClose.stop();
    governor.stop(); // logs any queued starts the restart drops
    void discord.close();
    stopDaemon(app, db).then(
      () => process.exit(0),
      (err) => {
        console.error("[vibe-daemon] stop failed", err);
        process.exit(1);
      },
    );
  });
}
