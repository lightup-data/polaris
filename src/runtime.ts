import { readFileSync } from "node:fs";
import { join } from "node:path";

// How this copy of Polaris is running: from source / the npm package (bun runs
// the .ts files), or as the standalone executable built by
// scripts/build-standalone.sh. The build defines __POLARIS_VERSION__; inside a
// compiled binary import.meta.dir points into the embedded bundle, so nothing
// may be located relative to the source tree — re-run this executable instead.
declare const __POLARIS_VERSION__: string | undefined;

export const BUILD_VERSION: string | null =
  typeof __POLARIS_VERSION__ !== "undefined" ? __POLARIS_VERSION__ : null;
export const STANDALONE = BUILD_VERSION !== null;

const SRC_DIR = import.meta.dir;

// argv that runs `polaris <args>` with this same copy of Polaris
export function polarisCommand(...args: string[]): string[] {
  return STANDALONE
    ? [process.execPath, ...args]
    : [process.execPath, join(SRC_DIR, "cli", "cli.ts"), ...args];
}

// argv that runs the daemon in the foreground with this same copy of Polaris
export function daemonCommand(): string[] {
  return STANDALONE
    ? [process.execPath, "daemon"]
    : ["bun", "run", join(SRC_DIR, "daemon", "daemon.ts")];
}

// Version of the running copy: embedded at build time, else package.json
export function runningVersion(): string | null {
  if (BUILD_VERSION) return BUILD_VERSION;
  try {
    return (JSON.parse(readFileSync(join(SRC_DIR, "..", "package.json"), "utf-8")) as { version: string }).version;
  } catch {
    return null;
  }
}
