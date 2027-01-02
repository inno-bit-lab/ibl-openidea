// Fork: a comparison is named and opened without its editor, which loads on first use (with the Git log's panes).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditorInput } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({ loaded: false, openInput: vi.fn() }));
vi.mock("../CompareBranches", (original) => {
  mocks.loaded = true;
  return original<typeof import("../CompareBranches")>();
});
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ openInput: mocks.openInput }),
}));

import { executeAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { useContributions } from "@/workbench/contributions";
import { BRANCH_COMPARISON_KIND, COMPARE_BRANCHES_KIND, compareBranchesInput } from "../compareBranchesKind";
import { activate } from "../index";
import { useVcs } from "../store";

let deactivate: () => void;
beforeEach(() => {
  deactivate = activate();
  setContext("vcsAvailable", true);
  useVcs.setState({ root: "/p", roots: ["/p"], repo: "/p", heads: { "/p": { head: "main" } } as never });
});
afterEach(() => {
  clearContext("vcsAvailable");
  deactivate();
});

it("names a comparison's tab before its editor is loaded", () => {
  const { editorKinds } = useContributions.getState();
  const title = (input: EditorInput) => editorKinds.get(input.kind)!.title(input);
  expect(title(compareBranchesInput("topic", "main", "/p"))).toBe("Compare: topic and main");
  // Upstream's tab, restored from an earlier session.
  const data = { branch: { name: "topic", rev: "a" }, current: { name: "main", rev: "b" }, repositories: ["/p"] };
  expect(title({ kind: BRANCH_COMPARISON_KIND, key: "k", data })).toBe("Compare main with topic");
  expect(editorKinds.get(COMPARE_BRANCHES_KIND)!.icon!(compareBranchesInput("topic", "main", "/p"))).toBe("branch");
  expect(mocks.loaded).toBe(false);
});

it("opens one and the same tab when asked twice while the editor loads", async () => {
  const target = { name: "topic", rev: "refs/heads/topic", repositories: ["/p"] };
  void executeAction("vcs.log.compareBranches", target);
  void executeAction("vcs.log.compareBranches", target);
  expect(mocks.openInput).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(mocks.openInput).toHaveBeenCalledTimes(2), 5000);
  const [first, second] = mocks.openInput.mock.calls.map(([input]) => input as EditorInput);
  // The editor area activates a tab that has the key already.
  expect(first).toMatchObject({
    kind: COMPARE_BRANCHES_KIND,
    data: {
      branch: "topic",
      current: "main",
      repo: "/p",
      revs: { branch: "refs/heads/topic", current: "refs/heads/main" },
    },
  });
  expect(second!.key).toBe(first!.key);
});
