import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { undo } from "@codemirror/commands";
import { forEachDiagnostic } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createElement } from "react";
import type { Diagnostic, TextEdit } from "@/bindings";
import { scrollbarMarks } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { setInvokeRoute } from "@/platform/tauriCore";
import { optimizeSnapshotImports } from "@/editor/lsp/actions";
import { formatAsFile, snapshotImports } from "@/editor/lsp/format";
import { MergeEditor, mergeInput, mergeResultDiagnostics } from "../MergeEditor";
import { registerMergeActions } from "../mergeActions";
import { mergeImports } from "../mergeJavaImports";
import { mergeField, startMerge } from "../mergeModel";
import { useVcs } from "../store";

const agentMocks = vi.hoisted(() => ({
  loaded: false,
  broken: false,
  notify: vi.fn(),
  write: vi.fn(),
  confirm: vi.fn<() => Promise<boolean>>(),
}));
vi.mock("../agentMerge", async (original) => {
  agentMocks.loaded = true;
  const module = await original<typeof import("../agentMerge")>();
  return {
    ...module,
    // Stands for a chunk that fails to load: the editor finds nothing to call.
    get openConflicts() {
      if (agentMocks.broken) throw new Error("Failed to load the module");
      return module.openConflicts;
    },
  };
});
vi.mock("../dialogs", async (original) => ({
  ...(await original<typeof import("../dialogs")>()),
  confirmDialog: agentMocks.confirm,
}));
vi.mock("../ops", async (original) => ({
  ...(await original<typeof import("../ops")>()),
  writeFileText: agentMocks.write,
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: agentMocks.notify }),
}));

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const err = (kind: "unavailable" | "cancelled", message: string) =>
  Promise.resolve({ status: "error" as const, error: { kind, message, data: null } });
const at = (line: number, col: number) => ({ line, col });

function diag(
  line: number,
  startCol: number,
  endCol: number,
  message: string,
  severity: Diagnostic["severity"] = "error",
): Diagnostic {
  return {
    range: { start: at(line, startCol), end: at(line, endCol) },
    severity,
    message,
    source: "jdtls",
    server: "jdtls",
    code: null,
  };
}

function collectDiagnostics(view: EditorView) {
  const out: Array<{ from: number; to: number; severity: string; message: string }> = [];
  forEachDiagnostic(view.state, (d, from, to) => {
    out.push({ from, to, severity: d.severity, message: d.message });
  });
  return out;
}

