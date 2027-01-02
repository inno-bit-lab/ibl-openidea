import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useProject } from "@/platform/project";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const adapterData = vi.hoisted(() => ({
  /** Value of a `library` variable the adapter computes asynchronously; null leaves it out. */
  library: null as string | null,
  scopes: vi.fn(),
  memoryClasses: vi.fn(),
  /** Value the adapter answers a watch with. */
  watch: "Collecting data…",
  /** Adds a `rows` list whose children are debugpy's groups and items. */
  rows: false,
}));

/** Parallel Stacks answers; null leaves the real command. */
const stackData = vi.hoisted(() => ({
  threads: null as { id: number; name: string }[] | null,
  /** A thread whose stack cannot be read. */
  unreadable: null as number | null,
  /** The method a thread is stopped in; `Program.Main` unless set. */
  method: {} as Record<number, string>,
  /** How many frames a thread's stack has; one unless set. */
  depth: {} as Record<number, number>,
  /** Holds back the stacks asked for while it is set. */
  gate: null as Promise<void> | null,
  /** Stacks asked for while held back. */
  held: 0,
}));

const debugEvaluateIn = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => ({
    status: "ok" as const,
    data: { name: "result", value: "4", typeName: "int" as string | null, variablesReference: 0, evaluateName: null },
  })),
);

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      debugJvmMemoryClasses: () => {
        adapterData.memoryClasses();
        return ok({ status: "unavailable", reason: { kind: "programExited" } });
      },
      debugEvaluateIn,
      debugThreads: (id: number) => (stackData.threads ? ok(stackData.threads) : real.commands.debugThreads(id)),
      debugStackTrace: (id: number, threadId: number) => {
        if (!stackData.threads) return real.commands.debugStackTrace(id, threadId);
        const name = stackData.method[threadId] ?? "Program.Main";
        const frame = { name, path: "/p/app/Program.cs", line: 4, column: 0, presentationHint: null };
        const frames = Array.from({ length: stackData.depth[threadId] ?? 1 }, (_, i) => ({
          ...frame,
          id: threadId * 100 + i,
          name: i ? `${name}, caller ${i}` : name,
        }));
        const answer =
          threadId === stackData.unreadable
            ? { status: "error" as const, error: { kind: "other", message: "thread is running", data: null } }
            : { status: "ok" as const, data: frames };
        if (!stackData.gate) return Promise.resolve(answer);
        stackData.held++;
        return stackData.gate.then(() => answer);
      },
      debugSetVariable: () =>
        ok({ name: "count", value: "4", typeName: "int", variablesReference: 0, evaluateName: "count" }),
      debugScopes: () => {
        adapterData.scopes();
        return ok([{ name: "Locals", variablesReference: 1, expensive: false }]);
      },
      debugVariables: (_session: number, reference: number) =>
        reference === 2
          ? ok([
              { name: "special variables", value: "", typeName: "", variablesReference: 3, evaluateName: null },
              { name: "0", value: "{'A': 1}", typeName: "dict", variablesReference: 0, evaluateName: "rows[0]" },
            ])
          : ok([
              ...(adapterData.rows
                ? [
                    {
                      name: "rows",
                      value: "[{'A': 1}, ...]",
                      typeName: "list",
                      variablesReference: 2,
                      evaluateName: "rows",
                    },
                  ]
                : []),
              ...(adapterData.library == null
                ? []
                : [
                    {
                      name: "library",
                      value: adapterData.library,
                      typeName: "Library",
                      variablesReference: 0,
                      evaluateName: "library",
                    },
                  ]),
              { name: "count", value: "3", typeName: "int", variablesReference: 0, evaluateName: "count" },
              { name: "label", value: "'hi'", typeName: "str", variablesReference: 0, evaluateName: "label" },
              {
                name: "bar",
                value: "high    7.86\nlow     7.66\nName: 772, dtype: object",
                typeName: "Series",
                variablesReference: 0,
                evaluateName: "bar",
              },
            ]),
    },
  };
});

const jumpToTypeSource = vi.hoisted(() => vi.fn(async (_typeName: string) => true));
vi.mock("../memory/jumpToClass", async (orig) => ({
  ...(await orig<typeof import("../memory/jumpToClass")>()),
  jumpToTypeSource,
}));

const confirmTerminate = vi.hoisted(() => vi.fn(async () => false));
vi.mock("@/workbench/confirmTerminate", () => ({ confirmTerminate }));

const executeAction = vi.hoisted(() => vi.fn());
vi.mock("@/platform/actions", async (orig) => {
  const real = await orig<typeof import("@/platform/actions")>();
  executeAction.mockImplementation(real.executeAction);
  return { ...real, executeAction };
});
const readClipboardPlainText = vi.hoisted(() => vi.fn(async () => ""));
const writeClipboardText = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("@/platform/clipboard", async (orig) => ({
  ...(await orig<typeof import("@/platform/clipboard")>()),
  readClipboardPlainText,
  writeClipboardText,
}));

import type { RunConfig } from "@/platform/ipc";
import { setLocale } from "@/platform/i18n";
import { provideNotificationService, ToolWindowShownProvider } from "@/workbench/contributions";
import { handleDebugEvent, setVariableValue, useDebug, type DebugSession } from "../state";
import { DebugTabs, DebugToolWindow } from "../ui/DebugToolWindow";
import { hideContextMenu, useContextMenuStore } from "@/ui/Menu";
import { DebuggerOverlays } from "../ui/Overlays";
import { useOverlays } from "../ui/popoverStore";
import { blurDebugView, focusedDebugView } from "../ui/focusedView";

const session: DebugSession = {
  id: 1,
  name: "main",
  adapter: "debugpy",
  parent: null,
  launch: null,
  process: null,
  status: "paused",
  stoppedThread: 1,
  stopReason: "breakpoint",
  stopDescription: null,
  threads: [{ id: 1, name: "MainThread" }],
  selectedThread: 1,
  frames: [{ id: 7, name: "main", path: "/p/app/main.py", line: 11, column: 0, presentationHint: null }],
  selectedFrame: 7,
  hits: 1,
  stops: 0,
  exitCode: null,
  caps: null,
};

