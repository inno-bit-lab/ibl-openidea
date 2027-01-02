import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProvider, AiCatalog, AiModel } from "@/bindings";

const host = vi.hoisted(() => ({
  providers: vi.fn<() => Promise<unknown>>(),
  services: vi.fn<() => Promise<unknown>>(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      agentProviders: () => host.providers(),
      agentModelServices: () => host.services(),
    },
  };
});

import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { OptionsPage } from "../pages/OptionsPage";
import { pageLabels } from "../pages/registry";
import { VCS_PAGES } from "../pages/vcs";

const PAGE = VCS_PAGES.find((p) => p.id === "vcs.commit")!;
const CONTEXT = { pageId: PAGE.id, scope: "project" } as const;
const savedDialog = useSettingsDialog.getState();

const modelOption = {
  id: "model",
  name: "Model",
  category: "model",
  current: "sonnet",
  values: [
    { value: "sonnet", name: "Sonnet" },
    { value: "opus", name: "Opus" },
  ],
};
const claude = {
  id: "claude",
  name: "Claude Code",
  installed: true,
  config: [modelOption],
} as unknown as AgentProvider;
const codex = { id: "codex", name: "Codex", installed: true, config: [] } as unknown as AgentProvider;
const model = (id: string, protocol: AiModel["protocol"] = "chatCompletions", enabled = true) =>
  ({ id, protocol, enabled }) as AiModel;
const catalog = {
  services: [
    { id: "s1", name: "Local Gateway", models: [model("qwen3:8b"), model("off", "chatCompletions", false)] },
    { id: "s2", name: "Empty", models: [model("none", "gemini", false)] },
    { id: "s3", name: "Cloud", models: [model("big"), model("big", "responses")] },
  ],
} as unknown as AiCatalog;

/** Opens a project in the window, or none; the host reads the providers only for a trusted one. */
const setProject = (trusted?: boolean) =>
  useProject.setState({ project: (trusted === undefined ? null : { root: "/ws", trusted }) as never });

beforeEach(() => {
  setProject(true);
  host.providers.mockResolvedValue({ status: "ok", data: [claude, codex] });
  host.services.mockResolvedValue({ status: "ok", data: catalog });
});

afterEach(() => {
  cleanup();
  setProject();
  useSettingsDialog.setState(savedDialog, true);
});