describe("Optimize Imports in a Java merge result (#10879)", () => {
  beforeEach(() => setInvokeRoute(() => null));
  afterEach(() => {
    setInvokeRoute(null);
    vi.restoreAllMocks();
  });

  const resultView = (doc: string, java = true) =>
    new EditorView({
      state: EditorState.create({
        doc,
        extensions: [formatAsFile.of("/p/App.java"), mergeField, snapshotImports.of(mergeImports(java))],
      }),
    });

  it("keeps the server out, sorts and says why while a conflict is open", async () => {
    const file = (x: string) => `import b.B;\nimport a.A;\nclass App { int x = ${x}; }\n`;
    const start = startMerge(file("1"), file("0"), file("2"));
    const view = resultView(start.text);
    view.setState(
      EditorState.create({
        doc: start.text,
        extensions: [
          formatAsFile.of("/p/App.java"),
          mergeField.init(() => start.changes),
          snapshotImports.of(mergeImports(true)),
        ],
      }),
    );
    const request = vi.spyOn(commands, "lspSourceActionText");
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(request).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toMatch(/^import a\.A;\nimport b\.B;\nclass App/);
    view.destroy();
  });

  it("deduplicates Java imports when the language server returns no edits", async () => {
    const doc = [
      "package app;",
      "import java.util.List;",
      "import java.util.Map;",
      "import java.util.List;",
      "class App { broken( }",
      "",
    ].join("\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() => ok<TextEdit[]>([]));
    const view = resultView(doc);
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(view.state.doc.toString()).toBe(
      ["package app;", "import java.util.List;", "import java.util.Map;", "class App { broken( }", ""].join("\n"),
    );
    view.destroy();
  });

  it("deduplicates Java imports even when no language server is available", async () => {
    const doc = ["package app;", "import a.A;", "import a.A;", "class App {}", ""].join("\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() => err("unavailable", "No language server"));
    const view = resultView(doc);
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(view.state.doc.toString()).toBe(["package app;", "import a.A;", "class App {}", ""].join("\n"));
    view.destroy();
  });

  it("runs the server's organize imports and cleans up any duplicates left behind", async () => {
    const doc = ["import b.B;", "import a.A;", "import b.B;", "class App {}", ""].join("\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() =>
      ok<TextEdit[]>([
        {
          range: { start: at(0, 0), end: at(3, 0) },
          new_text: "import a.A;\nimport b.B;\nimport b.B;\n",
        },
      ]),
    );
    const view = resultView(doc);
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(view.state.doc.toString()).toBe(["import a.A;", "import b.B;", "class App {}", ""].join("\n"));
    view.destroy();
  });

  it("leaves duplicates alone where no clean-up is registered", async () => {
    const doc = ["import a.A;", "import a.A;", "class App {}", ""].join("\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() => ok<TextEdit[]>([]));
    const view = resultView(doc, false);
    await optimizeSnapshotImports(view, "/p/App.java");
    expect(view.state.doc.toString()).toBe(doc);
    view.destroy();
  });
});

describe("mergeResultDiagnostics (#10879)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setInvokeRoute(() => null);
  });
  afterEach(() => {
    vi.useRealTimers();
    setInvokeRoute(null);
    vi.restoreAllMocks();
  });

  it("pulls snapshot diagnostics after debounce and updates lint diagnostics and scrollbar marks", async () => {
    const doc = "class App {\n  Unknown x;\n}\n";
    const snap = vi
      .spyOn(commands, "lspSnapshotDiagnostics")
      .mockImplementation(() => ok([diag(1, 2, 9, "Unknown cannot be resolved to a type")]));
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: [mergeResultDiagnostics("/p/App.java", true, 50)] }),
    });

    expect(snap).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);

    expect(snap).toHaveBeenCalledWith("/p/App.java", doc, expect.anything());
    expect(collectDiagnostics(view)).toEqual([
      { from: 14, to: 21, severity: "error", message: "Unknown cannot be resolved to a type" },
    ]);
    expect(view.state.facet(scrollbarMarks)).toEqual([
      expect.objectContaining({ from: 14, to: 21, color: "var(--danger)" }),
    ]);
    view.destroy();
  });

  it("re-fetches diagnostics on edit and clears them once the error is fixed", async () => {
    const snap = vi
      .spyOn(commands, "lspSnapshotDiagnostics")
      .mockImplementationOnce(() => ok([diag(0, 0, 5, "Syntax error")]))
      .mockImplementationOnce(() => ok([]));
    const view = new EditorView({
      state: EditorState.create({ doc: "bad()\n", extensions: [mergeResultDiagnostics("/p/App.java", true, 50)] }),
    });

    await vi.advanceTimersByTimeAsync(50);
    expect(collectDiagnostics(view)).toHaveLength(1);

    view.dispatch({ changes: { from: 0, to: 5, insert: "class App {}" } });
    await vi.advanceTimersByTimeAsync(50);
    expect(snap).toHaveBeenCalledTimes(2);
    expect(collectDiagnostics(view)).toEqual([]);
    expect(view.state.facet(scrollbarMarks)).toEqual([]);
    view.destroy();
  });

  it("cancels in-flight snapshot diagnostics on edit or destroy and drops stale results", async () => {
    let resolveFirst!: (value: { status: "ok"; data: Diagnostic[] }) => void;
    vi.spyOn(commands, "lspSnapshotDiagnostics")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(() => ok([]));
    const cancel = vi.spyOn(commands, "cancelRequest").mockImplementation(() => Promise.resolve());

    const view = new EditorView({
      state: EditorState.create({ doc: "bad()\n", extensions: [mergeResultDiagnostics("/p/App.java", true, 50)] }),
    });
    await vi.advanceTimersByTimeAsync(50);

    // Edit while the first request is still in flight.
    view.dispatch({ changes: { from: 0, to: 5, insert: "good()" } });
    expect(cancel).toHaveBeenCalledTimes(1);

    // Resolving the stale first request must not apply its diagnostics.
    resolveFirst({ status: "ok", data: [diag(0, 0, 5, "Stale error")] });
    await Promise.resolve();
    expect(collectDiagnostics(view)).toEqual([]);

    await vi.advanceTimersByTimeAsync(50);
    expect(collectDiagnostics(view)).toEqual([]);
    view.destroy();
  });

  it("fails silently when no language server is available", async () => {
    vi.spyOn(commands, "lspSnapshotDiagnostics").mockImplementation(() => err("unavailable", "No language server"));
    const view = new EditorView({
      state: EditorState.create({
        doc: "class App {}\n",
        extensions: [mergeResultDiagnostics("/p/App.java", true, 50)],
      }),
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(collectDiagnostics(view)).toEqual([]);
    view.destroy();
  });
});

