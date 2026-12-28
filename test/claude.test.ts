import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { beginClaude } from "../src/claude.ts";

const throttle = { kind: "rate-limited" } as const;
const success = { kind: "success" } as const;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "claude-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 2_000_000_000_000;
  const request = (session: string) => beginClaude(dir, "fixture", session, () => now);
  function admit(session: string) {
    const attempt = request(session);
    assert(attempt && attempt !== "unavailable");
    return attempt;
  }
  return {
    file: join(dir, "quota.sqlite"),
    advance(ms: number) {
      now += ms;
    },
    request,
    admit,
    limit(session: string) {
      admit(session).finish(throttle);
    },
  };
}

test("a witness expires after one minute, without renewal by retries or replay", (t) => {
  const s = setup(t);
  const first = s.admit("first");
  first.finish(throttle);
  s.advance(59_999);
  s.limit("first");
  const late = s.admit("second");
  s.advance(1);
  late.finish(throttle);
  s.limit("second");
  first.finish(throttle);
  s.admit("third");
  s.advance(59_999);
  s.limit("third");
  assert.equal(s.request("first"), "unavailable");
});

test("two in-flight sessions can corroborate; stale outcomes cannot move either deadline", (t) => {
  const s = setup(t);
  const a = s.admit("first"),
    b = s.admit("second"),
    stale = s.admit("third");
  a.finish(throttle);
  b.finish(throttle);
  s.advance(59_999);
  stale.finish(throttle);
  assert.equal(s.request("first"), "unavailable");
  s.advance(1);
  const old = s.admit("first");
  assert.equal(s.request("second"), "unavailable");
  s.advance(60_000);
  const current = s.admit("second");
  old.finish(success);
  assert.equal(s.request("third"), "unavailable");
  current.finish(success);
  s.admit("first");
  s.admit("second");
});

test("one throttled probe is only a new witness and success clears it", (t) => {
  const s = setup(t);
  s.limit("first");
  s.limit("second");
  s.advance(60_000);
  s.limit("first");
  s.limit("first");
  s.admit("first").finish(success);
  s.limit("second");
  s.admit("third").finish({ kind: "other" });
  s.admit("first").finish({ kind: "aborted" });
  s.admit("first").finish({ kind: "subscription-exhausted", resetAt: 2_000_000_100_000 });
  s.admit("third");
});

test("discard a stale attempt and malformed witness without persisting a session ID", (t) => {
  const s = setup(t);
  const old = s.admit("old");
  s.advance(60_000);
  old.finish(throttle);
  s.limit("synthetic-session");
  assert(!readFileSync(s.file).includes("synthetic-session"));
  const db = new DatabaseSync(s.file);
  try {
    const row = db.prepare("SELECT tag FROM claude").get();
    assert.match(String(row?.tag), /^[a-f0-9]{64}$/);
    db.exec("UPDATE claude SET tag = 'invalid'");
  } finally {
    db.close();
  }
  s.limit("second");
  s.admit("third");
});
