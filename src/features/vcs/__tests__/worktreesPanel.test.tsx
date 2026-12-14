import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const { list, removeWorktree, confirm } = vi.hoisted(() => ({
  list: vi.fn(),
  removeWorktree: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("../dialogs", async (original) => ({
  ...(await original<typeof import("../dialogs")>()),
  confirmDialog: confirm,
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsWorktrees: list,
      vcsRemoveWorktree: removeWorktree,
      vcsBranches: async () => ({ status: "ok", data: [] }),
      vcsBranchInfo: async () => ({ status: "ok", data: null }),
    },
  };
});

import { VcsDialogHost } from "../dialogs";
import { WorktreesPanel } from "../gitMenuDialogs";
import { useVcs } from "../store";
import { useProject } from "@/platform/project";

const worktrees = [
  { path: "/work/app", branch: "main", head: "12345678", main: true, locked: false, prunable: false },
  { path: "/work/app-feature", branch: "feature", head: "12345678", main: false, locked: false, prunable: false },
];

beforeEach(() => {
  useProject.setState({ project: { root: "/work/app-feature" } as never });
  list.mockReset().mockResolvedValue({ status: "ok", data: worktrees });
  useVcs.setState({ root: "/work/app-feature", roots: ["/work/app-feature"], repo: null });
});

it("marks the linked project root current when its main worktree is also listed", async () => {
  render(<WorktreesPanel />);
  expect(await screen.findByText("current /work/app-feature")).toBeInTheDocument();
  expect(screen.getByText("main /work/app")).toBeInTheDocument();
});

it("marks both opened roots current while grouping their repository once", async () => {
  useVcs.setState({ roots: ["/work/app-feature", "/work/app"] });
  render(<WorktreesPanel />);
  expect(await screen.findByText("current /work/app-feature")).toBeInTheDocument();
  expect(screen.getByText("current /work/app")).toBeInTheDocument();
  expect(screen.getAllByRole("treeitem")).toHaveLength(3);
});

it.each(["/work/app-feature", "/work/app-feature/src"])(
  "disables removal of the worktree containing project %s",
  async (root) => {
    useProject.setState({ project: { root } as never });
    render(<WorktreesPanel />);
    fireEvent.mouseDown(await screen.findByText("feature"));
    const remove = screen.getByRole("button", { name: "Remove Worktree" });
    expect(remove).toBeDisabled();
    expect(remove).toHaveAttribute("data-tooltip", "Cannot remove a worktree containing the open project.");
  },
);

it.each(["/work", "/work/app-feature-sibling"])(
  "allows removal when project %s is outside the worktree",
  async (root) => {
    useProject.setState({ project: { root } as never });
    render(<WorktreesPanel />);
    fireEvent.mouseDown(await screen.findByText("feature"));
    expect(screen.getByRole("button", { name: "Remove Worktree" })).toBeEnabled();
  },
);

it("keeps the main worktree protected", async () => {
  useProject.setState({ project: { root: "/work" } as never });
  render(<WorktreesPanel />);
  fireEvent.mouseDown(await screen.findByText("main"));
  expect(screen.getByRole("button", { name: "Remove Worktree" })).toBeDisabled();
});

describe("repository picker", () => {
  const lib = [
    { path: "/other/lib", branch: "trunk", head: "abcdef12", main: true, locked: false, prunable: false },
    { path: "/other/lib-fix", branch: "fix", head: "abcdef12", main: false, locked: false, prunable: false },
  ];

  beforeEach(() => {
    useProject.setState({ project: { root: "/work/app" } as never });
    list.mockImplementation(async (root: string) => ({ status: "ok", data: root === "/other/lib" ? lib : worktrees }));
    removeWorktree.mockReset().mockResolvedValue({ status: "ok", data: null });
    confirm.mockReset().mockResolvedValue(true);
    useVcs.setState({ root: "/work/app", roots: ["/work/app", "/other/lib"], repo: "/other/lib", available: false });
  });

  const pick = async (option: RegExp) => {
    fireEvent.click(screen.getByLabelText("Repository"));
    fireEvent.click(await screen.findByRole("option", { name: option }));
  };

  it("is hidden in a single-repository project", async () => {
    useVcs.setState({ roots: ["/work/app"], repo: null });
    render(<WorktreesPanel />);
    await screen.findByText("feature");
    expect(screen.queryByLabelText("Repository")).not.toBeInTheDocument();
  });

  it("shows the selected repository's worktrees first", async () => {
    render(<WorktreesPanel />);
    expect(await screen.findByText("fix")).toBeInTheDocument();
    expect(screen.getByLabelText("Repository")).toHaveTextContent("lib");
    expect(screen.queryByText("feature")).not.toBeInTheDocument();
    expect(screen.getAllByRole("treeitem")).toHaveLength(3);
  });

  it("switches the selected repository, and All shows every repository", async () => {
    render(<WorktreesPanel />);
    await screen.findByText("fix");
    await pick(/^app/);
    expect(await screen.findByText("feature")).toBeInTheDocument();
    expect(screen.queryByText("fix")).not.toBeInTheDocument();
    expect(useVcs.getState().repo).toBe("/work/app");
    await pick(/^All/);
    expect(await screen.findByText("fix")).toBeInTheDocument();
    expect(screen.getByText("feature")).toBeInTheDocument();
    expect(screen.getAllByRole("treeitem")).toHaveLength(6);
    expect(useVcs.getState().repo).toBe("/work/app");
  });

  it("finds a linked worktree root's repository", async () => {
    useVcs.setState({ roots: ["/work/app-feature", "/other/lib"], repo: "/work/app-feature" });
    render(<WorktreesPanel />);
    expect(await screen.findByText("feature")).toBeInTheDocument();
    expect(screen.queryByText("fix")).not.toBeInTheDocument();
  });

  it("removes and creates worktrees in the picked repository", async () => {
    useVcs.setState({ repo: "/work/app" });
    render(
      <>
        <VcsDialogHost />
        <WorktreesPanel />
      </>,
    );
    fireEvent.mouseDown(await screen.findByText("feature"));
    await pick(/^lib/);
    // The selection of the repository no longer shown is dropped.
    expect(screen.getByRole("button", { name: "Remove Worktree" })).toBeDisabled();
    fireEvent.mouseDown(await screen.findByText("fix"));
    fireEvent.click(screen.getByRole("button", { name: "Remove Worktree" }));
    await waitFor(() => expect(removeWorktree).toHaveBeenCalledWith("/other/lib", "/other/lib-fix", false));

    fireEvent.click(screen.getByRole("button", { name: "New Worktree…" }));
    const dialog = await screen.findByRole("dialog", { name: "New Worktree" });
    expect(within(dialog).getByLabelText("Repository")).toHaveTextContent("lib");
  });
});
