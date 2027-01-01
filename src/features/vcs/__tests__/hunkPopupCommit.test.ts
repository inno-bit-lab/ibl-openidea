// Fork: the commit field of the hunk popup. Suggest, in the Commit view, is the only entry that writes a
// commit message, and a commit refused in Restricted Mode says why.
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { FileStatus, LineHunk } from "@/bindings";

const git = vi.hoisted(() => ({ fileMode: vi.fn(), commit: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
  return {
    ...real,
    isTauri: () => false,
    commands: {
      ...real.commands,
      vcsConfigGet: () => ok("configured"),
      vcsFileAt: () => ok("one\ntwo\n"),
      vcsFileMode: git.fileMode,
      fsReadText: () => ok("ONE\ntwo\n"),
      vcsDiffHunks: async () => [modified],
      vcsCommit: git.commit,
    },
  };
});
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  refreshNow: async () => {},
}));

import { registerActions } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { useCommit } from "../commitStore";
import { changeMarkers, editorHunks, setHunksEffect, showHunkPopup } from "../gutter";
import { installHunkPopup } from "../HunkPopup";
import { useVcs } from "../store";

const FILE = "/p/a.txt";
const RESTRICTED = "Project is in Restricted Mode. Trust the project to enable execution.";
const modified: LineHunk = { kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "one\n" };
const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
const refused = () => Promise.resolve({ status: "error", error: { kind: "unavailable", message: RESTRICTED } });
const notify = vi.fn();
let cleanup: (() => void) | undefined;

beforeEach(() => {
  localStorage.clear();
  notify.mockClear();
  git.fileMode.mockReset().mockImplementation(() => ok("100644"));
  git.commit.mockReset().mockImplementation(() => ok("c1"));
  provideNotificationService({ notify } as never);
  const status = { path: FILE, relPath: "a.txt", staged: null, unstaged: "modified" } as FileStatus;
  useVcs.setState({
    available: true,
    statusLoaded: true,
    error: null,
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    kinds: { "/p": "git" },
    status: [status],
    byPath: new Map([[FILE, status]]),
    operations: {},
    heads: {},
  });
  useCommit.setState({ message: "", amend: false, checks: new Map(), operation: null, signOff: false, runHooks: true });
});
afterEach(() => act(() => cleanup?.()));

async function open(trusted: boolean) {
  useProject.setState({ settings: null, project: { root: "/p", trusted } as never });
  const uninstall = installHunkPopup();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "ONE\ntwo\n",
      extensions: changeMarkers({ path: FILE } as Parameters<typeof changeMarkers>[0]),
    }),
  });
  cleanup = () => {
    uninstall();
    view.destroy();
  };
  view.dispatch({ effects: setHunksEffect.of([modified]) });
  await act(async () => showHunkPopup(view, editorHunks(view.state)[0]!, FILE));
}

async function commit(message: string) {
  fireEvent.change(await screen.findByRole("textbox", { name: "Commit message" }), { target: { value: message } });
  fireEvent.click(screen.getByRole("button", { name: "Commit this change" }));
}

it("has no Generate Commit Message with Agent button, even with upstream's setting on", async () => {
  const dispose = registerActions([
    { id: "agents.generateCommitMessage", title: "Generate Commit Message with Agent", run: () => {} },
  ]);
  setContext("commitAgentButton", true);
  try {
    await open(true);
    expect(await screen.findByRole("textbox", { name: "Commit message" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Commit this change" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Generate Commit Message/ })).toBeNull();
  } finally {
    clearContext("commitAgentButton");
    dispose();
  }
});

it("commits with the sign-off and hooks options of the Commit view", async () => {
  useCommit.setState({ signOff: true, runHooks: false });
  await open(true);
  await commit("Rename one");
  await waitFor(() => expect(git.commit).toHaveBeenCalledOnce());
  const [root, message, options] = git.commit.mock.calls[0]!;
  expect([root, message]).toEqual(["/p", "Rename one"]);
  expect(options).toMatchObject({ amend: false, signOff: true, runHooks: false });
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "Commit message" })).toBeNull());
});

it("says why a commit is refused in Restricted Mode, and keeps the message", async () => {
  git.fileMode.mockImplementation(refused);
  git.commit.mockImplementation(refused);
  await open(false);
  await commit("Rename one");
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: RESTRICTED })),
  );
  expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveValue("Rename one");
});

it("offers no commit of a file whose type in HEAD could not be read in a trusted project", async () => {
  git.fileMode.mockImplementation(refused);
  await open(true);
  expect(await screen.findByRole("button", { name: "Close" })).toBeInTheDocument();
  expect(screen.queryByRole("textbox", { name: "Commit message" })).toBeNull();
});