describe("debug tool window", () => {
  it.each(["gdb", "debugpy"])("evaluates expressions in the variable field and dialog under %s", async (adapter) => {
    debugEvaluateIn.mockClear();
    useDebug.setState({ sessions: { 1: { ...session, adapter } }, active: 1 });
    const { unmount } = render(<DebugToolWindow />);
    fireEvent.click(screen.getByRole("tab", { name: "Threads & Variables" }));
    const field = screen.getByPlaceholderText(/Evaluate expression/);
    fireEvent.change(field, { target: { value: "count + 1" } });
    fireEvent.keyDown(field, { key: "Enter" });
    const context = adapter === "gdb" ? "watch" : "repl";
    await vi.waitFor(() => expect(debugEvaluateIn).toHaveBeenCalledWith(1, 7, "count + 1", context));
    unmount();
    debugEvaluateIn.mockClear();
    useOverlays.setState({ evaluate: { expression: "count + 1" } });
    const dialog = render(<DebuggerOverlays />);
    fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
    await vi.waitFor(() => expect(debugEvaluateIn).toHaveBeenCalledWith(1, 7, "count + 1", context));
    dialog.unmount();
    useOverlays.setState({ evaluate: null });
  });

  it("offers Hot Reload and Hot Restart for Dart and Flutter sessions only", () => {
    const hot = () => ["debug.hotReload", "debug.hotRestart"].map((name) => !!screen.queryByRole("button", { name }));
    useDebug.setState({ sessions: { 1: { ...session, status: "running" } }, active: 1 });
    const { unmount } = render(<DebugToolWindow />);
    expect(hot()).toEqual([false, false]);
    unmount();
    useDebug.setState({ sessions: { 1: { ...session, adapter: "dart", status: "running" } }, active: 1 });
    render(<DebugToolWindow />);
    expect(hot()).toEqual([true, true]);
  });

  it("shows the Memory tab only for sessions with jvmMemory", async () => {
    const withCaps = (jvmMemory: boolean) => ({ ...session, caps: { jvmMemory } as DebugSession["caps"] });
    useDebug.setState({ sessions: { 1: withCaps(false) }, active: 1 });
    const { unmount } = render(<DebugToolWindow />);
    expect(screen.queryByRole("tab", { name: "Memory" })).toBeNull();
    unmount();
    useDebug.setState({ sessions: { 1: withCaps(true) }, active: 1 });
    render(<DebugToolWindow />);
    const memory = screen.getByRole("tab", { name: "Memory" });
    fireEvent.click(memory);
    expect(memory.getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByText("The program has exited.")).toBeTruthy();
    // Switching to a session without the capability leaves the tab it no longer has.
    act(() => useDebug.setState({ sessions: { 1: withCaps(false) } }));
    expect(screen.queryByText("The program has exited.")).toBeNull();
    expect(screen.getByRole("tab", { name: "Threads & Variables" }).getAttribute("aria-selected")).toBe("true");
  });

  it("shows the Memory tab for a java-debug attach session", () => {
    const attach = {
      ...session,
      adapter: "java-debug",
      launch: { request: "attach" } as DebugSession["launch"],
      caps: { jvmMemory: true } as DebugSession["caps"],
    };
    useDebug.setState({ sessions: { 1: attach }, active: 1 });
    render(<DebugToolWindow />);
    expect(screen.getByRole("tab", { name: "Memory" })).toBeTruthy();
  });

  it("shows the Memory tab of a JVM session while it starts, before its capabilities arrive", () => {
    const starting = { ...session, adapter: "java-debug", status: "starting" as const, caps: null };
    useDebug.setState({ sessions: { 1: starting }, active: 1 });
    render(<DebugToolWindow />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    expect(screen.getByText("The Memory view is available once the program has started.")).toBeTruthy();
    act(() => useDebug.setState({ sessions: { 1: { ...starting, adapter: "debugpy" } } }));
    expect(screen.queryByRole("tab", { name: "Memory" })).toBeNull();
  });

  it("keeps the Memory tab selected when the session pauses", async () => {
    const caps = { jvmMemory: true } as DebugSession["caps"];
    useDebug.setState({ sessions: { 1: { ...session, caps, status: "running" } }, active: 1 });
    render(<DebugToolWindow />);
    const memory = screen.getByRole("tab", { name: "Memory" });
    fireEvent.click(memory);
    expect(await screen.findByText("The program has exited.")).toBeTruthy();
    act(() => useDebug.setState({ sessions: { 1: { ...session, caps, status: "paused" } } }));
    expect(memory.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("The program has exited.")).toBeTruthy();
  });

  it("renames the view tabs when the locale switches to Chinese", async () => {
    const caps = { jvmMemory: true } as DebugSession["caps"];
    useDebug.setState({ sessions: { 1: { ...session, caps } }, active: 1 });
    render(<DebugToolWindow />);
    expect(screen.getByRole("tab", { name: "Memory" })).toBeTruthy();
    try {
      await act(() => setLocale("zh"));
      const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
      expect(tabs).toEqual(["线程和变量", "并行堆栈", "控制台", "内存"]);
    } finally {
      await act(() => setLocale("en"));
    }
  });

  it("says a PHP Remote Debug session listens for Xdebug while nothing is suspended", () => {
    const runConfig = {
      id: "php-remote:web",
      name: "web",
      kind: "php-remote",
      command: "",
      args: [],
      cwd: null,
      env: {},
      detected: false,
      isTest: false,
      debugAdapter: "php-debug",
      params: { port: "9010" },
    } as RunConfig;
    const waiting = { ...session, adapter: "php-debug", status: "running" as const, threads: [], frames: [] };
    useDebug.setState({ sessions: { 1: { ...waiting, runConfig } }, active: 1 });
    const { unmount } = render(<DebugToolWindow />);
    fireEvent.click(screen.getByRole("tab", { name: "Threads & Variables" }));
    expect(screen.getByText("Listening for Xdebug on port 9010")).toBeTruthy();
    expect(screen.queryByText("Running…")).toBeNull();
    unmount();
    useDebug.setState({ sessions: { 1: waiting }, active: 1 });
    render(<DebugToolWindow />);
    fireEvent.click(screen.getByRole("tab", { name: "Threads & Variables" }));
    expect(screen.getByText("Running…")).toBeTruthy();
  });

  it("shows preparation output, preserves a chosen tab and opens variables on pause", () => {
    useDebug.setState({ sessions: { 1: { ...session, status: "starting" } }, active: 1 });
    render(<DebugToolWindow />);
    const console = screen.getByRole("tab", { name: "Console" });
    const variables = screen.getByRole("tab", { name: "Threads & Variables" });
    expect(console.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(variables);
    expect(variables.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(console);
    act(() => useDebug.setState({ sessions: { 1: { ...session, status: "running" } } }));
    expect(console.getAttribute("aria-selected")).toBe("true");
    act(() => useDebug.setState({ sessions: { 1: session } }));
    expect(variables.getAttribute("aria-selected")).toBe("true");
    // Stepping from the Console keeps it in front.
    fireEvent.click(console);
    act(() => useDebug.setState({ sessions: { 1: { ...session, status: "running" } } }));
    act(() => useDebug.setState({ sessions: { 1: { ...session, stopReason: "step" } } }));
    expect(console.getAttribute("aria-selected")).toBe("true");
  });

  it("keeps the chosen tab on a breakpoint hit when Focus On Breakpoint is off", () => {
    const settings = useProject.getState().settings;
    useDebug.setState({ sessions: { 1: { ...session, status: "running" } }, active: 1 });
    render(<DebugToolWindow />);
    const variables = screen.getByRole("tab", { name: "Threads & Variables" });
    fireEvent.contextMenu(variables);
    const item = useContextMenuStore.getState().menu?.items[0];
    expect(item).toMatchObject({ label: "Focus On Breakpoint", checked: true });
    act(() => hideContextMenu());
    try {
      act(() =>
        useProject.setState({
          settings: { debugger: { variablesOnBreakpoint: false } } as ReturnType<
            typeof useProject.getState
          >["settings"],
        }),
      );
      const console = screen.getByRole("tab", { name: "Console" });
      fireEvent.click(console);
      act(() => useDebug.setState({ sessions: { 1: session } }));
      expect(console.getAttribute("aria-selected")).toBe("true");
    } finally {
      act(() => useProject.setState({ settings }));
    }
  });

  it("opens on Console for a running session, and on the view last picked when shown again", () => {
    useDebug.setState({ sessions: { 1: { ...session, status: "running" } }, active: 1 });
    const first = render(<DebugToolWindow />);
    expect(screen.getByRole("tab", { name: "Console" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Threads & Variables" }));
    first.unmount();
    const again = render(<DebugToolWindow />);
    expect(screen.getByRole("tab", { name: "Threads & Variables" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Console" }));
    again.unmount();
    render(<DebugToolWindow />);
    expect(screen.getByRole("tab", { name: "Console" }).getAttribute("aria-selected")).toBe("true");
  });

  it("renders session tabs, views, frames and typed variables", async () => {
    useDebug.setState({ sessions: { 1: session }, active: 1 });
    render(
      <>
        <DebugTabs />
        <DebugToolWindow />
      </>,
    );
    expect(screen.getByRole("tab", { name: /main/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Threads & Variables" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Console" })).toBeTruthy();
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("main:12, main.py");
    expect(screen.getByRole("textbox", { name: "Evaluate expression" })).toBeTruthy();
    expect(await screen.findByText("{int}")).toBeTruthy();
    expect(screen.getByText("'hi'")).toBeTruthy();
    // A multi-line rendering stays on its row.
    expect(screen.getByText(/dtype: object/).textContent).toBe("high    7.86 low     7.66 Name: 772, dtype: object");
  });

  it("shows root debug sessions as tabs and groups child processes under a dropdown", () => {
    useDebug.setState({
      sessions: {
        1: { ...session, id: 1, name: "npm run dev", parent: null, status: "running" },
        2: { ...session, id: 2, name: "npm-cli.js", parent: 1, status: "running" },
        3: { ...session, id: 3, name: "nuxt.mjs", parent: 2, status: "running" },
        4: { ...session, id: 4, name: "api", parent: null, status: "running" },
      },
      active: 1,
    });
    render(<DebugTabs />);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["npm run dev", "api"]);
    expect(screen.queryByRole("tab", { name: /child/ })).toBeNull();
    // The active root's child processes are one dropdown, nested by their parent chain.
    fireEvent.click(screen.getByRole("button", { name: "Processes" }));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["npm-cli.js", "nuxt.mjs"]);
    fireEvent.click(screen.getByRole("option", { name: /nuxt\.mjs/ }));
    expect(useDebug.getState().active).toBe(3);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["npm run dev", "api"]);
  });

  it("closes a session tab and moves the selection to the one left", async () => {
    useDebug.setState({
      sessions: {
        1: { ...session, status: "terminated" },
        2: { ...session, id: 2, name: "app", status: "terminated" },
      },
      active: 1,
    });
    render(<DebugTabs />);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Close Tab" })[0]!));
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["app"]);
    expect(useDebug.getState().active).toBe(2);
    expect(useDebug.getState().sessions).not.toHaveProperty("1");
  });

  it("passes the selection of a closed tab to the tab on its left", async () => {
    useDebug.setState({
      sessions: {
        4: { ...session, id: 4, name: "a", status: "terminated" },
        5: { ...session, id: 5, name: "b", status: "terminated" },
        6: { ...session, id: 6, name: "c", status: "terminated" },
      },
      active: 5,
    });
    render(<DebugTabs />);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Close Tab" })[1]!));
    expect(useDebug.getState().active).toBe(4);
  });

  it("keeps a live session when the user doesn't terminate it", async () => {
    useDebug.setState({ sessions: { 8: { ...session, id: 8, name: "server" } }, active: 8 });
    render(<DebugTabs />);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Close Tab" })[0]!));
    expect(confirmTerminate).toHaveBeenCalledWith("server");
    expect(useDebug.getState().sessions).toHaveProperty("8");
  });

  it("leaves nothing selected once the last tab is closed", async () => {
    useDebug.setState({ sessions: { 3: { ...session, id: 3, status: "terminated" } }, active: 3 });
    render(<DebugTabs />);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Close Tab" })[0]!));
    expect(useDebug.getState().active).toBeNull();
    expect(useDebug.getState().sessions).toEqual({});
  });
});

describe("parallel stacks tab", () => {
  const open = (count: number, unreadable: number | null = null, patch: Partial<DebugSession> = {}) => {
    const threads = Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `Worker ${i + 1}` }));
    stackData.threads = threads;
    stackData.unreadable = unreadable;
    onTestFinished(() => {
      stackData.threads = null;
      stackData.unreadable = null;
      stackData.method = {};
      stackData.depth = {};
      stackData.gate = null;
      stackData.held = 0;
    });
    // Away from the other tests' `stopSeq`: locals are cached by it.
    useDebug.setState({
      sessions: { 1: { ...session, adapter: "netcoredbg", threads, ...patch } },
      active: 1,
      stopSeq: 1000,
    });
    render(<DebugToolWindow />);
    fireEvent.click(screen.getByRole("tab", { name: "Parallel Stacks" }));
  };
  // The tab stays chosen for the next session, and on a stop.
  afterEach(() => void fireEvent.click(screen.getByRole("tab", { name: "Threads & Variables" })));

  it("shows Parallel Stacks for a suspended .NET session", async () => {
    open(2);
    expect(await screen.findByText("2 Threads")).toBeInTheDocument();
    expect(screen.queryByText(/^Showing/)).toBeNull();
  });

  const hold = () => {
    let release!: () => void;
    stackData.gate = new Promise<void>((resolve) => (release = resolve));
    return async () => {
      stackData.gate = null;
      await act(async () => release());
    };
  };
  const current = () => useDebug.getState().sessions[1]!;
  const nextStop = () =>
    act(() => useDebug.setState({ sessions: { 1: { ...current(), stops: current().stops + 1 } } }));

  it("keeps the graph when one thread's stack cannot be read", async () => {
    open(2, 2);
    expect(await screen.findByRole("button", { name: /Program\.Main/ })).toBeInTheDocument();
    expect(screen.getByText("Showing 1 of 2 threads")).toBeInTheDocument();
  });

  it("says why when no stack can be read", async () => {
    open(1, 1);
    expect(await screen.findByText("Could not load the frames: thread is running")).toBeInTheDocument();
    expect(screen.queryByText("No threads")).toBeNull();
  });

  it("names each box after its threads and marks the selected frame", async () => {
    stackData.method = { 2: "Queue.Wait" };
    open(2);
    const box = await screen.findByRole("group", { name: "Worker 2" });
    expect(box).toContainElement(screen.getByRole("button", { name: "Queue.Wait" }));
    expect(screen.getByRole("button", { name: "Queue.Wait" })).not.toHaveAttribute("aria-current");
    fireEvent.click(screen.getByRole("button", { name: "Queue.Wait" }));
    await waitFor(() => expect(current()).toMatchObject({ selectedThread: 2, selectedFrame: 200 }));
    expect(screen.getByRole("button", { name: "Queue.Wait" })).toHaveAttribute("aria-current", "true");
  });

  it("lets every thread of a shared box be chosen from its header", async () => {
    stackData.method = { 2: "Queue.Wait", 3: "Queue.Wait" };
    open(3);
    const box = await screen.findByRole("group", { name: "Worker 2, Worker 3" });
    const header = screen.getByRole("button", { name: "2 Threads" });
    expect(box).toContainElement(header);
    fireEvent.click(header);
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Worker 3" }));
    await waitFor(() => expect(current()).toMatchObject({ selectedThread: 3, selectedFrame: 300 }));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "2 Threads" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Worker 3" })).toBeChecked();
    expect(screen.getByRole("menuitemcheckbox", { name: "Worker 2" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Worker 2" }));
    await waitFor(() => expect(current()).toMatchObject({ selectedThread: 2, selectedFrame: 200 }));
  });

  it("tells threads of the same name apart by their id", async () => {
    stackData.method = { 2: "Queue.Wait", 3: "Queue.Wait", 4: "Queue.Wait" };
    open(4);
    stackData.threads = stackData.threads!.map((t) => (t.id === 4 ? t : { ...t, name: ".NET TP Worker" }));
    nextStop();
    fireEvent.click(await screen.findByRole("button", { name: "3 Threads" }));
    const rows = await screen.findAllByRole("menuitemcheckbox");
    expect(rows.map((row) => row.textContent)).toEqual([".NET TP Worker #2", ".NET TP Worker #3", "Worker 4"]);
  });

  it("drops a click that the next stop overtakes", async () => {
    stackData.method = { 2: "Queue.Wait" };
    open(2);
    const button = await screen.findByRole("button", { name: "Queue.Wait" });
    const release = hold();
    fireEvent.click(button);
    nextStop();
    act(() => useDebug.setState({ sessions: { 1: { ...current(), frames: session.frames, selectedFrame: null } } }));
    // A new stop can reuse the thread the click chose.
    expect(current().selectedThread).toBe(2);
    await release();
    expect(current().selectedFrame).toBeNull();
  });

  it("ignores the answer for a stop that is over", async () => {
    stackData.method = { 1: "Old.Method", 2: "Old.Method" };
    const release = hold();
    open(2);
    // The first load asks for the stacks after the thread list: until then it would read the new ones.
    await waitFor(() => expect(stackData.held).toBe(2));
    stackData.method = { 1: "New.Method", 2: "New.Method" };
    stackData.gate = null;
    nextStop();
    expect(await screen.findByRole("button", { name: "New.Method" })).toBeInTheDocument();
    await release();
    expect(screen.getByRole("button", { name: "New.Method" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Old.Method" })).toBeNull();
  });

  it.each([
    ["selected", 1],
    ["other", 2],
  ])("reads the stacks again when the %s held thread resumes", async (_which, threadId) => {
    open(2);
    const held = (id: number) => ({ id, reason: "breakpoint", description: null });
    act(() => useDebug.setState({ sessions: { 1: { ...current(), suspendedThreads: [held(2), held(1)] } } }));
    expect(await screen.findByText("2 Threads")).toBeInTheDocument();
    stackData.unreadable = threadId;
    act(() => handleDebugEvent(1, { kind: "continued", threadId, allThreadsContinued: false }));
    expect(await screen.findByText("Showing 1 of 2 threads")).toBeInTheDocument();
  });

  it("says how many threads were left out past 64", async () => {
    open(70);
    expect(await screen.findByText("Showing 64 of 70 threads")).toBeInTheDocument();
  });

  it("says that a stack may go on past the 400 frames the debugger gives", async () => {
    const cut = "Only the innermost 400 frames of a thread are shown";
    stackData.depth = { 2: 399 };
    open(2);
    expect(await screen.findByRole("group", { name: "Worker 2" })).toBeInTheDocument();
    expect(screen.queryByText(cut)).toBeNull();
    stackData.depth = { 2: 400 };
    nextStop();
    expect(await screen.findByText(cut)).toBeInTheDocument();
  });

  it("draws the stopped and the selected thread even when they come after the first 64", async () => {
    stackData.method = { 69: "Selected.Method", 70: "Stopped.Method" };
    open(70, null, { stoppedThread: 70, selectedThread: 69 });
    expect(await screen.findByRole("button", { name: "Stopped.Method" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Selected.Method" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /^Worker 1, .*Worker 62$/ })).toBeInTheDocument();
    expect(screen.getByText("Showing 64 of 70 threads")).toBeInTheDocument();
  });

  it("reads the threads of each new stop, not the last stop's list", async () => {
    open(2);
    expect(await screen.findByText("2 Threads")).toBeInTheDocument();
    stackData.threads = [...stackData.threads!, { id: 3, name: "Worker 3" }];
    const current = useDebug.getState().sessions[1]!;
    act(() => useDebug.setState({ sessions: { 1: { ...current, stops: current.stops + 1 } } }));
    expect(await screen.findByText("3 Threads")).toBeInTheDocument();
  });

  it("stays in front when the program stops again", async () => {
    open(2);
    act(() => useDebug.setState({ sessions: { 1: { ...current(), status: "running" } } }));
    act(() => useDebug.setState({ sessions: { 1: { ...current(), status: "paused", stops: 1 } } }));
    expect(screen.getByRole("tab", { name: "Parallel Stacks" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("2 Threads")).toBeInTheDocument();
  });

  describe("bringing the current thread into view", () => {
    const [WIDTH, HEIGHT] = [100, 60];
    const canvas = () => document.querySelector<HTMLElement>("[class*=canvas]")!;
    /** Whether the named box, or its top when it is larger, is in the part of the graph on screen. */
    const inView = async (name: string) => {
      const box = await screen.findByRole("group", { name });
      const within = (start: string, size: string, scrolled: number, view: number) => {
        const from = parseFloat(start) - scrolled;
        return from >= 0 && from + Math.min(parseFloat(size), view / 2) <= view;
      };
      const { left, top, width, height } = box.style;
      return within(left, width, canvas().scrollLeft, WIDTH) && within(top, height, canvas().scrollTop, HEIGHT);
    };
    beforeEach(() => {
      const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(WIDTH);
      const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEIGHT);
      // The callers are at the bottom: the other threads' longer stacks push a short one down.
      stackData.method = { 1: "A.Wait", 2: "B.Wait", 3: "C.Wait" };
      stackData.depth = { 2: 12, 3: 12 };
      return () => {
        width.mockRestore();
        height.mockRestore();
      };
    });

    it("scrolls to its box when the graph opens", async () => {
      open(3);
      expect(await inView("Worker 1")).toBe(true);
      expect(canvas().scrollTop).toBeGreaterThan(0);
    });

    it("scrolls sideways too, and to the top of a box larger than the view", async () => {
      open(3, null, { selectedThread: 3 });
      expect(await inView("Worker 3")).toBe(true);
      expect(canvas()).toMatchObject({ scrollTop: 0 });
      expect(canvas().scrollLeft).toBeGreaterThan(0);
    });

    it("leaves the view to the user until the next stop", async () => {
      open(3);
      expect(await inView("Worker 1")).toBe(true);
      canvas().scrollTop = 5;
      fireEvent.click(screen.getByRole("button", { name: "C.Wait" }));
      await waitFor(() => expect(current().selectedThread).toBe(3));
      expect(canvas()).toMatchObject({ scrollLeft: 0, scrollTop: 5 });
      act(() => useDebug.setState({ sessions: { 1: { ...current(), selectedThread: 1, selectedFrame: 7 } } }));
      expect(canvas()).toMatchObject({ scrollLeft: 0, scrollTop: 5 });
      nextStop();
      await waitFor(async () => expect(await inView("Worker 1")).toBe(true));
    });

    it("keeps the user's view when the stacks of the same stop are read again", async () => {
      open(3);
      expect(await inView("Worker 1")).toBe(true);
      canvas().scrollTop = 5;
      fireEvent.scroll(canvas());
      const before = canvas();
      // As after Set Value.
      act(() => useDebug.setState((s) => ({ stopSeq: s.stopSeq + 1 })));
      await waitFor(() => expect(canvas()).toBeTruthy());
      expect(canvas()).not.toBe(before);
      expect(canvas().scrollTop).toBe(5);
    });

    it("keeps the view it opened with when another thread is selected and the stacks are read again", async () => {
      open(3, null, { selectedThread: 2 });
      expect(await inView("Worker 2")).toBe(true);
      // No scroll event, as in a browser when the box is in view from the start.
      const before = canvas();
      const opened = { scrollLeft: before.scrollLeft, scrollTop: before.scrollTop };
      act(() => useDebug.setState({ sessions: { 1: { ...current(), selectedThread: 1, selectedFrame: 7 } } }));
      expect(before).toMatchObject(opened);
      act(() => useDebug.setState((s) => ({ stopSeq: s.stopSeq + 1 })));
      await waitFor(() => expect(canvas()).toBeTruthy());
      expect(canvas()).not.toBe(before);
      const { scrollLeft, scrollTop } = canvas();
      expect({ scrollLeft, scrollTop }).toEqual(opened);
    });
  });
});

describe("variables the adapter computes after the stop", () => {
  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  const setup = (current = session) => {
    adapterData.library = "Collecting data…";
    adapterData.scopes.mockClear();
    useDebug.setState({ sessions: { 1: current }, active: 1, stopSeq: 1, variablesEpoch: 0 });
    return render(<DebugToolWindow />);
  };

  it("shows the value sent after an invalidation, unmarked as changed", async () => {
    setup();
    expect(await screen.findByText("Collecting data…")).toBeTruthy();
    adapterData.library = "com.example.library.Library@1";
    act(() => handleDebugEvent(1, { kind: "invalidated", areas: ["variables"] }));
    const value = await screen.findByText("{Library@1}");
    expect(screen.queryByText("Collecting data…")).toBeNull();
    expect(value.closest("[role=treeitem]")?.querySelector("[class*=changed]")).toBeNull();
  });

  it("shows the watch value the adapter computes after an invalidation", async () => {
    adapterData.watch = "Collecting data…";
    const answer = async (...args: unknown[]) => ({
      status: "ok" as const,
      data: {
        name: String(args[2]),
        value: adapterData.watch,
        typeName: null as string | null,
        variablesReference: 0,
        evaluateName: null,
      },
    });
    debugEvaluateIn.mockImplementation(answer);
    useDebug.setState({ watches: ['library.search("java").size'] });
    try {
      setup();
      const watch = () => screen.getByText('library.search("java").size').closest("[role=treeitem]")!;
      await waitFor(() => expect(watch().textContent).toContain("Collecting data…"));
      adapterData.watch = "1";
      act(() => handleDebugEvent(1, { kind: "invalidated", areas: ["variables"] }));
      await waitFor(() => expect(watch().textContent).not.toContain("Collecting data…"));
      expect(watch().textContent).toContain("1");
    } finally {
      debugEvaluateIn.mockImplementation(async () => ({
        status: "ok" as const,
        data: { name: "result", value: "4", typeName: "int", variablesReference: 0, evaluateName: null },
      }));
      useDebug.setState({ watches: [] });
    }
  });

  it("groups variable and watch context menu actions", async () => {
    useDebug.setState({ watches: ["count + 1", "label.upper()"] });
    const menu = (text: string) => {
      fireEvent.contextMenu(screen.getByText(text).closest("[role=treeitem]")!);
      const items = useContextMenuStore.getState().menu?.items ?? [];
      act(() => hideContextMenu());
      return items;
    };
    const layout = (items: ReturnType<typeof menu>) =>
      items.map((item) => (item.kind === "separator" ? "|" : item.label));
    try {
      setup({ ...session, caps: { dataBreakpoints: true } as DebugSession["caps"] });
      await screen.findByText("label.upper()");
      await screen.findByText("'hi'");
      expect(layout(menu("label"))).toEqual([
        "Set Value…",
        "Copy Value",
        "Compare Value with Clipboard",
        "Copy Name",
        "|",
        "Evaluate Expression…",
        "Add to Watches",
        "Add as Inline Watch",
        "Add Field Watchpoint",
        "|",
        "Jump to Source",
      ]);
      const items = menu("count + 1");
      expect(layout(items)).toEqual([
        "Remove Watch",
        "Remove All Watches",
        "Move Watch Up",
        "Move Watch Down",
        "|",
        "Set Value…",
        "Copy Value",
        "Compare Value with Clipboard",
        "Copy Name",
        "|",
        "Evaluate Expression…",
        "|",
        "Jump to Source",
      ]);
      const removeAll = items.find((i) => "label" in i && i.label === "Remove All Watches");
      expect(removeAll).toBeTruthy();
      act(() => (removeAll as { run: () => void }).run());
      expect(useDebug.getState().watches).toEqual([]);
      await waitFor(() => expect(screen.queryByText("label.upper()")).toBeNull());
      expect(screen.getByText("'hi'")).toBeTruthy();
    } finally {
      useDebug.setState({ watches: [] });
    }
  });

  describe("Move Watch Up / Down", () => {
    const item = (text: string, label: string) => {
      fireEvent.contextMenu(screen.getByText(text).closest("[role=treeitem]")!);
      const found = useContextMenuStore.getState().menu?.items.find((i) => "label" in i && i.label === label) as
        | { disabled?: boolean; run: () => void; shortcut?: string }
        | undefined;
      act(() => hideContextMenu());
      return found!;
    };
    const watchRows = () =>
      screen
        .getAllByRole("treeitem")
        .map((r) => r.textContent?.match(/^[abc] \+ \d/)?.[0])
        .filter(Boolean);
    const watchEvaluations = () => debugEvaluateIn.mock.calls.filter((c) => c[3] === "watch").length;

    it("enables only the moves a watch can make, as IDEA's toolbar does", async () => {
      useDebug.setState({ watches: ["a + 1", "b + 2", "c + 3"] });
      try {
        setup();
        await screen.findByText("c + 3");
        expect(item("a + 1", "Move Watch Up").disabled).toBe(true);
        expect(item("a + 1", "Move Watch Down").disabled).toBe(false);
        expect(item("b + 2", "Move Watch Up").disabled).toBe(false);
        expect(item("b + 2", "Move Watch Down").disabled).toBe(false);
        expect(item("c + 3", "Move Watch Up").disabled).toBe(false);
        expect(item("c + 3", "Move Watch Down").disabled).toBe(true);
        // Variables have no watch actions.
        fireEvent.contextMenu(screen.getByText("label").closest("[role=treeitem]")!);
        const labels = useContextMenuStore.getState().menu?.items.map((i) => ("label" in i ? i.label : "|"));
        act(() => hideContextMenu());
        expect(labels).not.toContain("Move Watch Up");
      } finally {
        useDebug.setState({ watches: [] });
      }
    });

    it("reorders the rows and the stored list without evaluating the watches again", async () => {
      useDebug.setState({ watches: ["a + 1", "b + 2", "c + 3"] });
      try {
        setup();
        await screen.findByText("c + 3");
        await waitFor(() => expect(watchEvaluations()).toBeGreaterThanOrEqual(3));
        const evaluated = watchEvaluations();
        act(() => item("c + 3", "Move Watch Up").run());
        expect(useDebug.getState().watches).toEqual(["a + 1", "c + 3", "b + 2"]);
        await waitFor(() => expect(watchRows()).toEqual(["a + 1", "c + 3", "b + 2"]));
        act(() => item("a + 1", "Move Watch Down").run());
        expect(useDebug.getState().watches).toEqual(["c + 3", "a + 1", "b + 2"]);
        // A disabled edge move changes nothing.
        act(() => item("c + 3", "Move Watch Up").run());
        expect(useDebug.getState().watches).toEqual(["c + 3", "a + 1", "b + 2"]);
        await act(async () => {});
        expect(watchEvaluations()).toBe(evaluated);
      } finally {
        useDebug.setState({ watches: [] });
      }
    });

    it("moves the selected watch from the focused Variables view (Alt+Shift+Up / Down)", async () => {
      useDebug.setState({ watches: ["a + 1", "b + 2"] });
      try {
        setup();
        const row = (await screen.findByText("b + 2")).closest("[role=treeitem]")! as HTMLElement;
        fireEvent.mouseDown(row, { button: 0 });
        fireEvent.focusIn(row);
        expect(focusedDebugView()?.view).toBe("variables");
        act(() => focusedDebugView()!.moveWatch!(-1));
        expect(useDebug.getState().watches).toEqual(["b + 2", "a + 1"]);
        act(() => focusedDebugView()!.moveWatch!(-1));
        expect(useDebug.getState().watches).toEqual(["b + 2", "a + 1"]);
        act(() => focusedDebugView()!.moveWatch!(1));
        expect(useDebug.getState().watches).toEqual(["a + 1", "b + 2"]);
        // A selected variable is not a watch: nothing moves.
        fireEvent.mouseDown(screen.getByText("label").closest("[role=treeitem]")!, { button: 0 });
        act(() => focusedDebugView()!.moveWatch!(-1));
        expect(useDebug.getState().watches).toEqual(["a + 1", "b + 2"]);
        // A watch added after the view took focus moves too.
        act(() => useDebug.setState({ watches: ["a + 1", "b + 2", "c + 3"] }));
        fireEvent.mouseDown((await screen.findByText("c + 3")).closest("[role=treeitem]")!, { button: 0 });
        act(() => focusedDebugView()!.moveWatch!(-1));
        expect(useDebug.getState().watches).toEqual(["a + 1", "c + 3", "b + 2"]);
        // Not while its value is being edited (⌥⇧↑ selects text in the field).
        act(() => focusedDebugView()!.setValue!());
        expect(await screen.findByRole("textbox", { name: "New value of c + 3" })).toBeTruthy();
        act(() => focusedDebugView()!.moveWatch!(-1));
        expect(useDebug.getState().watches).toEqual(["a + 1", "c + 3", "b + 2"]);
      } finally {
        useDebug.setState({ watches: [] });
      }
    });
  });

  it("opens Evaluate Expression on the expression of a value or a watch", async () => {
    useDebug.setState({ watches: ["count + 1"] });
    const evaluateFrom = (text: string) => {
      fireEvent.contextMenu(screen.getByText(text).closest("[role=treeitem]")!);
      const item = useContextMenuStore
        .getState()
        .menu?.items.find((i) => "label" in i && i.label === "Evaluate Expression…");
      act(() => hideContextMenu());
      expect(item).toBeTruthy();
      act(() => void (item as { run: () => void }).run());
      const expression = useOverlays.getState().evaluate?.expression;
      useOverlays.setState({ evaluate: null });
      return expression;
    };
    try {
      setup();
      await screen.findByText("count + 1");
      await screen.findByText("'hi'");
      expect(evaluateFrom("label")).toBe("label");
      expect(evaluateFrom("count + 1")).toBe("count + 1");
      // The dialog leaves the Variables view usable: its rows go to the open dialog.
      act(() => useOverlays.setState({ evaluate: { expression: "label" } }));
      expect(evaluateFrom("count + 1")).toBe("count + 1");
    } finally {
      useDebug.setState({ watches: [] });
      useOverlays.setState({ evaluate: null });
    }
  });

  it("seeds ⌥F8 from the row selected after the Variables view took focus", async () => {
    try {
      setup();
      await screen.findByText("'hi'");
      act(() => screen.getByRole("tree", { name: "Variables" }).focus());
      expect(focusedDebugView()?.view).toBe("variables");
      // A row that appears while the tree keeps focus (no new focus event).
      act(() => useDebug.setState({ watches: ["count + 1"] }));
      fireEvent.mouseDown(await screen.findByText("count + 1"));
      expect(focusedDebugView()?.evaluateSeed?.()).toBe("count + 1");
    } finally {
      blurDebugView("variables");
      useDebug.setState({ watches: [] });
    }
  });

  describe("Jump to Type Source", () => {
    const labels = (text: string) => {
      fireEvent.contextMenu(screen.getByText(text).closest("[role=treeitem]")!);
      const items = useContextMenuStore.getState().menu?.items ?? [];
      act(() => hideContextMenu());
      return items;
    };
    const typeSourceItem = (text: string) =>
      labels(text).find((i) => "label" in i && i.label === "Jump to Type Source") as
        | { run: () => void; shortcut?: string }
        | undefined;

    it("opens the type of an object value from its menu, as IDEA's Variables view does", async () => {
      adapterData.rows = true;
      try {
        // New frames: the frame's locals are memoized per stack.
        setup({ ...session, frames: [...session.frames] });
        await screen.findByText("rows");
        const item = typeSourceItem("rows")!;
        expect(item).toBeTruthy();
        expect(item.shortcut).toBe("⇧F4");
        expect(
          labels("rows")
            .map((i) => ("label" in i ? i.label : "|"))
            .slice(-3),
        ).toEqual(["|", "Jump to Source", "Jump to Type Source"]);
        act(() => item.run());
        expect(jumpToTypeSource).toHaveBeenLastCalledWith("list");
        // A primitive or a null has no type to open.
        expect(typeSourceItem("count")).toBeUndefined();
        expect(typeSourceItem("label")).toBeUndefined();
      } finally {
        adapterData.rows = false;
      }
    });

    it("opens the selected value's type from the focused Variables view (Shift+F4)", async () => {
      adapterData.rows = true;
      try {
        jumpToTypeSource.mockClear();
        setup({ ...session, frames: [...session.frames] });
        const row = (await screen.findByText("rows")).closest("[role=treeitem]")! as HTMLElement;
        fireEvent.mouseDown(row, { button: 0 });
        fireEvent.focusIn(row);
        act(() => focusedDebugView()!.jumpToTypeSource!());
        expect(jumpToTypeSource).toHaveBeenCalledWith("list");
        jumpToTypeSource.mockClear();
        fireEvent.mouseDown(screen.getByText("count").closest("[role=treeitem]")!, { button: 0 });
        act(() => focusedDebugView()!.jumpToTypeSource!());
        expect(jumpToTypeSource).not.toHaveBeenCalled();
      } finally {
        adapterData.rows = false;
      }
    });
  });

  describe("Copy shortcut", () => {
    it("copies the selected variable's value", async () => {
      writeClipboardText.mockClear();
      debugEvaluateIn.mockImplementationOnce(async () => ({
        status: "ok" as const,
        data: { name: "label", value: "'hello, world'", typeName: "str", variablesReference: 0, evaluateName: null },
      }));
      setup();
      await screen.findByText("'hi'");
      const row = screen.getByText("label").closest("[role=treeitem]")! as HTMLElement;
      fireEvent.mouseDown(row, { button: 0 });
      fireEvent.focusIn(row);
      const event = fireEvent.copy(row);
      expect(event).toBe(false);
      await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith("'hello, world'"));
    });
  });

  describe("Compare Value with Clipboard", () => {
    const compare = async (text: string) => {
      fireEvent.contextMenu(screen.getByText(text).closest("[role=treeitem]")!);
      const item = useContextMenuStore
        .getState()
        .menu?.items.find((i) => "label" in i && i.label === "Compare Value with Clipboard");
      expect(item).toBeTruthy();
      act(() => hideContextMenu());
      await act(async () => (item as { run: () => Promise<void> | void }).run());
    };
    const diffs = () => executeAction.mock.calls.filter(([id]) => id === "diff.compareTexts");

    it("diffs the clipboard against the whole value Copy Value would copy", async () => {
      executeAction.mockClear();
      readClipboardPlainText.mockResolvedValueOnce("'hello'");
      // The variables list shows a long string cut short; evaluating it returns all of it.
      debugEvaluateIn.mockImplementationOnce(async () => ({
        status: "ok" as const,
        data: { name: "label", value: "'hello, world'", typeName: "str", variablesReference: 0, evaluateName: null },
      }));
      setup();
      await screen.findByText("'hi'");
      await compare("label");
      expect(debugEvaluateIn).toHaveBeenCalledWith(1, expect.anything(), "label", "clipboard");
      expect(diffs()).toEqual([
        [
          "diff.compareTexts",
          expect.objectContaining({
            title: "Clipboard ↔ label",
            left: { text: "'hello'", label: "From Clipboard" },
            right: { text: "'hello, world'", label: "label" },
          }),
        ],
      ]);
    });

    it("takes a structure's whole value from the adapter's clipboard form", async () => {
      executeAction.mockClear();
      readClipboardPlainText.mockResolvedValueOnce("");
      debugEvaluateIn.mockImplementationOnce(async () => ({
        status: "ok" as const,
        data: {
          name: "rows",
          value: "[{'A': 1}, {'A': 2}]",
          typeName: "list",
          variablesReference: 2,
          evaluateName: null,
        },
      }));
      adapterData.rows = true;
      try {
        // New frames: the frame's locals are memoized per stack.
        setup({ ...session, frames: [...session.frames], caps: { clipboardContext: true } as DebugSession["caps"] });
        await screen.findByText("'hi'");
        await compare("rows");
        expect(debugEvaluateIn).toHaveBeenCalledWith(1, expect.anything(), "rows", "clipboard");
        expect(diffs()[0]?.[1]).toMatchObject({ right: { text: "[{'A': 1}, {'A': 2}]", label: "rows" } });
      } finally {
        adapterData.rows = false;
      }
    });

    it("lists a structure's children when the adapter has no clipboard form", async () => {
      executeAction.mockClear();
      debugEvaluateIn.mockClear();
      readClipboardPlainText.mockResolvedValueOnce("");
      adapterData.rows = true;
      try {
        setup({ ...session, frames: [...session.frames] });
        await screen.findByText("'hi'");
        await compare("rows");
        expect(debugEvaluateIn).not.toHaveBeenCalledWith(1, expect.anything(), "rows", "clipboard");
        expect(diffs()[0]?.[1].right.text).toContain("0: {'A': 1}");
      } finally {
        adapterData.rows = false;
      }
    });

    it("opens no diff when the clipboard cannot be read", async () => {
      executeAction.mockClear();
      readClipboardPlainText.mockRejectedValueOnce(new Error("denied"));
      const notify = vi.fn();
      provideNotificationService({ notify });
      setup();
      await screen.findByText("'hi'");
      await compare("count");
      expect(diffs()).toEqual([]);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "The clipboard could not be read" }));
    });

    it("falls back to the shown value when evaluating it fails", async () => {
      executeAction.mockClear();
      readClipboardPlainText.mockResolvedValueOnce("3");
      debugEvaluateIn.mockImplementationOnce(async () => {
        throw new Error("evaluation failed");
      });
      setup();
      await screen.findByText("'hi'");
      await compare("count");
      expect(debugEvaluateIn).toHaveBeenCalledWith(1, expect.anything(), "count", "clipboard");
      expect(diffs()).toEqual([
        [
          "diff.compareTexts",
          expect.objectContaining({
            left: { text: "3", label: "From Clipboard" },
            right: { text: "3", label: "count" },
          }),
        ],
      ]);
    });
  });

  it("reloads after Set Value", async () => {
    setup();
    await screen.findByText("Collecting data…");
    adapterData.library = "Library@2";
    await act(() => setVariableValue({ container: 1, name: "count", evaluateName: "count" }, "4", session));
    expect(await screen.findByText("{Library@2}")).toBeTruthy();
  });

  it("does nothing for an invalidation while the program runs", async () => {
    setup();
    await screen.findByText("Collecting data…");
    act(() => useDebug.setState({ sessions: { 1: { ...session, status: "running" } } }));
    adapterData.scopes.mockClear();
    adapterData.library = "Library@3";
    act(() => handleDebugEvent(1, { kind: "invalidated", areas: ["variables"] }));
    await tick();
    expect(adapterData.scopes).not.toHaveBeenCalled();
    expect(useDebug.getState().variablesEpoch).toBe(0);
  });

  it("does not ask the Memory view again", async () => {
    const caps = { jvmMemory: true } as DebugSession["caps"];
    useDebug.setState({ sessions: { 1: { ...session, caps } }, active: 1, variablesEpoch: 0 });
    render(<DebugToolWindow />);
    fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
    expect(await screen.findByText("The program has exited.")).toBeTruthy();
    adapterData.memoryClasses.mockClear();
    act(() => handleDebugEvent(1, { kind: "invalidated", areas: ["variables"] }));
    await tick();
    expect(useDebug.getState().variablesEpoch).toBe(1);
    expect(adapterData.memoryClasses).not.toHaveBeenCalled();
  });

  it("evaluates the watches of a running program only while the tool window is shown", async () => {
    const caps = { liveEvaluate: true } as DebugSession["caps"];
    const running: DebugSession = { ...session, id: 5, status: "running", frames: [], selectedFrame: null, caps };
    useDebug.setState({ sessions: { 5: running }, active: 5, watches: ["count"] });
    const settings = useProject.getState().settings;
    useProject.setState({
      settings: { debugger: { liveWatches: true } } as ReturnType<typeof useProject.getState>["settings"],
    });
    const watched = () => debugEvaluateIn.mock.calls.filter((c) => c[0] === 5 && c[3] === "watch");
    const shown = (value: boolean) => {
      const view = render(
        <ToolWindowShownProvider value={value}>
          <DebugToolWindow />
        </ToolWindowShownProvider>,
      );
      fireEvent.click(screen.getByRole("tab", { name: "Threads & Variables" }));
      return view;
    };
    try {
      debugEvaluateIn.mockClear();
      // A hidden tool window stays mounted.
      const hidden = shown(false);
      await tick();
      expect(watched()).toEqual([]);
      hidden.unmount();
      shown(true);
      await waitFor(() => expect(watched()).toEqual([[5, null, "count", "watch"]]));
    } finally {
      useDebug.setState({ watches: [] });
      useProject.setState({ settings });
    }
  });

  it("offers Mark Object on a JVM object, labels matching instances across frames/watches/evaluate, and unmarks them", async () => {
    adapterData.library = "com.example.Library@1234";
    const javaSession: DebugSession = {
      ...session,
      id: 1,
      adapter: "java-debug",
      frames: [
        { id: 7, name: "process", path: "/p/app/Main.java", line: 11, column: 0, presentationHint: null },
        { id: 8, name: "main", path: "/p/app/Main.java", line: 5, column: 0, presentationHint: null },
      ],
      selectedFrame: 7,
    };
    const contextItems = (row: Element) => {
      fireEvent.contextMenu(row);
      const items = useContextMenuStore.getState().menu?.items ?? [];
      act(() => hideContextMenu());
      return items;
    };
    debugEvaluateIn.mockImplementation(async (...args: unknown[]) => ({
      status: "ok" as const,
      data: {
        name: String(args[2]),
        value: args[2] === "missing" ? "null" : "Library@1234",
        typeName: "Library",
        variablesReference: args[2] === "missing" ? 0 : 10,
        evaluateName: null,
      },
    }));
    try {
      useDebug.setState({
        sessions: { 1: javaSession },
        active: 1,
        watches: ["this.library", "missing"],
        stopSeq: 1,
        variablesEpoch: 0,
      });
      render(
        <>
          <DebugToolWindow />
          <DebuggerOverlays />
        </>,
      );
      await screen.findByText("this.library");
      const libraryRow = (await screen.findByText("library")).closest("[role=treeitem]")!;
      const countRow = screen.getByText("count").closest("[role=treeitem]")!;
      const nullWatchRow = screen.getByText("missing").closest("[role=treeitem]")!;

      // Primitive and null values don't offer Mark Object….
      expect(contextItems(countRow).map((i) => ("label" in i ? i.label : "|"))).not.toContain("Mark Object…");
      expect(contextItems(nullWatchRow).map((i) => ("label" in i ? i.label : "|"))).not.toContain("Mark Object…");

      // JVM object offers Mark Object….
      const markItem = contextItems(libraryRow).find((i) => "label" in i && i.label === "Mark Object…") as
        | { run: () => void }
        | undefined;
      expect(markItem).toBeTruthy();
      act(() => markItem!.run());

      const input = await screen.findByRole("textbox", { name: "Object label" });
      const okButton = screen.getByRole("button", { name: "OK" });
      expect(okButton.hasAttribute("disabled")).toBe(true);
      fireEvent.change(input, { target: { value: "mainLib" } });
      expect(okButton.hasAttribute("disabled")).toBe(false);
      fireEvent.click(okButton);

      // Same instance shows [mainLib] in both Variables and Watch rows.
      await waitFor(() => expect(screen.getAllByText("[mainLib]")).toHaveLength(2));

      // Evaluate dialog result for the same instance also shows [mainLib].
      act(() => useOverlays.setState({ evaluate: { expression: "library" } }));
      fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
      await waitFor(() => expect(screen.getAllByText("[mainLib]")).toHaveLength(3));
      act(() => useOverlays.setState({ evaluate: null }));

      // Switching to another frame keeps the label on the same instance.
      act(() =>
        useDebug.setState((s) => ({
          sessions: { ...s.sessions, 1: { ...s.sessions[1]!, selectedFrame: 8 } },
        })),
      );
      await waitFor(() => expect(screen.getAllByText("[mainLib]")).toHaveLength(2));

      // Keyboard toggle from focused Variables view unmarks the marked row, and opens the dialog when unmarked.
      const frameLibraryRow = (await screen.findByText("library")).closest("[role=treeitem]")!;
      fireEvent.mouseDown(frameLibraryRow, { button: 0 });
      fireEvent.focusIn(frameLibraryRow);
      act(() => focusedDebugView()!.markObject!());
      await waitFor(() => expect(screen.queryByText("[mainLib]")).toBeNull());
      act(() => focusedDebugView()!.markObject!());
      expect(await screen.findByRole("textbox", { name: "Object label" })).toBeTruthy();

      // Session termination auto-closes the Mark Object dialog.
      act(() => handleDebugEvent(1, { kind: "terminated" }));
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "Object label" })).toBeNull());
    } finally {
      blurDebugView("variables");
      adapterData.library = null;
      debugEvaluateIn.mockImplementation(async () => ({
        status: "ok" as const,
        data: { name: "result", value: "4", typeName: "int", variablesReference: 0, evaluateName: null },
      }));
      useDebug.setState({ watches: [] });
      useOverlays.setState({ evaluate: null, markObject: null });
    }
  });
});
