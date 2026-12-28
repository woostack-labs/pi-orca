import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { bindings } from "../src/bindings.ts";
import { begin } from "../src/store.ts";

const binding = { provider: "fixture", model: "a", account: "a".repeat(32), bucket: "shared" };
const scope = [...bindings(JSON.stringify([binding])).values()][0];

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "quota-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state");
  const file = join(dir, "quota.sqlite");
  let now = 2_000_000_000_000;
  const request = () => begin(dir, scope, () => now);
  function admit() {
    const attempt = request();
    assert(attempt && attempt !== "unavailable");
    return attempt;
  }
  function exhaust() {
    admit().finish({ kind: "subscription-exhausted", resetAt: now + 1000 });
    assert.equal(request(), "unavailable");
  }
  return {
    root,
    dir,
    file,
    request,
    admit,
    exhaust,
    now,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("only exact, unambiguous bindings share a provider, account and bucket", () => {
  const other = { ...binding, model: "b" };
  const entries = bindings(JSON.stringify([binding, other]));
  assert.equal(entries.size, 2);
  assert.deepEqual([...entries.values()], [scope, scope]);
  for (const field of [
    { provider: "different" },
    { account: "b".repeat(32) },
    { bucket: "different" },
  ]) {
    const [key] = bindings(JSON.stringify([{ ...binding, ...field }])).values();
    assert(key && key !== scope);
  }
  for (const raw of [
    undefined,
    "{",
    "null",
    "{}",
    "[null]",
    JSON.stringify([binding, binding]),
    JSON.stringify([{ ...binding, account: "unknown" }]),
    JSON.stringify([binding, { ...other, account: "b".repeat(32) }]),
  ]) {
    assert.equal(bindings(raw).size, 0);
  }
});

test("only a confirmed, valid future reset can close a healthy scope", (t) => {
  const s = setup(t);
  for (const kind of ["other", "success", "aborted"] as const) s.admit().finish({ kind });
  for (const resetAt of [NaN, s.now, s.now + 0.5, s.now + 32 * 86_400_000]) {
    s.admit().finish({ kind: "subscription-exhausted", resetAt });
  }
  s.exhaust();
  assert.equal(lstatSync(s.dir).mode & 0o777, 0o700);
  assert.equal(lstatSync(s.file).mode & 0o777, 0o600);
  const bytes = readFileSync(s.file);
  for (const label of [binding.provider, binding.account, binding.bucket])
    assert(!bytes.includes(label));
});

test("only the current probe can renew or clear a reset, even after a holder disappears", (t) => {
  const s = setup(t);
  const late = s.admit();
  s.exhaust();
  s.advance(1000);
  const old = s.admit();
  s.advance(119_999);
  assert.equal(s.request(), "unavailable");
  s.advance(1);
  const current = s.admit();
  old.finish({ kind: "success" });
  assert.equal(s.request(), "unavailable");
  current.finish({ kind: "subscription-exhausted", resetAt: s.now + 122_000 });
  s.advance(999);
  assert.equal(s.request(), "unavailable");
  s.advance(1);
  for (const kind of ["aborted", "other"] as const) {
    const probe = s.admit();
    assert.equal(s.request(), "unavailable");
    probe.finish({ kind });
  }
  s.admit().finish({ kind: "success" });
  late.finish({ kind: "subscription-exhausted", resetAt: s.now + 200_000 });
  s.admit();
  s.admit();
});

test("discard impossible or stale records; bypass a corrupt database without replacing it", (t) => {
  const s = setup(t);
  s.exhaust();
  const db = new DatabaseSync(s.file);
  try {
    db.exec("UPDATE quota SET leaseUntil = -1");
  } finally {
    db.close();
  }
  s.exhaust();
  s.advance(32 * 86_400_000);
  s.admit();
  s.admit();
  writeFileSync(s.file, "not a database");
  assert.equal(s.request(), undefined);
  assert.equal(readFileSync(s.file, "utf8"), "not a database");
});

test("never use a symlink or a group-readable directory or file", (t) => {
  const s = setup(t);
  s.exhaust();
  chmodSync(s.dir, 0o750);
  assert.equal(s.request(), undefined);
  chmodSync(s.dir, 0o700);
  chmodSync(s.file, 0o640);
  assert.equal(s.request(), undefined);
  rmSync(s.file);
  const target = join(s.root, "target");
  writeFileSync(target, "", { mode: 0o600 });
  symlinkSync(target, s.file);
  assert.equal(s.request(), undefined);
  assert.equal(lstatSync(target).size, 0);
});
