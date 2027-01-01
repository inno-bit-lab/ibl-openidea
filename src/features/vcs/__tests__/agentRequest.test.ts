import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfigChoice, AiProtocol } from "@/bindings";

type Ok<T> = Promise<{ status: "ok"; data: T }>;
const agentComplete = vi.fn<(provider: string, prompt: string, config: AgentConfigChoice[]) => Ok<string>>();
const agentCompletePrompt =
  vi.fn<(service: string, model: string, protocol: AiProtocol, prompt: string) => Ok<string>>();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      agentComplete: (...args: Parameters<typeof agentComplete>) => agentComplete(...args),
      agentCompletePrompt: (...args: Parameters<typeof agentCompletePrompt>) => agentCompletePrompt(...args),
    },
  };
});

import { useProject } from "@/platform/project";
import { NoAgentError, askCommitAgent, commitAgentReady, unfence } from "../agentRequest";

const setCommitSettings = (commit: object) => useProject.setState({ settings: { vcs: { commit } } });

beforeEach(() => {
  agentComplete.mockReset();
  agentComplete.mockResolvedValue({ status: "ok", data: "from the agent" });
  agentCompletePrompt.mockReset();
  agentCompletePrompt.mockResolvedValue({ status: "ok", data: "from the model" });
});

afterEach(() => useProject.setState({ settings: {} }));

describe("askCommitAgent", () => {
  it("asks the agent of the commit settings with its model and effort", async () => {
    setCommitSettings({ suggestAgent: "claude", suggestModel: "opus", suggestThinking: "high" });
    expect(commitAgentReady()).toBe(true);
    // The reply comes back as it was written: the caller knows its format.
    await expect(askCommitAgent("P")).resolves.toBe("from the agent");
    expect(agentComplete).toHaveBeenCalledExactlyOnceWith("claude", "P", [
      { id: "model", value: "opus" },
      { id: "thought_level", value: "high" },
    ]);
    expect(agentCompletePrompt).not.toHaveBeenCalled();
  });

  it("leaves the model and effort to the agent when none is chosen", async () => {
    setCommitSettings({ suggestAgent: "claude" });
    await askCommitAgent("P");
    expect(agentComplete).toHaveBeenCalledExactlyOnceWith("claude", "P", []);
  });

  it("asks a provider's model directly when the settings name one", async () => {
    setCommitSettings({ suggestAgent: "service:s1", suggestModel: "chatCompletions:qwen3:8b" });
    expect(commitAgentReady()).toBe(true);
    await expect(askCommitAgent("P")).resolves.toBe("from the model");
    expect(agentCompletePrompt).toHaveBeenCalledExactlyOnceWith("s1", "qwen3:8b", "chatCompletions", "P");
    expect(agentComplete).not.toHaveBeenCalled();
  });

  it("rejects with NoAgentError when no agent is chosen", async () => {
    setCommitSettings({ suggestAgent: "" });
    expect(commitAgentReady()).toBe(false);
    await expect(askCommitAgent("P")).rejects.toBeInstanceOf(NoAgentError);
    await expect(askCommitAgent("P")).rejects.toThrow("Choose an agent in the Commit settings.");
    expect(agentComplete).not.toHaveBeenCalled();
    expect(agentCompletePrompt).not.toHaveBeenCalled();
  });

  // v0.5.0 offers "Default", stored as no model, for a provider it does not know.
  it.each(["", "opus", "chatCompletions:", "smoke:qwen3:8b"])(
    "asks to choose a model when the provider's is %j, and sends nothing",
    async (suggestModel) => {
      setCommitSettings({ suggestAgent: "service:s1", suggestModel });
      await expect(askCommitAgent("P")).rejects.toThrow("Choose a model in the Commit settings.");
      expect(agentCompletePrompt).not.toHaveBeenCalled();
      expect(agentComplete).not.toHaveBeenCalled();
    },
  );

  it("does not take upstream's own agent setting for a choice", async () => {
    setCommitSettings({ agent: "service:s1", agentModel: "chatCompletions:qwen3:8b" });
    expect(commitAgentReady()).toBe(false);
    await expect(askCommitAgent("P")).rejects.toBeInstanceOf(NoAgentError);
  });

  it("explains a failed request and keeps its cause", async () => {
    setCommitSettings({ suggestAgent: "service:s1", suggestModel: "chatCompletions:qwen3:8b" });
    const cause = new Error("HTTP 429");
    agentCompletePrompt.mockRejectedValue(cause);
    const failed = await askCommitAgent("P").catch((e: unknown) => e as Error);
    expect(failed).toMatchObject({
      message: "The provider's usage limit was reached (HTTP 429). Try again later.",
      cause,
    });
    expect(failed).not.toBeInstanceOf(NoAgentError);
  });
});

describe("unfence", () => {
  it("removes one fence around the whole text, and nothing else", () => {
    expect(unfence("plain")).toBe("plain");
    expect(unfence('```json\n{"a": 1}\n```')).toBe('{"a": 1}');
    expect(unfence("```\na\n```\n```")).toBe("a\n```");
    expect(unfence("```\na\n``` and more")).toBeUndefined();
    expect(unfence("```\n```")).toBeUndefined();
  });
});
