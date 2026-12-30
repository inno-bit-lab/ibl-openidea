// @vitest-environment node
// IBLOpenIdea fork: release.yml (guards, plan, upstream-only jobs off) and the latest.json script
// of release-build.yml, which requires only the platforms the plan built.
import { readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { releasePlan, selection } from "./release-plan.ts";

const read = (name: string) =>
  readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const release = read("release.yml");
const build = read("release-build.yml");

function job(name: string, source: string): string {
  const lines = source.split("\n");
  const starts = lines.flatMap((line, index) => (line === `  ${name}:` ? [index] : []));
  if (starts.length !== 1) throw new Error(`Expected exactly one ${name} job`);
  const start = starts[0]!;
  const next = lines.findIndex((line, index) => index > start && /^ {2}[\w-]+:/.test(line));
  return lines.slice(start, next === -1 ? undefined : next).join("\n");
}

// Extract only this job's literal script. No YAML dependency or second implementation.
function script(name: string, source: string): string {
  const lines = job(name, source).split("\n");
  const markers = lines.flatMap((line, index) => (/^ +script: \|$/.test(line) ? [index] : []));
  if (markers.length !== 1) throw new Error(`Expected exactly one script block in ${name}`);
  const start = markers[0]!;
  const indent = lines[start]!.search(/\S/) + 2;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  if (!body.some((line) => line.trim())) throw new Error(`Empty ${name} script`);
  return body.join("\n");
}

type Asset = { id: number; name: string };
type Upload = { name: string; data: string };
type Manifest = { version: string; notes: string; platforms: Record<string, { url: string; signature: string }> };

/** Bundles tauri-action and the portable step upload for each plan target, with their platform keys. */
function bundlesFor(target: string, version: string): string[] {
  switch (target) {
    case "windows-x64":
      return [
        `IBLOpenIdea_${version}_x64_en-US.msi`,
        `IBLOpenIdea_${version}_x64-setup.exe`,
        `IBLOpenIdea_${version}_windows_x64_portable.zip`,
      ];
    case "windows-arm64":
      return [
        `IBLOpenIdea_${version}_arm64_en-US.msi`,
        `IBLOpenIdea_${version}_arm64-setup.exe`,
        `IBLOpenIdea_${version}_windows_arm64_portable.zip`,
      ];
    case "linux-x64":
      return [`IBLOpenIdea_${version}_amd64.AppImage`];
    case "linux-arm64":
      return [`IBLOpenIdea_${version}_aarch64.AppImage`];
    case "macos-arm64":
      return ["IBLOpenIdea_aarch64.app.tar.gz"];
    case "macos-x64":
      return ["IBLOpenIdea_x64.app.tar.gz"];
    default:
      throw new Error(target);
  }
}

function assetsFor(names: string[], withManifest = true): Asset[] {
  return [
    ...names.flatMap((name, index) => [
      { id: 2 * index + 1, name },
      { id: 2 * index + 2, name: `${name}.sig` },
    ]),
    ...(withManifest ? [{ id: 9000, name: "latest.json" }] : []),
  ];
}

async function generate(tag: string, assets: Asset[], updater: string[] | undefined) {
  const events: string[] = [];
  const upload = vi.fn(async (request: Upload) => {
    events.push(`upload:${request.name}`);
  });
  const remove = vi.fn(async ({ asset_id }: { asset_id: number }) => {
    events.push(`delete:${asset_id}`);
  });
  const getAsset = vi.fn(async ({ asset_id }: { asset_id: number }) => {
    const asset = assets.find(({ id }) => id === asset_id);
    if (!asset?.name.endsWith(".sig")) throw new Error("Only fixture signatures may be downloaded");
    return { data: Buffer.from(`signature:${asset.name.slice(0, -4)}\n`) };
  });
  const core = { notice: vi.fn(), info: vi.fn(), setFailed: vi.fn() };
  const github = {
    paginate: vi.fn(async () => assets),
    rest: {
      repos: {
        listReleaseAssets: vi.fn(),
        getRelease: vi.fn(async () => ({ data: { body: "What changed\n\n## Download\n\nlinks" } })),
        getReleaseAsset: getAsset,
        deleteReleaseAsset: remove,
        uploadReleaseAsset: upload,
      },
    },
  };
  const env: Record<string, string> = { TAG: tag, RELEASE_ID: "42" };
  if (updater) env.UPDATER_PLATFORMS = JSON.stringify(updater);
  // No real process, credentials or GitHub client enters the actual workflow script.
  await runInNewContext(
    `(async () => {\n${script("updater-manifest", build)}\n})()`,
    {
      github,
      core,
      context: { repo: { owner: "inno-bit-lab", repo: "ibl-openidea" } },
      process: { env },
      Buffer,
    },
    { timeout: 1000 },
  );
  return { upload, remove, getAsset, core, events };
}

const tagPush = selection({});
const defaults = releasePlan(tagPush.targets, tagPush.servers);
const defaultKeys = [
  "darwin-aarch64",
  "darwin-aarch64-app",
  "linux-x86_64",
  "linux-x86_64-appimage",
  "windows-x86_64",
  "windows-x86_64-msi",
  "windows-x86_64-nsis",
  "windows-x86_64-portable",
];

describe("release updater manifest", () => {
  it.each(["v0.3.2", "v0.3.2-1"])("writes exactly the default platforms for %s", async (tag) => {
    const version = tag.slice(1);
    const names = tagPush.targets.flatMap((target) => bundlesFor(target, version));
    const result = await generate(tag, assetsFor(names), defaults.updater);
    expect(result.core.setFailed).not.toHaveBeenCalled();
    expect(result.upload).toHaveBeenCalledTimes(1);
    const manifest = JSON.parse(result.upload.mock.calls[0]![0].data) as Manifest;
    expect(manifest.version).toBe(version);
    expect(manifest.notes).toBe("What changed");
    expect(Object.keys(manifest.platforms).sort()).toEqual(defaultKeys);
    expect(manifest.platforms["linux-x86_64"]).toEqual({
      url: `https://github.com/inno-bit-lab/ibl-openidea/releases/download/${tag}/IBLOpenIdea_${version}_amd64.AppImage`,
      signature: `signature:IBLOpenIdea_${version}_amd64.AppImage`,
    });
    expect(result.getAsset).toHaveBeenCalledTimes(names.length);
    expect(result.events).toEqual(["delete:9000", "upload:latest.json"]);
  });

  it("fails an enabled platform's missing signature without deleting or uploading latest.json", async () => {
    const names = tagPush.targets.flatMap((target) => bundlesFor(target, "0.3.2"));
    const assets = assetsFor(names).filter(({ name }) => name !== "IBLOpenIdea_0.3.2_amd64.AppImage.sig");
    const result = await generate("v0.3.2", assets, defaults.updater);
    expect(result.core.setFailed).toHaveBeenCalledWith("latest.json would miss linux-x86_64, linux-x86_64-appimage");
    expect(result.upload).not.toHaveBeenCalled();
    expect(result.remove).not.toHaveBeenCalled();
  });

  it("requires an opt-in target once it is enabled", async () => {
    const plan = releasePlan([...tagPush.targets, "macos-x64"], []);
    const names = tagPush.targets.flatMap((target) => bundlesFor(target, "0.3.2"));
    const result = await generate("v0.3.2", assetsFor(names), plan.updater);
    expect(result.core.setFailed).toHaveBeenCalledWith("latest.json would miss darwin-x86_64, darwin-x86_64-app");
    expect(result.upload).not.toHaveBeenCalled();
  });

  it("keeps the signed bundles of an earlier run when a target is added to a published release", async () => {
    const plan = releasePlan(["macos-x64"], []);
    const names = [...tagPush.targets, "macos-x64"].flatMap((target) => bundlesFor(target, "0.3.2"));
    const result = await generate("v0.3.2", assetsFor(names), plan.updater);
    expect(result.core.setFailed).not.toHaveBeenCalled();
    const manifest = JSON.parse(result.upload.mock.calls[0]![0].data) as Manifest;
    expect(Object.keys(manifest.platforms).sort()).toEqual(
      [...defaultKeys, "darwin-x86_64", "darwin-x86_64-app"].sort(),
    );
  });

  it("keeps the zero-signature skip policy without uploading or deleting a manifest", async () => {
    const names = tagPush.targets.flatMap((target) => bundlesFor(target, "0.3.2"));
    const assets = assetsFor(names).filter(({ name }) => !name.endsWith(".sig"));
    const result = await generate("v0.3.2", assets, defaults.updater);
    expect(result.core.notice).toHaveBeenCalledWith(expect.stringContaining("no signed bundles"));
    expect(result.core.setFailed).not.toHaveBeenCalled();
    expect(result.upload).not.toHaveBeenCalled();
    expect(result.remove).not.toHaveBeenCalled();
    expect(result.getAsset).not.toHaveBeenCalled();
  });
});

describe("release workflow", () => {
  it("keeps the published/draft guards, version equality and the fork's release name", () => {
    const create = job("create-release", release);
    expect(create).toContain("already_published: ${{ steps.release.outputs.already_published }}");
    expect(create).toContain('app="v$(jq -r .version src-tauri/tauri.conf.json)"');
    expect(create).toContain('if [ "$app" != "$TAG" ]; then');
    expect(create).toContain('if (!existing.draft && process.env.ADD_TO_PUBLISHED !== "true")');
    expect(create).toContain('core.setOutput("already_published", "true")');
    expect(create).toContain("name: `IBLOpenIdea ${tag}`");
    expect(create).toContain('draft: true, prerelease: tag.includes("-")');
    for (const name of ["binaries", "publish"]) {
      expect(job(name, release)).toMatch(/^ {4}if: needs\.create-release\.outputs\.already_published != 'true'$/m);
    }
  });

  it("feeds the plan's matrices and platforms into release-build.yml", () => {
    expect(job("plan", release)).toContain("run: node scripts/release-plan.ts");
    const binaries = job("binaries", release);
    expect(binaries).toContain("uses: ./.github/workflows/release-build.yml");
    for (const input of ["desktop", "servers", "updater"]) {
      expect(binaries).toContain(`${input}: \${{ needs.plan.outputs.${input} }}`);
    }
    expect(job("build", build)).toContain("include: ${{ fromJSON(inputs.desktop) }}");
    expect(job("build", build)).toContain("if: inputs.desktop != '[]'");
    expect(job("server", build)).toContain("include: ${{ fromJSON(inputs.servers) }}");
    expect(job("server", build)).toContain("if: inputs.servers != '[]'");
    expect(job("updater-manifest", build)).toContain("UPDATER_PLATFORMS: ${{ inputs.updater }}");
    const args = job("build", build)
      .split("\n")
      .filter((line) => line.trimStart().startsWith("args:"));
    expect(args).toHaveLength(2);
    for (const line of args) expect(line).toContain("format(' --bundles {0}', matrix.bundles)");
  });

  it("checks the macOS signature after bundling, in the job the publication waits for", () => {
    const steps = job("build", build);
    const verify = steps.indexOf("codesign --verify --deep --strict");
    expect(verify).toBeGreaterThan(steps.indexOf("tauriScript: bash .github/scripts/bundle-built-app.sh"));
    expect(steps).toContain('release/bundle/macos/IBLOpenIdea.app"');
    expect(job("updater-manifest", build)).toMatch(/^ {4}needs: build$/m);
  });

  it("keeps one manifest writer, notarization and the mobile config hidden", () => {
    expect(build.match(/uploadUpdaterJson: false/g)).toHaveLength(2);
    expect(build).not.toContain("includeUpdaterJson");
    expect(build.match(/name: "latest\.json"/g)).toHaveLength(1);
    expect(job("build", build)).toContain('xcrun notarytool submit "$dmg"');
    expect(job("build", build)).toContain("run: rm mobile/tauri.conf.json");
    expect(job("build", build)).toContain('$asset = "IBLOpenIdea_${version}_windows_${arch}_portable.zip"');
  });

  it("publishes nothing to upstream-owned places and needs no upstream environment", () => {
    for (const name of ["plugins", "cnb-mirror", "homebrew"]) {
      expect(job(name, release)).toMatch(/^ {4}if: false$/m);
    }
    expect(job("publish", release)).not.toContain("plugins");
    expect(`${release}\n${build}`).not.toMatch(/^ {4}environment:/m);
    // nightly.yml (off) calls release.yml with these inputs.
    expect(release).toMatch(/workflow_call:\n {4}inputs:\n {6}tag: .*\n {6}nightly: /);
  });
});
