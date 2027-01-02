// Fork: the review order of a comparison loads on the first press of its button, not with the Compare tab.
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ loaded: [] as string[] }));
vi.mock("../reviewOrder/request", (original) => {
  mocks.loaded.push("request");
  return original();
});
vi.mock("../reviewOrder/model", (original) => {
  mocks.loaded.push("model");
  return original();
});
vi.mock("../reviewOrder/ReviewOrderList", (original) => {
  mocks.loaded.push("list");
  return original();
});

it("does not load the review order with the Compare tab", async () => {
  await import("../compareTool");
  expect(mocks.loaded).toEqual([]);
});

it("loads the model and the request on the first press", async () => {
  const { toggleReviewOrder, useCompareTool } = await import("../compareTool");
  useCompareTool.getState().show({ rev: "a", label: "a" }, { rev: "b", label: "b" }, undefined, undefined, "/p");
  const { activeId } = useCompareTool.getState();
  useCompareTool.setState({
    results: { [activeId!]: { repositories: [], skippedPaths: [] } },
    files: [{ path: "a.ts", kind: "modified", oldPath: null, root: "/p", revision: "a" }],
  });
  await toggleReviewOrder();
  expect(mocks.loaded).toContain("request");
});
