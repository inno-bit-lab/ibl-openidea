// Fork: the graph of all threads loads when its tab is first shown, not with the Debug window.
import { expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("../parallel/ParallelStacks", (original) => {
  loaded.push("ParallelStacks");
  return original<typeof import("../parallel/ParallelStacks")>();
});
vi.mock("../parallel/model", (original) => {
  loaded.push("model");
  return original<typeof import("../parallel/model")>();
});

import { useContributions } from "@/workbench/contributions";
import { activate } from "../index";

it("is not loaded by the start, nor by the Debug window", async () => {
  const deactivate = activate();
  expect(useContributions.getState().toolWindows.has("debug")).toBe(true);
  await import("../ui/DebugToolWindow");
  expect(loaded).toEqual([]);
  deactivate();
});
