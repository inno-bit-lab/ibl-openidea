// @vitest-environment node
// IBLOpenIdea fork: the Apple variables .github/scripts/bundle-built-app.sh hands to `tauri bundle`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../.github/scripts/bundle-built-app.sh", import.meta.url));
const NONE = {
  APPLE_CERTIFICATE: "",
  APPLE_CERTIFICATE_PASSWORD: "",
  APPLE_SIGNING_IDENTITY: "",
  APPLE_ID: "",
  APPLE_PASSWORD: "",
  APPLE_TEAM_ID: "",
};

/** Runs the script with a `pnpm` that prints its arguments and the Apple variables it got. */
function bundle(apple: Record<string, string>) {
  const bin = mkdtempSync(join(tmpdir(), "bundle-built-app-"));
  try {
    writeFileSync(join(bin, "pnpm"), '#!/bin/sh\necho "$@"\nenv | grep ^APPLE_ | sort\n', { mode: 0o755 });
    const run = spawnSync("bash", [script, "build", "--target", "aarch64-apple-darwin"], {
      env: { ...apple, PATH: `${bin}${delimiter}${process.env.PATH}` },
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const [command, ...env] = run.stdout.trim().split("\n");
    return { command, env };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

// The release jobs run it under bash on every OS; here `bash` on Windows may be WSL's.
describe.skipIf(process.platform === "win32")("bundle-built-app.sh", () => {
  it("signs ad hoc, with no empty variable left, when the Apple secrets are not set", () => {
    expect(bundle(NONE)).toEqual({
      command: "exec tauri bundle --target aarch64-apple-darwin",
      env: ["APPLE_SIGNING_IDENTITY=-"],
    });
  });

  it("keeps a configured certificate and account", () => {
    const apple = {
      APPLE_CERTIFICATE: "cert",
      APPLE_CERTIFICATE_PASSWORD: "secret",
      APPLE_ID: "id",
      APPLE_PASSWORD: "password",
      APPLE_TEAM_ID: "team",
    };
    expect(bundle({ ...NONE, ...apple }).env).toEqual(Object.entries(apple).map(([name, value]) => `${name}=${value}`));
  });

  it("signs without notarizing when only the certificate is set", () => {
    expect(bundle({ ...NONE, APPLE_CERTIFICATE: "cert", APPLE_CERTIFICATE_PASSWORD: "secret" }).env).toEqual([
      "APPLE_CERTIFICATE=cert",
      "APPLE_CERTIFICATE_PASSWORD=secret",
    ]);
  });
});
