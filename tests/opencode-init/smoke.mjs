import { deepStrictEqual, rejects, throws } from "node:assert/strict";

if (!process.versions.bun || !process.env.AIGX_EXPECTED_BUN ||
    process.versions.bun !== process.env.AIGX_EXPECTED_BUN) {
  throw new Error("This runtime test needs an independently verified pinned Bun");
}

// Test oracle for the A2A d11b649 v1 export/init contract, not a host.
function servers(namespace) {
  const descriptor = namespace.default;
  if (descriptor && typeof descriptor === "object" &&
      ["server", "id", "tui"].some(key => key in descriptor)) {
    return typeof descriptor.server === "function" ? [descriptor.server] : [];
  }
  const found = new Set();
  for (const member of Object.values(namespace)) {
    const candidate = typeof member === "function" ? member : member?.server;
    if (typeof candidate === "function") found.add(candidate);
  }
  return [...found];
}

async function initialize(namespace) {
  const ids = [];
  for (const server of servers(namespace)) {
    const hooks = await server(Object.freeze({}), Object.freeze({}));
    if (!hooks || typeof hooks !== "object" || typeof hooks.auth?.provider !== "string") continue;
    if (ids.includes(hooks.auth.provider)) throw new Error("Duplicate provider");
    ids.push(hooks.auth.provider);
  }
  return ids;
}

function guard(entry) {
  if (entry !== "./fixture.mjs") throw new Error("Fixture entry required");
}
const declaration = { name: "@fixture/not-provider", main: "./fixture.mjs" };
guard(declaration.main);
throws(() => guard("../fixture.mjs"), /Fixture entry required/);
// No computed import. This literal resolves only the repository-owned fixture.
const fixture = await import("./fixture.mjs");
deepStrictEqual(await initialize(fixture), ["synthetic-provider"]);
deepStrictEqual(await initialize({
  named: () => ({ auth: { provider: "named" } }),
}), ["named"]);
const same = async () => ({ auth: { provider: "same" } });
deepStrictEqual(await initialize({ default: same, named: same }), ["same"]);
deepStrictEqual(await initialize({
  default: { id: "malformed", server: null }, named: same,
}), []);
deepStrictEqual(await initialize({
  bad: () => ({ auth: { provider: 42 } }), nothing: () => null,
}), []);
await rejects(initialize({
  first: () => ({ auth: { provider: "dup" } }),
  second: () => ({ auth: { provider: "dup" } }),
}), /Duplicate provider/);
console.log("Synthetic OpenCode v1 identity contract passed");
