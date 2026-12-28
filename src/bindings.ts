import { createHash } from "node:crypto";

// Bind exact physical targets at launch. Pi's provider name alone doesn't identify a login.
export function bindings(raw: string | undefined): Map<string, string> {
  const scopes = new Map<string, string>();
  if (!raw) return scopes;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return scopes;
  }
  if (!Array.isArray(list)) return scopes;
  const accounts = new Map<string, string>();
  for (const item of list) {
    const { provider, model, account, bucket } = item ?? {};
    const key = JSON.stringify([provider, model]);
    if (
      typeof provider !== "string" ||
      !/^\S+$/.test(provider) ||
      typeof model !== "string" ||
      !/^\S+$/.test(model) ||
      typeof account !== "string" ||
      !/^[a-f0-9]{32}$/.test(account) ||
      typeof bucket !== "string" ||
      !/^[a-z0-9_-]{1,64}$/.test(bucket) ||
      scopes.has(key) ||
      (accounts.has(provider) && accounts.get(provider) !== account)
    )
      return new Map();
    accounts.set(provider, account);
    // Several models may draw on one bucket. Never store any of the labels.
    const scope = createHash("sha256")
      .update(JSON.stringify([provider, account, bucket]))
      .digest("hex");
    scopes.set(key, scope);
  }
  return scopes;
}
