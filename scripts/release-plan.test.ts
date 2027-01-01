// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SERVERS,
  DEFAULT_TARGETS,
  DESKTOP,
  SERVERS,
  parseList,
  releasePlan,
  selection,
} from "./release-plan.ts";

const off = {
  WINDOWS_X64: "false",
  LINUX_X64: "false",
  WINDOWS_ARM64: "false",
  LINUX_ARM64: "false",
  MACOS_ARM64: "false",
  MACOS_X64: "false",
};

describe("release plan", () => {
  it("builds Windows x64, the Linux x64 AppImage, macOS arm64 and the Linux servers on a tag push", () => {
    expect(selection({})).toEqual({
      targets: ["windows-x64", "linux-x64", "macos-arm64"],
      servers: ["linux-x86_64", "linux-aarch64"],
    });
    expect(DEFAULT_TARGETS).toEqual(["windows-x64", "linux-x64", "macos-arm64"]);
    expect(DEFAULT_SERVERS).toEqual(["linux-x86_64", "linux-aarch64"]);
    const plan = releasePlan(DEFAULT_TARGETS, DEFAULT_SERVERS);
    expect(plan.desktop).toEqual([
      { name: "Windows x64", os: "windows-latest", target: "x86_64-pc-windows-msvc", bundles: "" },
      { name: "Linux x64", os: "ubuntu-22.04", target: "x86_64-unknown-linux-gnu", bundles: "appimage" },
      { name: "macOS arm64", os: "macos-latest", target: "aarch64-apple-darwin", bundles: "" },
    ]);
    expect(plan.servers).toEqual([
      { runner: "ubuntu-22.04", target: "x86_64-unknown-linux-musl", os: "linux", arch: "x86_64" },
      { runner: "ubuntu-24.04-arm", target: "aarch64-unknown-linux-musl", os: "linux", arch: "aarch64" },
    ]);
    expect(plan.updater).toEqual([
      "windows-x86_64",
      "windows-x86_64-msi",
      "windows-x86_64-nsis",
      "windows-x86_64-portable",
      "linux-x86_64",
      "linux-x86_64-appimage",
      "darwin-aarch64",
      "darwin-aarch64-app",
    ]);
  });

  it("ticks the same defaults on a manual run", () => {
    const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    const ticked = Object.keys(DESKTOP).filter((name) =>
      new RegExp(`^ +${DESKTOP[name]!.toggle.toLowerCase()}: .*default: true`, "m").test(workflow),
    );
    expect(ticked).toEqual(DEFAULT_TARGETS);
    expect(workflow).toMatch(new RegExp(`^ +default: ${DEFAULT_SERVERS.join(",")}\\r?$`, "m"));
  });

  it("keeps every other target and server available but off by default", () => {
    expect(Object.keys(DESKTOP).sort()).toEqual(
      ["linux-arm64", "linux-x64", "macos-arm64", "macos-x64", "windows-arm64", "windows-x64"].sort(),
    );
    expect(
      Object.values(DESKTOP)
        .map(({ target }) => target)
        .sort(),
    ).toEqual(
      [
        "aarch64-apple-darwin",
        "aarch64-pc-windows-msvc",
        "aarch64-unknown-linux-gnu",
        "x86_64-apple-darwin",
        "x86_64-pc-windows-msvc",
        "x86_64-unknown-linux-gnu",
      ].sort(),
    );
    // Linux never builds .deb or .rpm, so latest.json never lists them.
    const all = releasePlan(Object.keys(DESKTOP), Object.keys(SERVERS));
    for (const build of all.desktop) expect(build.bundles).toBe(build.os.startsWith("ubuntu") ? "appimage" : "");
    expect(all.updater.filter((key) => /-(deb|rpm)$/.test(key))).toEqual([]);
    expect(all.servers.map(({ os, arch }) => `${os}-${arch}`)).toEqual([
      "linux-x86_64",
      "linux-aarch64",
      "macos-aarch64",
      "macos-x86_64",
      "windows-x86_64",
      "windows-aarch64",
    ]);
    // Cargo names the Windows servers `openidea-server.exe`; the release asset has no extension.
    expect(all.servers.filter(({ ext }) => ext).map(({ target, ext }) => [target, ext])).toEqual([
      ["x86_64-pc-windows-msvc", ".exe"],
      ["aarch64-pc-windows-msvc", ".exe"],
    ]);
  });

  it("names every server in the manual run's input", () => {
    const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    expect(workflow).toContain(`"Remote dev servers: ${Object.keys(SERVERS).join(", ")}, all or none"`);
  });

  it("follows the repository variables on a tag push", () => {
    expect(selection({ RELEASE_TARGETS: "windows-x64 macos-arm64", RELEASE_SERVERS: "none" })).toEqual({
      targets: ["windows-x64", "macos-arm64"],
      servers: [],
    });
    expect(selection({ RELEASE_TARGETS: "all", RELEASE_SERVERS: "macos-aarch64,linux-x86_64" }).servers).toEqual([
      "linux-x86_64",
      "macos-aarch64",
    ]);
    expect(selection({ RELEASE_SERVERS: "windows-aarch64,windows-x86_64" }).servers).toEqual([
      "windows-x86_64",
      "windows-aarch64",
    ]);
    expect(() => selection({ RELEASE_TARGETS: "windows-x64,android" })).toThrow(/unknown target android/);
  });

  it("builds what a manual run ticks", () => {
    expect(selection({ ...off, MACOS_ARM64: "true", SERVERS: "macos-aarch64" })).toEqual({
      targets: ["macos-arm64"],
      servers: ["macos-aarch64"],
    });
    // A manual run ignores the variables, and an emptied servers field builds none.
    expect(selection({ ...off, WINDOWS_X64: "true", SERVERS: "", RELEASE_TARGETS: "all" })).toEqual({
      targets: ["windows-x64"],
      servers: [],
    });
  });

  it("refuses a run that builds nothing", () => {
    expect(() => releasePlan([], [])).toThrow(/nothing to build/);
    expect(releasePlan([], ["linux-x86_64"]).desktop).toEqual([]);
    expect(parseList(" , ", ["a"], ["a"], "x")).toEqual([]);
  });
});