describe("Resolve Conflicts with Agent", () => {
  const FILE = "/repo/src/app.ts";
  const NAME = "Resolve Conflicts with Agent";
  const CANCEL = "Stop waiting for the agent's answer";
  const text = (a: string, b: string) => `${a}\nkeep\n${b}\n`;
  const reply = [
    '<resolved id="1000">\nagent a\n</resolved>',
    '<resolved id="2009">\nagent b\n</resolved>',
    "<summary>Took both changes.</summary>",
  ].join("\n");
  let dispose: () => void;
  let answers: ((reply: string) => void)[];
  let ask: MockInstance<typeof commands.agentComplete>;

  const settings = (suggestAgent: string, trusted = true) =>
    useProject.setState({
      project: { root: "/repo", name: "repo", isGit: true, trusted } as ReturnType<
        typeof useProject.getState
      >["project"],
      settings: { vcs: { commit: { suggestAgent } } },
    });

  beforeEach(() => {
    dispose = registerMergeActions();
    agentMocks.notify.mockClear();
    agentMocks.write.mockReset();
    agentMocks.confirm.mockReset();
    agentMocks.broken = false;
    answers = [];
    settings("claude");
    useVcs.setState({ root: "/repo", roots: ["/repo"], kinds: { "/repo": "git" } });
    provideEditorService({ closeInput: vi.fn(async () => true), openTabs: () => [] } as unknown as EditorService);
    vi.spyOn(commands, "vcsConflictVersions").mockImplementation(async () => ({
      status: "ok",
      data: {
        binary: false,
        base: text("a0", "b0"),
        ours: text("a1", "b1"),
        theirs: text("a2", "b2"),
        merged: null,
        sides: { operation: "merge", reversed: false, branch: "dev", otherBranch: "main", commit: "deadbeef" },
      },
    }));
    ask = vi
      .spyOn(commands, "agentComplete")
      .mockImplementation(() => new Promise((resolve) => answers.push((data) => resolve({ status: "ok", data }))));
  });

  afterEach(() => {
    cleanup();
    dispose();
    useProject.setState({ project: null, settings: {} });
    useVcs.setState({
      root: null,
      roots: [],
      kinds: {},
      operations: {},
      byPath: new Map(),
      statusLoaded: false,
      available: false,
    });
    provideEditorService(undefined);
    vi.restoreAllMocks();
  });

  const button = (name = NAME) => screen.getByRole("button", { name });
  const result = () =>
    EditorView.findFromDOM(screen.getByRole("region", { name: "Result" }).querySelector(".cm-editor") as HTMLElement)!;
  const doc = () => result().state.doc.toString();

  const open = async () => {
    const view = render(createElement(MergeEditor, { input: mergeInput(FILE) }));
    await screen.findByText("No changes, 2 conflicts");
    return view;
  };
  const press = async () => {
    fireEvent.click(button());
    await waitFor(() => expect(answers).toHaveLength(1));
  };
  const answer = async (value = reply) => {
    await act(async () => answers.shift()!(value));
  };

  it("puts the agent's resolutions in Result and leaves the file unsaved", async () => {
    const stage = vi.spyOn(commands, "vcsStage");
    await open();
    expect(agentMocks.loaded).toBe(false);
    await press();
    expect(agentMocks.loaded).toBe(true);
    const prompt = ask.mock.calls[0]![1];
    expect(prompt).toContain("File: src/app.ts");
    expect(prompt).not.toContain("/repo/");
    await answer();
    expect(doc()).toBe(text("agent a", "agent b"));
    const status = screen.getByText("The agent resolved 2 of 2 conflicts");
    expect(status).toHaveAttribute("data-tooltip", "Took both changes.");
    expect(agentMocks.write).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    expect(button()).toBeDisabled();
  });

  it("undoes the whole batch with one Undo", async () => {
    await open();
    await press();
    await answer();
    act(() => void undo(result()));
    expect(doc()).toBe(text("a0", "b0"));
    expect(screen.getByText("No changes, 2 conflicts")).toBeInTheDocument();
  });

  it("sends only the open conflicts and keeps what the user did meanwhile", async () => {
    await open();
    act(() => result().dispatch({ changes: { from: 0, to: 2, insert: "by hand" } }));
    await press();
    expect(ask.mock.calls[0]![1]).toContain('<conflict id="2009">\n');
    expect(ask.mock.calls[0]![1]).not.toContain('<conflict id="1000">\n');
    await answer('<resolved id="2009">\nagent b\n</resolved>');
    expect(doc()).toBe(text("by hand", "agent b"));
    expect(screen.getByText("The agent resolved 1 of 1 conflict")).toBeInTheDocument();
  });

  it("keeps a conflict edited while the agent worked", async () => {
    await open();
    await press();
    act(() => result().dispatch({ changes: { from: 0, to: 2, insert: "by hand" } }));
    await answer();
    expect(doc()).toBe(text("by hand", "agent b"));
    expect(screen.getByText("The agent resolved 1 of 2 conflicts")).toBeInTheDocument();
  });

  it("cancels: a late answer changes nothing", async () => {
    await open();
    await press();
    expect(button(CANCEL)).toHaveTextContent("Cancel");
    fireEvent.click(button(CANCEL));
    expect(button()).toBeEnabled();
    await answer();
    expect(doc()).toBe(text("a0", "b0"));
    expect(agentMocks.notify).not.toHaveBeenCalled();
  });

  it("drops the answer after Reload from Disk", async () => {
    await open();
    await press();
    act(() => button(CANCEL).focus());
    await act(async () => void (await executeAction("merge.reload")));
    await waitFor(() => expect(button()).toBeEnabled());
    await answer();
    expect(doc()).toBe(text("a0", "b0"));
  });

  it("drops the answer of a closed editor", async () => {
    const view = await open();
    await press();
    view.unmount();
    await answer();
    expect(agentMocks.notify).not.toHaveBeenCalled();
  });

  it("offers the settings when no agent is chosen", async () => {
    settings("");
    await open();
    fireEvent.click(button());
    expect(ask).not.toHaveBeenCalled();
    expect(agentMocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ actions: [expect.objectContaining({ label: "Open Settings" })] }),
    );
  });

  it("reports a reply it cannot use and changes nothing", async () => {
    await open();
    await press();
    await answer('<resolved id="1">\nagent a\n</resolved>\n<resolved id="2">\nagent b\n</resolved>');
    expect(doc()).toBe(text("a0", "b0"));
    expect(agentMocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", body: "The agent reply named a conflict that was not sent" }),
    );
    expect(button()).toBeEnabled();
  });

  /** Opens the dialog of `name` while the agent works, then lets the answer arrive under it. */
  const answerUnderDialog = async (name: string) => {
    let confirm!: (ok: boolean) => void;
    agentMocks.confirm.mockImplementation(() => new Promise((resolve) => (confirm = resolve)));
    await press();
    await act(async () => void fireEvent.click(button(name)));
    expect(agentMocks.confirm).toHaveBeenCalledTimes(1);
    await answer();
    return async (ok: boolean) => act(async () => confirm(ok));
  };

  it("saves what Apply asked about when the answer arrives under its question", async () => {
    const stage = vi.spyOn(commands, "vcsStage").mockResolvedValue({ status: "ok", data: null });
    await open();
    const confirm = await answerUnderDialog("Apply");
    expect(doc()).toBe(text("a0", "b0"));
    await confirm(true);
    await waitFor(() => expect(stage).toHaveBeenCalled());
    expect(agentMocks.write).toHaveBeenCalledWith(FILE, text("a0", "b0"), { save: true, exact: true });
  });

  it.each(["Accept Yours", "Accept Theirs", "Cancel"])("drops the request before %s asks", async (name) => {
    await open();
    act(() => result().dispatch({ changes: { from: 5, insert: "mine" } }));
    const before = doc();
    const confirm = await answerUnderDialog(name);
    expect(doc()).toBe(before);
    await confirm(false);
    expect(doc()).toBe(before);
    expect(button()).toBeEnabled();
  });

  const STOPPED = "Stopped waiting for the agent's answer";

  it.each(["Apply", "Cancel"])("says the request was dropped after no to %s", async (name) => {
    await open();
    act(() => result().dispatch({ changes: { from: 5, insert: "mine" } }));
    const confirm = await answerUnderDialog(name);
    await confirm(false);
    expect(screen.getByText(STOPPED)).toBeInTheDocument();
  });

  it("says nothing about a request when none was running", async () => {
    agentMocks.confirm.mockResolvedValue(false);
    await open();
    await act(async () => void fireEvent.click(button("Apply")));
    expect(agentMocks.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(STOPPED)).toBeNull();
  });

  it("says so when every open conflict was changed by hand", async () => {
    await open();
    act(() =>
      result().dispatch({
        changes: [
          { from: 0, insert: "x" },
          { from: text("a0", "b0").indexOf("b0"), insert: "y" },
        ],
      }),
    );
    fireEvent.click(button());
    expect(
      await screen.findByText("Nothing to ask the agent: the open conflicts were changed by hand"),
    ).toBeInTheDocument();
    expect(ask).not.toHaveBeenCalled();
    expect(button()).toBeEnabled();
  });

  it("tells why a request failed and works again", async () => {
    ask.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "claude refused to answer.", data: null },
    });
    await open();
    fireEvent.click(button());
    await waitFor(() =>
      expect(agentMocks.notify).toHaveBeenCalledWith(
        expect.objectContaining({ level: "error", body: "claude refused to answer." }),
      ),
    );
    expect(button()).toBeEnabled();
    await press();
  });

  it("tells why the module did not load and works again", async () => {
    agentMocks.broken = true;
    await open();
    fireEvent.click(button());
    await waitFor(() =>
      expect(agentMocks.notify).toHaveBeenCalledWith(
        expect.objectContaining({ level: "error", body: "Failed to load the module" }),
      ),
    );
    expect(ask).not.toHaveBeenCalled();
    agentMocks.broken = false;
    expect(button()).toBeEnabled();
    await press();
  });

  describe("keyboard focus", () => {
    const ask1 = async () => {
      button().focus();
      await press();
    };

    it("waits on Cancel and moves to Result with the answer, so Undo works", async () => {
      await open();
      await ask1();
      expect(document.activeElement).toBe(button(CANCEL));
      await answer();
      expect(document.activeElement).toBe(result().contentDOM);
      act(() => void fireEvent.keyDown(document.activeElement!, { key: "z", code: "KeyZ", ctrlKey: true }));
      expect(doc()).toBe(text("a0", "b0"));
    });

    it("goes back to the agent button after a stop", async () => {
      await open();
      await ask1();
      await act(async () => void fireEvent.click(button(CANCEL)));
      expect(document.activeElement).toBe(button());
    });

    it.each([
      ["an answer without resolutions", "I cannot tell."],
      ["a reply it cannot use", '<resolved id="7">\nx\n</resolved>'],
    ])("goes back to the agent button after %s", async (_, value) => {
      await open();
      await ask1();
      await answer(value);
      expect(document.activeElement).toBe(button());
    });

    it("is not lost when the conflict is resolved on disk during the wait", async () => {
      provideEditorService({ closeInput: vi.fn(), openTabs: () => [] } as unknown as EditorService);
      await open();
      act(() => result().dispatch({ changes: { from: 5, insert: "mine" } }));
      await ask1();
      act(() => {
        useVcs.setState({ operations: {}, statusLoaded: true, available: true, byPath: new Map() });
      });
      await screen.findByText("This file no longer has merge conflicts.");
      // The button is disabled there and cannot take it.
      expect(document.activeElement).toBe(result().contentDOM);
    });

    it("stays where the user moved it", async () => {
      await open();
      await ask1();
      const elsewhere = button("Apply");
      act(() => elsewhere.focus());
      await answer();
      expect(doc()).toBe(text("agent a", "agent b"));
      expect(document.activeElement).toBe(elsewhere);
    });
  });

  it("comes back idle after the tab was left", async () => {
    const view = await open();
    await press();
    view.unmount();
    await open();
    expect(screen.queryByRole("button", { name: CANCEL })).toBeNull();
    expect(button()).toBeEnabled();
    await answer();
    expect(doc()).toBe(text("a0", "b0"));
  });

  it("is disabled without open conflicts and in an untrusted project", async () => {
    settings("claude", false);
    await open();
    expect(button("Trust the project to resolve conflicts with the agent.")).toBeDisabled();
    act(() => settings("claude"));
    expect(button()).toBeEnabled();
    await press();
    await answer();
    expect(button()).toBeDisabled();
  });
});
