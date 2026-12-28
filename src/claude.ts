import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AttemptOutcome } from "@howarewoo/pi-model-chain";
import { fence, transact } from "./storage.ts";

const MINUTE = 60_000;

type State = {
  phase: "witness" | "cooldown" | "probe";
  tag: string;
  until: number;
};

function read(db: DatabaseSync, scope: string, now: number) {
  const row = db.prepare("SELECT * FROM claude WHERE scope = ?").get(scope) as State | undefined;
  if (!row || !Number.isSafeInteger(row.until) || row.until <= 0 || row.until > now + MINUTE)
    return;
  if (row.phase === "witness" && row.until > now && /^[a-f0-9]{64}$/.test(row.tag)) return row;
  if (row.phase === "cooldown" && row.tag === "") return row;
  if (row.phase === "probe" && /^[a-f0-9]{32}$/.test(row.tag)) return row;
}

// Unlike a confirmed subscription reset, a throttle is only a short-lived witness.
export function beginClaude(dir: string, scope: string, id: string, clock = Date.now) {
  const session = createHash("sha256").update(scope).update(id).digest("hex");
  return transact(dir, (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS claude (
      scope TEXT PRIMARY KEY, phase TEXT NOT NULL, tag TEXT NOT NULL, until INTEGER NOT NULL
    ) STRICT`);
    const started = clock();
    db.prepare("DELETE FROM claude WHERE phase = 'witness' AND until <= ?").run(started);
    const initial = read(db, scope, started);
    let probe: string | undefined;
    if (!initial) {
      // An invalid record cannot serve as corroboration or block a fresh witness.
      db.prepare("DELETE FROM claude WHERE scope = ?").run(scope);
    } else if (initial.phase !== "witness") {
      if (initial.until > started) return "unavailable" as const;
      probe = fence();
      db.prepare("UPDATE claude SET phase = 'probe', tag = ?, until = ? WHERE scope = ?").run(
        probe,
        started + MINUTE,
        scope,
      );
    }

    let finished = false;
    return {
      finish({ kind }: AttemptOutcome) {
        if (finished) return;
        finished = true;
        if (!probe && kind !== "rate-limited" && !(initial && kind === "success")) return;
        transact(dir, (db) => {
          const now = clock();
          // A pre-cooldown attempt must never survive the entire cooldown and seed the next one.
          if (now < started || now - started >= MINUTE) return;
          const current = read(db, scope, now);
          if (probe) {
            if (current?.phase !== "probe" || current.tag !== probe || current.until <= now) return;
            db.prepare("DELETE FROM claude WHERE scope = ?").run(scope);
            // Even a throttled probe needs another session to start a new cooldown.
          } else {
            if (current && current.phase !== "witness") return;
            if (initial && (current?.tag !== initial.tag || current.until !== initial.until))
              return;
            if (kind === "success") {
              db.prepare("DELETE FROM claude WHERE scope = ?").run(scope);
              return;
            }
            if (current) {
              if (current.tag !== session) {
                db.prepare(
                  "UPDATE claude SET phase = 'cooldown', tag = '', until = ? WHERE scope = ?",
                ).run(now + MINUTE, scope);
              }
              return; // A retry by the first session cannot move the witness deadline.
            }
          }
          if (kind === "rate-limited") {
            db.prepare("INSERT OR IGNORE INTO claude VALUES (?, 'witness', ?, ?)").run(
              scope,
              session,
              now + MINUTE,
            );
          }
        });
      },
    };
  });
}
