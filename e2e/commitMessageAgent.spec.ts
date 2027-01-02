/**
 * Suggest Commit Message: the button above the commit message has the agent, or the provider's model, chosen in
 * Settings › Version Control › Commit write the message of the included changes. The agent, the model and git are
 * stubbed at the IPC layer.
 *
 * Fork: upstream's Generate Commit Message with Agent (a short real task of the latest task's agent, deleted
 * afterwards) is hidden; Suggest, backed by `agent_complete` (a throwaway read-only session), is the one entry
 * point (owner, 2026-12-14). Its settings rows are not shown either.
 */
import type { Page } from "@playwright/test";
import { expect, fieldText, ipcCalls, stubDesktop, stubSettingsWrites, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const DIFF = "@@ -1 +1 @@\n-old\n+new\n";

/** A valid structured Suggest answer carrying `message`. */
const suggestion = (message: string) => JSON.stringify({ version: 1, status: "success", message });

/** `reply` answers `agent_complete` at once; `null` holds the answer until `window.__answer(text)` is called. */
async function stubRepositoryAndAgent(page: Page, reply: string | null) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, diff, reply }) => {
      const changes = [
        {
          path: `${root}/build.gradle.kts`,
          relPath: "build.gradle.kts",
          staged: null,
          unstaged: "modified",
          renamedFrom: null,
        },
        { path: `${root}/notes.txt`, relPath: "notes.txt", staged: null, unstaged: "untracked", renamedFrom: null },
      ];
      const h = window.__ipc.handlers;
      h.vcs_roots = () => [{ root, operation: null, head: "main", headCommit: "1111111" }];
      h.vcs_branch_info = () => ({
        head: "main",
        headCommit: "1111111",
        upstream: null,
        ahead: 0,
        behind: 0,
        operation: null,
      });
      h.vcs_status = () => changes;
      h.vcs_diff_text = () => diff;
      h.vcs_log = () => [{ id: "1111111", summary: "Bump the wrapper" }];
      h.agent_complete = () =>
        reply ??
        new Promise<string>((resolve) => {
          (window as unknown as { __answer: (text: string) => void }).__answer = resolve;
        });
      // Settings › Version Control › Commit › the agent that suggests commit messages.
      const projectModule = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectModule);
      const settings = (useProject.getState().settings ?? {}) as { vcs?: { commit?: object } };
      useProject.setState({
        settings: {
          ...settings,
          vcs: { ...settings.vcs, commit: { ...settings.vcs?.commit, suggestAgent: "claude" } },
        },
      });
      const vcsModule = "/src/features/vcs/store.ts";
      const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
      useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
      await refreshNow();
    },
    { root: ROOT, diff: DIFF, reply },
  );
}

test("the chosen agent writes the commit message of the included changes", async ({ workbench: page }) => {
  await stubRepositoryAndAgent(
    page,
    "```json\n" + suggestion("Update the Gradle build\n\nBump the Kotlin plugin.") + "\n```",
  );
  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  const message = panel.getByRole("textbox", { name: "Commit message" });
  await expect.poll(() => fieldText(message)).toBe("");
  // Upstream's button is not shown; Suggest is the one entry point.
  await expect(panel.getByRole("button", { name: "Generate Commit Message with Agent" })).toHaveCount(0);

  await panel.getByRole("button", { name: "Suggest Commit Message" }).click();

  await expect.poll(() => fieldText(message)).toBe("Update the Gradle build\n\nBump the Kotlin plugin.");
  const calls = await ipcCalls(page, "agent_complete");
  expect(calls).toHaveLength(1);
  const request = calls[0] as { provider: string; prompt: string; config: unknown };
  expect(request.provider).toBe("claude");
  expect(request.config).toEqual([]);
  // Only the included file and its diff, and the style of the latest commits, go to the agent.
  expect(request.prompt).toContain("modified: build.gradle.kts");
  expect(request.prompt).toContain("+new");
  expect(request.prompt).toContain("- Bump the wrapper");
  expect(request.prompt).not.toContain("notes.txt");
  expect(await ipcCalls(page, "vcs_diff_text")).toEqual([{ path: `${ROOT}/build.gradle.kts`, staged: false }]);
  // No agent task is created for the message.
  expect(await ipcCalls(page, "agent_create")).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a message typed while the agent works is not overwritten", async ({ workbench: page }) => {
  await stubRepositoryAndAgent(page, null);
  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  const message = panel.getByRole("textbox", { name: "Commit message" });

  await panel.getByRole("button", { name: "Suggest Commit Message" }).click();
  // Once the agent has the changes, the draft they were read for is fixed.
  await expect.poll(async () => (await ipcCalls(page, "agent_complete")).length).toBe(1);
  await message.fill("My own message");
  await page.evaluate(
    (text) => (window as unknown as { __answer: (text: string) => void }).__answer(text),
    suggestion("Update the Gradle build"),
  );

  await expect(page.getByText("Commit message not replaced")).toBeVisible();
  // The answer has arrived: Suggest is available again, and the typed message stays.
  await expect(panel.getByRole("button", { name: "Suggest Commit Message" })).toBeEnabled();
  await expect.poll(() => fieldText(message)).toBe("My own message");
});

