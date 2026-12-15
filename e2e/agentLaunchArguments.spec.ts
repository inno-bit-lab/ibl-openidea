/**
 * Fork: a built-in ACP agent's launch arguments are set with Arguments… in Manage Agents (`agent_set_args`,
 * the extra-args store); upstream's "Additional arguments" row in Settings › Agents is hidden (owner,
 * 2026-12-14). The guarantee kept from upstream's spec: arguments are applied and reset without touching
 * the agent's executable or environment.
 */
import type { Page } from "@playwright/test";
import type { AgentProvider } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

async function openArguments(page: Page) {
  await page
    .getByRole("region", { name: "OMP", exact: true })
    .getByRole("button", { name: "Edit arguments for OMP" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Agent Arguments" });
  return { dialog, args: dialog.getByRole("textbox", { name: "Enter command-line arguments" }) };
}

test("applies and resets built-in ACP arguments without changing the executable or environment", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(() => {
    let extra: string[] = [];
    // As the fork backend describes a built-in ACP agent: its arguments live in the extra-args store,
    // upstream's agent-file additional arguments are migrated there and stay empty.
    const provider = (): AgentProvider => ({
      id: "omp",
      name: "OMP",
      command: "/opt/my tools/omp acp",
      program: "/opt/my tools/omp",
      args: ["acp"],
      additionalArgs: [],
      extraArgs: extra,
      defaultProgram: "omp",
      defaultArgs: ["acp"],
      loginHint: null,
      commandOverridden: true,
      commandEditable: true,
      commandReadOnlyReason: null,
      installed: true,
      env: { OMP_SETTING: "value" },
      config: [],
      commands: [],
      source: { kind: "builtin" },
    });
    Object.assign(window.__ipc.handlers, {
      agent_providers: () => [provider()],
      agent_registry_list: () => ({ agents: [], warning: null }),
      agent_set_args: ({ args }: { args: string[] }) => {
        extra = args;
        return [provider()];
      },
      agent_set_command: () => null,
      agent_set_env: () => null,
      agent_set_additional_args: () => null,
      settings_get_global: () => ({}),
    });
  });
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: "Manage Agents…", exact: true }).click();

  let { dialog, args } = await openArguments(page);
  await args.fill('--label "two words" ""');
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(() => ipcCalls(page, "agent_set_args"))
    .toEqual([{ provider: "omp", args: ["--label", "two words", ""] }]);

  // Cancel discards an edit; the dialog shows the applied arguments again.
  ({ dialog, args } = await openArguments(page));
  await expect(args).toHaveValue('--label "two words" ""');
  await args.fill("--discard");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  ({ dialog, args } = await openArguments(page));
  await expect(args).toHaveValue('--label "two words" ""');

  // An empty field resets the arguments.
  await args.fill("");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(() => ipcCalls(page, "agent_set_args"))
    .toEqual([
      { provider: "omp", args: ["--label", "two words", ""] },
      { provider: "omp", args: [] },
    ]);
  ({ dialog, args } = await openArguments(page));
  await expect(args).toHaveValue("");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

  // Settings › Agents keeps the executable and environment, and shows no second arguments field.
  const settingsModule = "/src/features/settings/model/staging.ts";
  await page.evaluate(
    async (path) => (await import(/* @vite-ignore */ path)).openSettings("agents.list"),
    settingsModule,
  );
  const launch = page.getByRole("dialog", { name: "Settings", exact: true }).getByRole("region", { name: "Launch" });
  await expect(launch.getByRole("combobox", { name: "Executable" })).toHaveValue("/opt/my tools/omp");
  await expect(launch.getByRole("textbox", { name: "Environment variables" })).toHaveValue("OMP_SETTING=value");
  await expect(launch.getByRole("textbox", { name: "Additional arguments" })).toHaveCount(0);
  expect(await ipcCalls(page, "agent_set_command")).toEqual([]);
  expect(await ipcCalls(page, "agent_set_env")).toEqual([]);
  expect(await ipcCalls(page, "agent_set_additional_args")).toEqual([]);
});
