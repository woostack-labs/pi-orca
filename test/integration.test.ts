import assert from "node:assert/strict";
import { fork, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const binding = { provider: "fixture", model: "a", account: "a".repeat(32), bucket: "shared" };
const start = 2_000_000_000_000;
const reset = start + 60_000;

test("packed extension and pinned model-chain in independent Pi processes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-orca-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    HOME: root,
    TMPDIR: root,
    PATH: process.env.PATH,
    PI_OFFLINE: "1",
    XDG_STATE_HOME: join(root, "state"),
    npm_config_offline: "true",
  };
  const tarball = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--silent", "--pack-destination", root],
    { env, encoding: "utf8" },
  ).trim();
  execFileSync("tar", ["-xzf", tarball], { env, cwd: root });
  const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
  const companion = resolve("node_modules/@howarewoo/pi-model-chain");
  const homes = { named: join(root, "named"), mapped: join(root, "mapped") };
  for (const home of Object.values(homes)) {
    mkdirSync(home);
    for (const pkg of [companion, join(root, "package")]) {
      execFileSync(process.execPath, [cli, "install", pkg], {
        cwd: home,
        env: { ...env, HOME: home },
      });
    }
    writeFileSync(
      join(home, ".pi/agent/model-chain.json"),
      JSON.stringify({
        version: 1,
        chains: {
          pair: ["a", "b"].map((model) => ({ provider: "fixture", model, effort: "off" })),
        },
        fallbacks: { "fixture/a:off": "fixture/b:off", "other/a:off": "other/b:off" },
      }),
    );
  }

  // Barrier 1 releases both prompts. Barrier 2 keeps the winning response in
  // flight until the other process has committed to a physical model.
  const ready: ChildProcess[] = [];
  const dispatched: ChildProcess[] = [];
  function barrier(peers: ChildProcess[], child: ChildProcess) {
    peers.push(child);
    if (peers.length === 2) for (const peer of peers) peer.send("go");
  }
  function run(route: keyof typeof homes, scenario = "ok", now = start, scope = binding) {
    return new Promise<string[]>((resolve, reject) => {
      const child = fork(
        new URL("./peer.ts", import.meta.url),
        [route, scenario, String(now), scope.provider],
        {
          cwd: homes[route],
          timeout: 20_000,
          execArgv: [],
          silent: true,
          env: { ...env, HOME: homes[route], PI_ORCA_SCOPES: JSON.stringify([scope]) },
        },
      );
      const calls: string[] = [];
      let settled = false;
      child.on("error", reject);
      child.on("message", (message) => {
        if (message === "ready") barrier(ready, child);
        else if (message === "settled") settled = true;
        else {
          calls.push((message as { model: string }).model);
          if (scenario === "race" && calls.length === 1) barrier(dispatched, child);
        }
      });
      child.on("exit", (code) => {
        if (scenario === "crash" ? code === 42 : code === 0 && settled) resolve(calls);
        else reject(new Error(`${route} ${scenario}: unexpected exit ${code} after [${calls}]`));
      });
    });
  }

  await t.test(
    "outage, 429, billing and missing reset do not suppress a later attempt",
    async () => {
      for (const scenario of ["outage", "rate", "billing", "unverified"]) {
        assert.deepEqual(await run("named", scenario), ["a", "a"]);
      }
      assert.deepEqual(await run("mapped"), ["a"]);
    },
  );
  await t.test("a named chain shares confirmed exhaustion with a mapped primary", async () => {
    assert.deepEqual(await run("named", "confirmed"), ["a", "b"]);
    assert.deepEqual(await run("mapped"), ["b"]);
    assert.deepEqual(await run("named"), ["b"]);
    assert.deepEqual(await run("mapped", "other-api"), ["a"]);
    for (const other of [
      { account: "b".repeat(32) },
      { bucket: "other" },
      { provider: "other" },
      { model: "unbound" },
    ]) {
      assert.deepEqual(await run("mapped", "ok", start, { ...binding, ...other }), ["a"]);
    }
  });
  await t.test(
    "simultaneous demand at reset sends one probe; success clears the hold",
    async () => {
      const pair = await Promise.all([run("named", "race", reset), run("mapped", "race", reset)]);
      assert.deepEqual(
        pair.map((calls) => calls.length),
        [1, 1],
      );
      assert.deepEqual(pair.flat().sort(), ["a", "b"]);
      assert.deepEqual(await run("mapped", "ok", reset + 1), ["a"]);
    },
  );
  await t.test("a mapped failure holds a named target; a crashed probe expires", async () => {
    assert.deepEqual(await run("mapped", "confirmed", reset + 1000), ["a", "b"]);
    const probe = reset + 61_000;
    assert.deepEqual(await run("named", "crash", probe), ["a"]);
    assert.deepEqual(await run("mapped", "ok", probe + 119_999), ["b"]);
    assert.deepEqual(await run("named", "ok", probe + 120_000), ["a"]);
    assert.deepEqual(await run("mapped", "ok", probe + 120_001), ["a"]);
  });
});
