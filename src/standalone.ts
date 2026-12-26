// --- Standalone executable entry point ---
// scripts/build-standalone.sh compiles this file into a single self-contained
// `polaris` binary (no bun, node, npx or jq needed on the user's machine):
//   polaris daemon                                 — the local daemon (foreground)
//   polaris mcp                                    — the MCP stdio server for Claude Code
//   polaris hook <capture|prompt|stop|statusline>  — Claude Code hooks
//   polaris <anything else>                        — the regular CLI
// Imports are dynamic so each subcommand loads only what it needs (hooks start fast).

const sub = process.argv[2];

if (sub === "daemon") {
  const { runDaemon } = await import("./daemon/daemon.js");
  await runDaemon();
} else if (sub === "mcp") {
  const { startClient } = await import("./client/client.js");
  await startClient();
} else if (sub === "hook") {
  const { runHook } = await import("./hooks/hooks.js");
  process.exit(await runHook(process.argv[3]));
} else {
  await import("./cli/cli.js");
}

export {};
