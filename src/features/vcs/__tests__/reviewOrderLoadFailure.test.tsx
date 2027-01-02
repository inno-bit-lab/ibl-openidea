// Fork: the list of the review order is a chunk of its own, which may fail to load.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ review: vi.fn() }));
vi.mock("../reviewOrder/request", () => ({ requestReviewOrder: mocks.review }));
vi.mock("../reviewOrder/ReviewOrderList", () => {
  throw new Error("chunk");
});
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const files = [{ path: "a.ts", kind: "modified", oldPath: null }];
  return {
    ...real,
    commands: { ...real.commands, vcsDiffWithWorktree: async () => ({ status: "ok", data: files }) },
  };
});

import { useProject } from "@/platform/project";
import { CompareToolWindow, useCompareTool } from "../compareTool";
import { useVcs } from "../store";

afterEach(() => {
  cleanup();
  useCompareTool.getState().close();
  useProject.setState({ project: null });
});

it("shows the error and leaves the tree when the list cannot be loaded", async () => {
  useProject.setState({ project: { root: "/p", name: "p" } as never });
  useVcs.setState({ available: true, root: "/p", roots: ["/p"], repo: "/p", kinds: {} });
  useCompareTool.getState().show({ rev: "main", label: "main" }, null);
  render(<CompareToolWindow />);
  const button = await screen.findByRole("button", { name: "Order by Risk with Agent" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(screen.getByRole("tree")).toBeVisible();
  // Before the agent is asked: nothing is paid for an order that cannot be shown.
  expect(mocks.review).not.toHaveBeenCalled();
});
