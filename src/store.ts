import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AttemptOutcome } from "@howarewoo/pi-model-chain";

const MAX_RESET = 31 * 86_400_000;
const LEASE = 120_000;

function open(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = lstatSync(dir);
  const uid = process.getuid?.();
  if (!parent.isDirectory() || parent.uid !== uid || parent.mode & 0o077) return;
  const path = join(dir, "quota.sqlite");
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== uid || file.nlink !== 1 || file.mode & 0o077) return;
  return new DatabaseSync(path, { timeout: 500 });
}

// Never hold a database lock across a model request. A crash rolls back an open transaction.
function transact<T>(dir: string, run: (db: DatabaseSync) => T) {
  const db = open(dir);
  if (!db) return;
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = run(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

type State = { generation: string; resetAt: number; leaseUntil: number };

const fence = () => randomBytes(16).toString("hex");

function valid({ generation, resetAt, leaseUntil }: State, now: number) {
  if (typeof generation !== "string" || !/^[a-f0-9]{32}$/.test(generation)) return false;
  if (!Number.isSafeInteger(resetAt) || !Number.isSafeInteger(leaseUntil)) return false;
  if (!resetAt) return leaseUntil === 0;
  if (Math.abs(resetAt - now) > MAX_RESET) return false;
  return leaseUntil === 0 || (resetAt <= now && leaseUntil > resetAt && leaseUntil <= now + LEASE);
}

export function begin(dir: string, scope: string, clock = Date.now) {
  try {
    return transact(dir, (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS quota (
        scope TEXT PRIMARY KEY, generation TEXT NOT NULL,
        resetAt INTEGER NOT NULL, leaseUntil INTEGER NOT NULL
      ) STRICT`);
      const now = clock();
      const row = db.prepare("SELECT * FROM quota WHERE scope = ?").get(scope) as State | undefined;
      let generation: string;
      let leaseUntil = 0;
      if (!row || !valid(row, now)) {
        generation = fence();
        db.prepare("INSERT OR REPLACE INTO quota VALUES (?, ?, 0, 0)").run(scope, generation);
      } else if (row.resetAt > now || row.leaseUntil > now) {
        return "unavailable" as const;
      } else if (row.resetAt) {
        // The first real attempt after reset owns the only probe until completion or expiry.
        generation = fence();
        leaseUntil = now + LEASE;
        db.prepare("UPDATE quota SET generation = ?, leaseUntil = ? WHERE scope = ?").run(
          generation,
          leaseUntil,
          scope,
        );
      } else {
        generation = row.generation;
      }

      return {
        finish(outcome: AttemptOutcome) {
          if (!leaseUntil && outcome.kind !== "subscription-exhausted") return;
          transact(dir, (db) => {
            const now = clock();
            if (leaseUntil && leaseUntil <= now) return;
            const reset =
              outcome.kind === "subscription-exhausted" &&
              Number.isSafeInteger(outcome.resetAt) &&
              outcome.resetAt > now &&
              outcome.resetAt <= now + MAX_RESET
                ? outcome.resetAt
                : null;
            // Only successful probes clear the cooldown. An inconclusive probe releases
            // its lease but leaves the next real demand subject to the same gate.
            if (!leaseUntil && reset === null) return;
            const next = outcome.kind === "success" ? 0 : reset;
            // Retain a new fence even after recovery: a late pre-reset failure must not
            // re-create the cooldown, nor may an old probe clear a newer lease.
            db.prepare(`UPDATE quota SET generation = ?, resetAt = coalesce(?, resetAt), leaseUntil = 0
              WHERE scope = ? AND generation = ?`).run(fence(), next, scope, generation);
          });
        },
      };
    });
  } catch (error) {
    // A competing transaction may be claiming the probe. Don't admit a second one.
    if ((error as { errcode?: number }).errcode === 5) return "unavailable" as const;
    // Invalid databases and unavailable local storage must not break ordinary routing.
    return undefined;
  }
}
