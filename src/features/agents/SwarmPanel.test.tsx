import { afterEach, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentProvider, AgentSwarm, AgentTask } from "@/bindings";
import { useContextMenuStore } from "@/ui";
import { useAgents } from "./store";
import { resetSwarms, useSwarms } from "./swarm";
import { SwarmEditor } from "./SwarmPanel";

const provider = (id: string) => ({ id, name: id, installed: true, config: [] }) as unknown as AgentProvider;

afterEach(() => {
  resetSwarms();
  useAgents.setState({ tasks: new Map(), providers: [], disabledProviders: [] });
  useContextMenuStore.setState({ menu: null });
});

// Fork: agents disabled in Manage Agents are offered nowhere.
it("does not offer a disabled agent in Switch Agent", async () => {
  const swarm = {
    id: "s1",
    title: "Lexer",
    coordinator: "c",
    projectRoot: null,
    state: "running",
    createdMs: 0,
    head: 0,
    members: [{ name: "api", task: "a", provider: "claude" }],
  } as AgentSwarm;
  useSwarms.setState({ swarms: new Map([["s1", swarm]]), posts: new Map([["s1", []]]) });
  useAgents.setState({
    tasks: new Map([["a", { id: "a", status: "ready", provider: "claude", config: [] } as unknown as AgentTask]]),
    providers: [provider("claude"), provider("codex"), provider("gemini")],
    disabledProviders: ["gemini"],
  });
  render(<SwarmEditor input={{ kind: "swarm", key: "swarm:s1", data: { swarmId: "s1" } }} />);
  fireEvent.click(screen.getByRole("tab", { name: /Members/ }));
  fireEvent.click(screen.getByRole("button", { name: "More Actions" }));

  await waitFor(() => expect(useContextMenuStore.getState().menu).not.toBeNull());
  const item = useContextMenuStore.getState().menu!.items.find((i) => "id" in i && i.id === "switch-agent");
  expect(item && "submenu" in item ? item.submenu!.map((i) => "id" in i && i.id) : []).toEqual(["agent:codex"]);
});
