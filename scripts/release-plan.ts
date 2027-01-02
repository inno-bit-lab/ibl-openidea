/**
 * IBLOpenIdea fork: what a release builds (the `plan` job of release.yml). The fork is for
 * private use, so by default a release builds only Windows x64, Linux x86_64 (an AppImage,
 * which runs on Arch-based Omarchy where .deb and .rpm do not fit) and macOS arm64, plus the
 * Linux remote development servers (aarch64 for the dev containers of an Apple Silicon Mac).
 * Every other target is opt-in.
 *
 * - A manual run (workflow_dispatch) builds what its inputs tick: `WINDOWS_X64`, `LINUX_X64`,
 *   `WINDOWS_ARM64`, `LINUX_ARM64`, `MACOS_ARM64`, `MACOS_X64` ("true"/"false") and `SERVERS`
 *   (a list such as "linux-x86_64,windows-x86_64", "all" or "none").
 * - A tag push builds the repository variables `RELEASE_TARGETS` and `RELEASE_SERVERS` (same
 *   list syntax, desktop names as in {@link DESKTOP}), or the defaults when they are unset.
 *
 * Writes `desktop` and `servers` (the build matrices, JSON) and `updater` (the latest.json
 * platform keys those builds must sign) to $GITHUB_OUTPUT.
 */
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type DesktopBuild = { name: string; os: string; target: string; bundles: string };
/** `ext`: the extension of the built binary (Windows); the release asset has none. */
export type ServerBuild = { runner: string; target: string; os: string; arch: string; ext?: string };

type Desktop = DesktopBuild & { toggle: string; updater: string[] };

const windows = (arch: string) => [
  `windows-${arch}`,
  `windows-${arch}-msi`,
  `windows-${arch}-nsis`,
  `windows-${arch}-portable`,
];

/** Desktop targets. Linux builds only the AppImage, the one Linux bundle the updater replaces in place. */
export const DESKTOP: Record<string, Desktop> = {
  "windows-x64": {
    toggle: "WINDOWS_X64",
    name: "Windows x64",
    os: "windows-latest",
    target: "x86_64-pc-windows-msvc",
    bundles: "",
    updater: windows("x86_64"),
  },
  "linux-x64": {
    toggle: "LINUX_X64",
    name: "Linux x64",
    os: "ubuntu-22.04",
    target: "x86_64-unknown-linux-gnu",
    bundles: "appimage",
    updater: ["linux-x86_64", "linux-x86_64-appimage"],
  },
  "windows-arm64": {
    toggle: "WINDOWS_ARM64",
    name: "Windows arm64",
    os: "windows-11-arm",
    target: "aarch64-pc-windows-msvc",
    bundles: "",
    updater: windows("aarch64"),
  },
  "linux-arm64": {
    toggle: "LINUX_ARM64",
    name: "Linux arm64",
    os: "ubuntu-22.04-arm",
    target: "aarch64-unknown-linux-gnu",
    bundles: "appimage",
    updater: ["linux-aarch64", "linux-aarch64-appimage"],
  },
  "macos-arm64": {
    toggle: "MACOS_ARM64",
    name: "macOS arm64",
    os: "macos-latest",
    target: "aarch64-apple-darwin",
    bundles: "",
    updater: ["darwin-aarch64", "darwin-aarch64-app"],
  },
  "macos-x64": {
    toggle: "MACOS_X64",
    name: "macOS x64",
    os: "macos-latest",
    target: "x86_64-apple-darwin",
    bundles: "",
    updater: ["darwin-x86_64", "darwin-x86_64-app"],
  },
};

/** Remote development servers (`openidea-server-<os>-<arch>.gz`), as ide-tools `server::PLATFORMS` names them. */
export const SERVERS: Record<string, ServerBuild> = {
  "linux-x86_64": { runner: "ubuntu-22.04", target: "x86_64-unknown-linux-musl", os: "linux", arch: "x86_64" },
  "linux-aarch64": { runner: "ubuntu-24.04-arm", target: "aarch64-unknown-linux-musl", os: "linux", arch: "aarch64" },
  "macos-aarch64": { runner: "macos-latest", target: "aarch64-apple-darwin", os: "macos", arch: "aarch64" },
  "macos-x86_64": { runner: "macos-latest", target: "x86_64-apple-darwin", os: "macos", arch: "x86_64" },
  "windows-x86_64": {
    runner: "windows-latest",
    target: "x86_64-pc-windows-msvc",
    os: "windows",
    arch: "x86_64",
    ext: ".exe",
  },
  "windows-aarch64": {
    runner: "windows-11-arm",
    target: "aarch64-pc-windows-msvc",
    os: "windows",
    arch: "aarch64",
    ext: ".exe",
  },
};

export const DEFAULT_TARGETS = ["windows-x64", "linux-x64", "macos-arm64"];
/**
 * Remote development to Linux hosts. Docker on an Apple Silicon Mac runs aarch64 containers, so
 * Reopen in Container needs that server there. The owner can drop them (RELEASE_SERVERS=none).
 */
export const DEFAULT_SERVERS = ["linux-x86_64", "linux-aarch64"];

/** A list of names ("a,b", "a b", "all", "none"); blank or unset gives `defaults`. */
export function parseList(
  text: string | undefined,
  known: readonly string[],
  defaults: readonly string[],
  what: string,
) {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return [...defaults];
  if (trimmed === "none") return [];
  if (trimmed === "all") return [...known];
  const names = trimmed.split(/[\s,]+/).filter(Boolean);
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length) throw new Error(`unknown ${what} ${unknown.join(", ")} (known: ${known.join(", ")})`);
  return known.filter((name) => names.includes(name));
}

/** The desktop and server names a run builds, from the environment described above. */
export function selection(env: Record<string, string | undefined>) {
  const desktopNames = Object.keys(DESKTOP);
  const serverNames = Object.keys(SERVERS);
  // A manual run sets every toggle to "true" or "false"; a tag push (or nightly.yml's call) sets none.
  const manual = desktopNames.some((name) => (env[DESKTOP[name]!.toggle] ?? "") !== "");
  if (manual) {
    return {
      targets: desktopNames.filter((name) => env[DESKTOP[name]!.toggle] === "true"),
      servers: parseList(env.SERVERS || "none", serverNames, [], "server"),
    };
  }
  return {
    targets: parseList(env.RELEASE_TARGETS, desktopNames, DEFAULT_TARGETS, "target"),
    servers: parseList(env.RELEASE_SERVERS, serverNames, DEFAULT_SERVERS, "server"),
  };
}

export function releasePlan(targets: readonly string[], servers: readonly string[]) {
  if (!targets.length && !servers.length) throw new Error("nothing to build: no desktop target and no server");
  const desktop = targets.map((name) => DESKTOP[name]!);
  return {
    desktop: desktop.map(({ name, os, target, bundles }): DesktopBuild => ({ name, os, target, bundles })),
    servers: servers.map((name) => SERVERS[name]!),
    updater: desktop.flatMap((build) => build.updater),
  };
}

function main() {
  const { targets, servers } = selection(process.env);
  const plan = releasePlan(targets, servers);
  const output = [
    `desktop=${JSON.stringify(plan.desktop)}`,
    `servers=${JSON.stringify(plan.servers)}`,
    `updater=${JSON.stringify(plan.updater)}`,
  ];
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${output.join("\n")}\n`);
  console.log(`desktop: ${targets.join(", ") || "none"}`);
  console.log(`servers: ${servers.join(", ") || "none"}`);
  console.log(`latest.json: ${plan.updater.join(", ") || "none"}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    console.error(`release-plan: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
