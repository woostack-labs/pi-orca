import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
export function transact<T>(dir: string, run: (db: DatabaseSync) => T) {
  let db: DatabaseSync | undefined;
  try {
    db = open(dir);
    if (!db) return;
    db.exec("BEGIN IMMEDIATE");
    const result = run(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // A competing transaction may be claiming the probe. Don't admit a second one.
    if ((error as { errcode?: number }).errcode === 5) return "unavailable" as const;
    // Invalid databases and unavailable local storage must not break ordinary routing.
    return undefined;
  } finally {
    db?.close();
  }
}

export const fence = () => randomBytes(16).toString("hex");
