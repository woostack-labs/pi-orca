import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AttemptService, OfferAttemptService } from "@howarewoo/pi-model-chain";
import { bindings } from "./src/bindings.ts";
import { begin } from "./src/store.ts";
import { beginClaude } from "./src/claude.ts";

export default function orca(pi: ExtensionAPI) {
  const scopes = bindings(process.env.PI_ORCA_SCOPES);
  if (!scopes.size) return;

  const root = process.env.XDG_STATE_HOME;
  const dir = join(root && isAbsolute(root) ? root : join(homedir(), ".local/state"), "pi-orca");
  let session: ExtensionContext | undefined;
  pi.on("session_start", (_event, ctx) => {
    session = ctx;
  });
  pi.on("session_shutdown", () => {
    session = undefined;
  });

  const service: AttemptService = {
    async begin({ provider, model, api }) {
      const scope = scopes.get(JSON.stringify([provider, model]));
      if (!scope) return;
      if (api === "openai-codex-responses") return begin(dir, scope);
      if (api !== "anthropic-messages" || provider !== "anthropic" || !session) return;
      const { sessionManager, modelRegistry } = session;
      const target = modelRegistry.find(provider, model);
      if (!target || target.api !== api || !modelRegistry.isUsingOAuth(target)) return;
      const id = sessionManager.getSessionId();
      if (
        !id ||
        !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id) ||
        id !== sessionManager.getHeader()?.id
      )
        return;
      return beginClaude(dir, scope, id);
    },
  };
  // Pi's event bus is local and does not await subscribers.
  pi.events.on("model-chain.attempt.v1", (offer) => {
    if (typeof offer === "function") (offer as OfferAttemptService)(service);
  });
}