function mount(commit: object = {}) {
  const base = validateSettings({ vcs: { commit } });
  useSettingsDialog.setState({ base, globalBase: validateSettings({}), staged: {} });
  render(
    <PageContext.Provider value={CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

const staged = (key: string) => useSettingsDialog.getState().staged[`project|vcs.commit.${key}`]?.value;
const button = (name: string) => screen.getByRole("button", { name });
const MODEL = "Model for commit message suggestions";
const THINKING = "Thinking effort for commit message suggestions";
const SENT_STRAIGHT = "The changes are sent straight to the provider's model, without starting an agent.";

/** Opens "Suggest with" once the agents and the providers are listed. */
async function openList() {
  fireEvent.click(button("Suggest with"));
  const list = await screen.findByRole("listbox", { name: "Suggest with" });
  await within(list).findByText("Cloud");
  await within(list).findByText("Codex");
  return list;
}

describe("Settings › Version Control › Commit › Commit Message Suggestion", () => {
  it("lists the agents first and then the enabled models of each provider", async () => {
    mount();
    expect(button("Suggest with")).toHaveTextContent("None");
    const list = await openList();
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["None", "Claude Code", "Codex", "qwen3:8b", "bigOpenAI Chat Completions", "bigOpenAI Responses"]);
    const text = list.textContent!;
    expect(text.indexOf("Codex")).toBeLessThan(text.indexOf("Local Gateway"));
    expect(text).not.toContain("Empty");
  });

  it("stores a provider's model in the fields of the agent and its model", async () => {
    mount({ suggestAgent: "claude", suggestModel: "opus", suggestThinking: "high" });
    const list = await openList();
    fireEvent.click(within(list).getByRole("option", { name: /qwen3:8b/ }));
    expect(staged("suggestAgent")).toBe("service:s1");
    expect(staged("suggestModel")).toBe("chatCompletions:qwen3:8b");
    expect(staged("suggestThinking")).toBe("");
    expect(button("Suggest with")).toHaveTextContent("Local Gateway");
    expect(button(MODEL)).toHaveTextContent("qwen3:8b");
    expect(button(THINKING)).toBeDisabled();
    expect(screen.getByText(SENT_STRAIGHT)).toBeInTheDocument();
    expect(screen.getByText(/^Sent as they are, with the changes:/)).toBeInTheDocument();
    expect(screen.queryByText(/Sent to the agent/)).toBeNull();
    // Upstream's own fields are left alone.
    expect(staged("agent")).toBeUndefined();
    expect(staged("agentModel")).toBeUndefined();
  });

  it("keeps the agent, model and effort saved by v0.5.0", async () => {
    mount({ suggestAgent: "claude", suggestModel: "opus", suggestThinking: "high", suggestRules: "Be short." });
    await waitFor(() => expect(button("Suggest with")).toHaveTextContent("Claude Code"));
    expect(button(MODEL)).toHaveTextContent("Opus");
    expect(button(THINKING)).toHaveTextContent("High");
    expect(button(THINKING)).toBeEnabled();
    expect(screen.getByRole("textbox", { name: /Rules/ })).toHaveValue("Be short.");
    expect(screen.queryByText(SENT_STRAIGHT)).toBeNull();
    expect(useSettingsDialog.getState().staged).toEqual({});
  });

  it("goes back from a provider's model to an agent with that agent's defaults", async () => {
    mount({ suggestAgent: "service:s1", suggestModel: "chatCompletions:qwen3:8b" });
    const list = await openList();
    fireEvent.click(within(list).getByRole("option", { name: "Codex" }));
    expect(staged("suggestAgent")).toBe("codex");
    expect(staged("suggestModel")).toBe("");
  });

  it("offers the other models of the chosen provider", async () => {
    mount({ suggestAgent: "service:s3", suggestModel: "responses:big" });
    await waitFor(() => expect(button("Suggest with")).toHaveTextContent("Cloud"));
    fireEvent.click(button(MODEL));
    const list = await screen.findByRole("listbox", { name: MODEL });
    fireEvent.click(within(list).getByRole("option", { name: /Chat Completions/ }));
    expect(staged("suggestModel")).toBe("chatCompletions:big");
    expect(staged("suggestAgent")).toBeUndefined();
  });

  it("says that the chosen provider is gone and keeps the choice", async () => {
    mount({ suggestAgent: "service:old", suggestModel: "gemini:flash" });
    await waitFor(() => expect(button("Suggest with")).toHaveTextContent("Unavailable provider"));
    expect(button(MODEL)).toHaveTextContent("flash");
    expect(useSettingsDialog.getState().staged).toEqual({});
  });

  const TRUST = "Trust the project to list the providers' models.";
  const OPEN = "Open a project to list the providers' models.";

  it.each([
    ["in Restricted Mode", false, TRUST],
    ["without a project", undefined, OPEN],
    ["when the host cannot read them", true, "Could not load providers."],
  ])("names the saved model and says why no provider is listed %s", async (_, trusted, reason) => {
    setProject(trusted);
    host.services.mockRejectedValue(new Error("refused"));
    mount({ suggestAgent: "service:s1", suggestModel: "chatCompletions:qwen3:8b" });
    await waitFor(() => expect(button("Suggest with")).toHaveTextContent("qwen3:8b"));
    expect(button(MODEL)).toHaveTextContent("qwen3:8b");
    expect(screen.getByText(`${SENT_STRAIGHT} ${reason}`)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("Unavailable provider");
    expect(useSettingsDialog.getState().staged).toEqual({});
  });

  it("says in the list why it has agents only, and lists the providers once the project is trusted", async () => {
    setProject(false);
    host.services.mockRejectedValueOnce(new Error("refused"));
    mount({ suggestAgent: "claude" });
    await waitFor(() => expect(button("Suggest with")).toHaveTextContent("Claude Code"));
    fireEvent.click(button("Suggest with"));
    const list = await screen.findByRole("listbox", { name: "Suggest with" });
    fireEvent.click(await within(list).findByText(TRUST));
    expect(useSettingsDialog.getState().staged).toEqual({});
    act(() => setProject(true));
    expect(await within(list).findByText("Local Gateway")).toBeInTheDocument();
    expect(within(list).queryByText(TRUST)).toBeNull();
  });

  // Fork: Suggest is the one way to a commit message.
  it("has no settings of upstream's Generate Commit Message with Agent", () => {
    mount();
    expect(pageLabels(PAGE.id)).toContain("Suggest with");
    expect(pageLabels(PAGE.id).filter((l) => /Generate Commit Message/.test(l))).toEqual([]);
    expect(document.body.textContent).not.toMatch(/Generate Commit Message|Commit Message Generation/);
  });
});
