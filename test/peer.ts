// A fresh offline SDK process. The parent sees only physical dispatch IDs and lifecycle markers.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { anthropic } from "./anthropic.ts";
import { join } from "node:path";
import { mock } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const [route, scenario, epoch, provider, resume] = process.argv.slice(2);
const claude = provider === "anthropic";
const racing = scenario === "race" || scenario === "corroborate";
const cwd = process.cwd();
const agentDir = getAgentDir();
const settingsManager = SettingsManager.inMemory({
  packages: SettingsManager.create(cwd, agentDir).getPackages(),
  retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, provider: { maxRetries: 0 } },
  compaction: { enabled: false },
});
let attempts = 0;
async function dispatch(model: string) {
  const hold = ++attempts === 1 && racing ? once(process, "message") : undefined;
  if (scenario === "crash" && model === "a") {
    process.send!({ model }, () => process.exit(42));
    return new Promise<never>(() => {});
  }
  process.send!({ model });
  if (hold) await hold;
}
const modelRuntime = await ModelRuntime.create({
  credentials: claude ? await anthropic(scenario, () => dispatch("a")) : undefined,
  authPath: join(agentDir, "auth.json"),
  modelsPath: null,
  refreshOnCreate: claude,
  allowModelNetwork: false,
});

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
modelRuntime.registerProvider(claude ? "fixture" : provider, {
  api: scenario === "other-api" ? "openai-completions" : "openai-codex-responses",
  apiKey: "fixture",
  baseUrl: "https://fixture.invalid",
  models: ["a", "b"].map((id) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1024,
    cost,
  })),
  streamSimple(model, _context, options) {
    const first = attempts === 0;
    const sent = dispatch(model.id);
    const stream = createAssistantMessageEventStream();
    const failures: Record<string, string> = {
      confirmed: "usage_limit_reached",
      unverified: "usage_limit_reached",
      rate: "429",
      outage: "503",
      billing: "billing",
    };
    const error = first && model.id === "a" ? failures[scenario] : undefined;
    const message: AssistantMessage = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now() + attempts,
      content: [{ type: "text", text: "fixture" }],
      stopReason: error ? "error" : "stop",
      ...(error ? { errorMessage: error } : {}),
      usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
    };
    void (async () => {
      await sent;
      if (error) {
        await options?.onProviderStreamEvent?.(
          {
            type: "error",
            error: {
              code: error,
              ...(scenario === "unverified" ? {} : { resets_at: Date.now() / 1000 + 60 }),
            },
          },
          model,
        );
      }
      stream.push({ type: "start", partial: message });
      if (error) stream.push({ type: "error", reason: "error", error: message });
      else stream.push({ type: "done", reason: "stop", message });
      stream.end();
    })();
    return stream;
  },
});

const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noSkills: true,
  noThemes: true,
  noPromptTemplates: true,
  noContextFiles: true,
});
await loader.reload();
assert.equal(loader.getExtensions().errors.length, 0);
assert.equal(loader.getExtensions().extensions.length, 2);
function manager() {
  if (!resume) return SessionManager.inMemory(cwd);
  const dir = join(tmpdir(), "resume");
  mkdirSync(dir, { recursive: true });
  const [file] = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  const manager = file
    ? SessionManager.open(join(dir, file), dir)
    : SessionManager.create(cwd, dir, { id: "fixture" });
  assert.equal(manager.getSessionId(), "fixture");
  assert.equal(Boolean(file), resume === "open");
  return manager;
}
const primary = modelRuntime.getModel(provider, claude ? "claude-haiku-4-5" : "a")!;
const { session } = await createAgentSession({
  cwd,
  agentDir,
  resourceLoader: loader,
  modelRuntime,
  settingsManager,
  model: primary,
  thinkingLevel: "off",
  sessionManager: manager(),
  tools: [],
});
let errors = 0;
try {
  await session.bindExtensions({
    mode: "print",
    onError() {
      errors++;
    },
  });
  if (route === "named")
    await session.setModel(modelRuntime.getModel("chain", claude ? "claude" : "pair")!);
  else if (resume) await session.setModel(primary);
  mock.timers.enable({ apis: ["Date"], now: Number(epoch) });
  if (racing) {
    const start = once(process, "message");
    process.send!("ready");
    await start;
  }
  await session.prompt("fixture");
  assert.equal(errors, 0);
  const last = session.messages.at(-1);
  assert(last?.role === "assistant" && last.stopReason === "stop");
  process.send!("settled");
} finally {
  await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
  process.disconnect!();
}