test("a provider's model writes the message without an agent", async ({ workbench: page }) => {
  await stubRepositoryAndAgent(page, "unused");
  await stubSettingsWrites(page);
  await page.evaluate(async (reply) => {
    const h = window.__ipc.handlers;
    h.agent_providers = () => [{ id: "claude", name: "Claude", installed: true, config: [], thoughtLevels: {} }];
    h.agent_model_services = () => ({
      revision: "1",
      bindings: {},
      services: [
        {
          id: "s1",
          name: "Local Gateway",
          preset: "custom",
          baseUrl: "http://localhost:11434",
          protocol: "chatCompletions",
          models: [
            { id: "off", protocol: "chatCompletions", enabled: false },
            { id: "qwen3:8b", protocol: "chatCompletions", enabled: true },
            { id: "qwen3:8b", protocol: "responses", enabled: true },
          ],
          openaiPath: "v1",
          anthropicPath: "",
          geminiPath: "",
          timeoutSeconds: 12,
          apiKey: null,
          hasKey: false,
        },
      ],
    });
    h.agent_complete_prompt = () => reply;
    const actions = "/src/platform/actions.ts";
    await (await import(/* @vite-ignore */ actions)).executeAction("file.settings", "vcs.commit");
  }, suggestion("Update the Gradle build"));
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const suggestWith = dialog.getByRole("button", { name: "Suggest with", exact: true });
  const model = dialog.getByRole("button", { name: "Model for commit message suggestions" });
  // The agent of the saved settings stays selected; upstream's own rows are not shown.
  await expect(suggestWith).toHaveText("Claude");
  await expect(dialog.getByText("Commit Message Generation")).toHaveCount(0);

  await suggestWith.click();
  const choices = page.getByRole("listbox", { name: "Suggest with" }).getByRole("option");
  await expect(choices).toHaveText(["None", "Claude", /^qwen3:8b/, /^qwen3:8b/]);
  await page.keyboard.type("gateway");
  await expect(choices).toHaveCount(2);
  await page.keyboard.press("Enter");
  await expect(suggestWith).toHaveText("Local Gateway");
  await expect(model).toHaveText("qwen3:8b");
  await expect(dialog.getByRole("button", { name: "Thinking effort for commit message suggestions" })).toBeDisabled();
  await expect(dialog.getByText("The changes are sent straight to the provider's model")).toBeVisible();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  await panel.getByRole("button", { name: "Suggest Commit Message" }).click();
  await expect
    .poll(() => fieldText(panel.getByRole("textbox", { name: "Commit message" })))
    .toBe("Update the Gradle build");
  expect(await ipcCalls(page, "agent_complete")).toEqual([]);
  expect(await ipcCalls(page, "agent_create")).toEqual([]);
  expect(await ipcCalls(page, "agent_complete_prompt")).toEqual([
    expect.objectContaining({ service: "s1", model: "qwen3:8b", protocol: "chatCompletions" }),
  ]);
});
