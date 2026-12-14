import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Remote, RemoteEdit } from "@/bindings";

const mocks = vi.hoisted(() => ({
  edits: [] as Array<{ repo: string | null; edit: RemoteEdit }>,
  remotes: {} as Record<string, Promise<Remote[]> | Remote[]>,
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsRemotes: async (repo: string | null) => ok(await (mocks.remotes[repo ?? ""] ?? [])),
      vcsEditRemote: (repo: string | null, edit: RemoteEdit) => {
        mocks.edits.push({ repo, edit });
        return ok(null);
      },
      vcsBranches: () => ok([]),
    },
  };
});

import { VcsDialogHost } from "../dialogs";
import { showManageRemotes } from "../gitMenuDialogs";
import { useVcs } from "../store";

const remote = (name: string, url: string): Remote => ({ name, url });

beforeEach(() => {
  mocks.edits = [];
  mocks.remotes = {
    "/p/a": [remote("origin", "git@example.com:a.git")],
    "/p/b": [remote("upstream", "git@example.com:b.git"), remote("fork", "git@example.com:me/b.git")],
  };
  useVcs.setState({ root: "/p", roots: ["/p/a", "/p/b"], repo: "/p/a", available: false });
});

// The dialog host outlives a test's render: close Git Remotes so the next test starts with none.
afterEach(() => {
  for (const ok of screen.queryAllByRole("button", { name: "OK" })) fireEvent.click(ok);
});

const pick = async (combo: string, option: string) => {
  fireEvent.click(screen.getByRole("button", { name: combo }));
  // Fork: a repository option also shows its path, so its accessible name starts with the repository's name.
  const name = combo === "Repository" ? new RegExp(`^${option}\\b`) : option;
  fireEvent.click(await screen.findByRole("option", { name }));
};

const addRemote = async (name: string, url: string) => {
  fireEvent.click(screen.getByRole("button", { name: "Add Remote…" }));
  fireEvent.change(await screen.findByLabelText("Name"), { target: { value: name } });
  fireEvent.change(screen.getByLabelText("URL"), { target: { value: url } });
  // The Define Remote dialog opens over Git Remotes: its OK is the last one.
  fireEvent.click(screen.getAllByRole("button", { name: "OK" }).at(-1)!);
};

const remotes = () => screen.getAllByRole("row").filter((row) => row.hasAttribute("aria-selected"));
const remoteText = () => remotes().map((row) => row.textContent);

it("offers no repository choice when the project has one repository", async () => {
  useVcs.setState({ roots: ["/p"], repo: null });
  mocks.remotes = { "": [remote("origin", "git@example.com:p.git")] };
  render(<VcsDialogHost />);
  await act(() => showManageRemotes());
  expect(await screen.findByText("git@example.com:p.git")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Repository" })).toBeNull();

  await addRemote("mirror", "git@example.com:mirror.git");
  await waitFor(() =>
    expect(mocks.edits).toEqual([
      { repo: null, edit: { op: "add", name: "mirror", url: "git@example.com:mirror.git" } },
    ]),
  );
});

// Fork (kept on upstream's table in stage 2): Git Remotes lists every repository's remotes at once, one
// group per repository, instead of upstream's one repository at a time behind a picker (#4373).
it("fork: lists every repository's remotes, grouped, and adds a remote to the clicked repository", async () => {
  render(<VcsDialogHost />);
  await act(() => showManageRemotes());
  await waitFor(() =>
    expect(remoteText()).toEqual([
      "origingit@example.com:a.git",
      "upstreamgit@example.com:b.git",
      "forkgit@example.com:me/b.git",
    ]),
  );
  expect(screen.getByRole("group", { name: "a" })).toBeInTheDocument();
  expect(screen.getByRole("group", { name: "b" })).toBeInTheDocument();
  // The first remote of the selected repository is selected.
  expect(screen.getByRole("row", { name: /origin/ })).toHaveAttribute("aria-selected", "true");

  // A repository's header chooses where Add Remote… goes; "origin" exists only in a, so the name is free in b.
  fireEvent.click(within(screen.getByRole("group", { name: "b" })).getByRole("button", { name: "b" }));
  await addRemote("origin", "git@example.com:b.git");
  await waitFor(() =>
    expect(mocks.edits).toEqual([{ repo: "/p/b", edit: { op: "add", name: "origin", url: "git@example.com:b.git" } }]),
  );
  // Choosing in the dialog doesn't change the selected repository elsewhere.
  expect(useVcs.getState().repo).toBe("/p/a");
});

it("fork: Define Remote picks the repository a new remote is added to", async () => {
  render(<VcsDialogHost />);
  await act(() => showManageRemotes());
  await waitFor(() => expect(remotes()).toHaveLength(3));
  fireEvent.click(screen.getByRole("button", { name: "Add Remote…" }));
  const define = await screen.findByRole("dialog", { name: "Define Remote" });
  expect(within(define).getByRole("button", { name: "Repository" })).toHaveTextContent("a");
  await pick("Repository", "b");
  fireEvent.change(within(define).getByLabelText("Name"), { target: { value: "mirror" } });
  fireEvent.change(within(define).getByLabelText("URL"), { target: { value: "git@example.com:mirror.git" } });
  fireEvent.click(within(define).getByRole("button", { name: "OK" }));
  await waitFor(() =>
    expect(mocks.edits).toEqual([
      { repo: "/p/b", edit: { op: "add", name: "mirror", url: "git@example.com:mirror.git" } },
    ]),
  );
});
