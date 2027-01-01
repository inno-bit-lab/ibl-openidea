import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Binlog } from "@/bindings";
import { setLocale } from "@/platform/i18n";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { EditorShownProvider, provideEditorService, type EditorService } from "@/workbench/contributions";
import { BinlogViewer } from "./BinlogViewer";
import { binlog, failedLog, message, project, target, task } from "./testLog";

vi.mock("@tanstack/react-virtual", async (original) => ({
  ...(await original<typeof import("@tanstack/react-virtual")>()),
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        start: index * 20,
        end: index * 20 + 20,
        size: 20,
        key: index,
      })),
    getOffsetForIndex: () => undefined,
    scrollToIndex: () => {},
    scrollToOffset: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

const PATH = "/cache/binlogs/Core-1.binlog";
const openFile = vi.fn(() => Promise.resolve());

beforeEach(() => {
  openFile.mockClear();
  provideEditorService({ openFile } as unknown as EditorService);
  useProject.setState({ project: { root: "/s", name: "s" } as never });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  provideEditorService(undefined as unknown as EditorService);
  useProject.setState({ project: null });
});

async function show(log: Binlog) {
  const read = vi.spyOn(commands, "buildBinlogRead").mockResolvedValue({ status: "ok", data: log });
  const view = render(
    <div data-editor-focus tabIndex={-1}>
      <BinlogViewer input={{ kind: "binlog", key: `binlog:${PATH}`, path: PATH }} />
    </div>,
  );
  await screen.findByRole("tree");
  expect(read).toHaveBeenCalledWith(PATH);
  return view;
}

const row = (name: string | RegExp) => within(screen.getByRole("tree")).getByRole("treeitem", { name });
const rows = () => within(screen.getByRole("tree")).getAllByRole("treeitem");
const details = () => screen.getByRole("region", { name: "Details" });
const select = (item: HTMLElement) => fireEvent.mouseDown(item);
/** Presses Reload and waits for the log that says `status`. */
async function reload(status: string) {
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await screen.findByText(status);
  await act(async () => {});
}
const press = (key: string) => fireEvent.keyDown(screen.getByRole("tree"), { key });

it("shows how the build went, its errors and its projects", async () => {
  await show(failedLog());
  expect(screen.getByText("Build failed")).toBeTruthy();
  expect(rows().map((r) => r.getAttribute("aria-level"))).toEqual(["1", "2", "1", "2", "2"]);
  row(/^Errors and Warnings/);
  row(/^App\.slnx/);
  // Failed nodes say so to those who do not see the colour.
  row(/^Core\.csproj.*Failed/);
  expect(details().textContent).toContain("Slowest targets");
  expect(details().textContent).toContain("CoreCompile");
});

it("says what the log leaves out", async () => {
  await show({ ...failedLog(), incomplete: true, skipped: 2, truncated: true, errors: 40 });
  expect(screen.getByText("Build not finished")).toBeTruthy();
  for (const text of [
    "The log is incomplete: its build was stopped or is still running.",
    "2 records could not be read and were skipped.",
    "Some messages or items were left out.",
    "Showing 1 of 40 errors.",
  ])
    expect(screen.getByText(text)).toBeTruthy();
});

it("does not show what a stopped build left open as failed", async () => {
  const open = { succeeded: false, durationMs: 0 };
  await show(
    binlog({
      ...open,
      incomplete: true,
      projects: [project(1, "A.csproj", { ...open, targets: [target("Compile", open)] })],
    }),
  );
  expect(row(/^A\.csproj/).textContent).toContain("not finished");
  expect(row(/^Compile/).textContent).toContain("not finished");
  expect(screen.queryByText("Failed")).toBeNull();
});

it("does not claim a failure where the record of a node's end was skipped", async () => {
  const lost = { succeeded: false, durationMs: 0 };
  await show(
    binlog({
      skipped: 1,
      projects: [
        project(1, "A.csproj", { ...lost, targets: [target("Compile", lost)] }),
        project(2, "B.csproj", { ...lost, errors: 1 }),
      ],
    }),
  );
  // Its errors say that it failed.
  row(/^B\.csproj, Failed/);
  expect(row(/^A\.csproj, result unknown$/).textContent).toContain("result unknown");
  select(row(/^Compile, result unknown$/));
  expect(details().textContent).toContain("ResultUnknown");
  expect(details().textContent).not.toContain("Duration");
  expect(screen.queryByText("Failed")).toBeNull();
});

it("shows why a log cannot be read and reads it again", async () => {
  const read = vi
    .spyOn(commands, "buildBinlogRead")
    .mockResolvedValue({ status: "error", error: { kind: "invalid", message: "not a binary log" } as never });
  render(<BinlogViewer input={{ kind: "binlog", key: `binlog:${PATH}`, path: PATH }} />);
  await screen.findByText("not a binary log");
  read.mockResolvedValue({ status: "ok", data: failedLog() });
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await screen.findByRole("tree");
});

it("says in the user's language what is wrong with the file, above the host's reason", async () => {
  const fail = (kind: string) =>
    vi
      .spyOn(commands, "buildBinlogRead")
      .mockResolvedValue({ status: "error", error: { kind, message: "fake.binlog: invalid gzip header" } as never });
  fail("invalidInput");
  render(<BinlogViewer input={{ kind: "binlog", key: `binlog:${PATH}`, path: PATH }} />);
  const reason = await screen.findByText("fake.binlog: invalid gzip header");
  const sentence = "The file is damaged, or it is not a binary log this viewer can read.";
  expect(reason.previousElementSibling?.textContent).toBe(sentence);
  fail("notFound");
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await screen.findByText("File not found");
  fail("io");
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(screen.queryByText("File not found")).toBeNull());
  expect(screen.getByText("fake.binlog: invalid gzip header")).toBeTruthy();
});

it("says in the user's language that the project is restricted, until it is trusted", async () => {
  const message = "Project is in Restricted Mode. Trust the project to enable execution.";
  const said = /^Il progetto è in modalità con restrizioni\. Considera attendibile il progetto/;
  const read = vi
    .spyOn(commands, "buildBinlogRead")
    .mockResolvedValue({ status: "error", error: { kind: "unavailable", message } as never });
  await setLocale("it");
  try {
    render(<BinlogViewer input={{ kind: "binlog", key: `binlog:${PATH}`, path: PATH }} />);
    await screen.findByText(said);
    expect(screen.queryByText(message)).toBeNull();
    read.mockResolvedValue({ status: "ok", data: failedLog() });
    emitLocalIdeEvent({ type: "projectTrustChanged", root: "/s", trusted: true });
    await screen.findByRole("tree");
  } finally {
    await setLocale("en");
  }
});

it("marks the errors and warnings by the worst of them", async () => {
  /** The pictures in a row: a node's icon is the last. */
  const icon = (name: RegExp) => [...row(name).querySelectorAll("svg")].at(-1)!.innerHTML;
  const warning = message("unused", { severity: "warning" });
  const view = await show(binlog({ diagnostics: [warning] }));
  expect(icon(/^Errors and Warnings/)).toBe(icon(/^unused/));
  view.unmount();
  await show(binlog({ diagnostics: [warning, message("missing", { severity: "error" })] }));
  expect(icon(/^Errors and Warnings/)).toBe(icon(/^missing/));
});

/** The log of `failedLog` once it is fixed: other ids, and one more target before the others. */
const fixedLog = () =>
  binlog({
    projects: [
      project(11, "App.slnx", { targets: [target("Build")] }),
      project(12, "Core.csproj", {
        parent: 11,
        targetFramework: "net10.0",
        targets: [
          target("Restore"),
          target("CoreCompile", { tasks: [task("Csc", { messages: [message("Compiled everything")] })] }),
        ],
      }),
    ],
  });

it("reads a log written again on request, keeping what is open, selected and searched", async () => {
  await show(failedLog());
  select(row(/^Core\.csproj/));
  press("ArrowRight");
  select(row(/^CoreCompile/));
  press("ArrowRight");
  const read = vi.mocked(commands.buildBinlogRead).mockResolvedValue({ status: "ok", data: fixedLog() });
  read.mockClear();
  await reload("Build succeeded");
  expect(read).toHaveBeenCalledExactlyOnceWith(PATH);
  expect(rows().map((r) => r.getAttribute("aria-label")!.split(",")[0])).toEqual([
    "App.slnx",
    "Build",
    "Core.csproj",
    "Restore",
    "CoreCompile",
    "Csc",
  ]);
  expect(row(/^CoreCompile/).getAttribute("aria-selected")).toBe("true");
  // The keyboard goes on from there.
  press("ArrowDown");
  expect(row(/^Csc/).getAttribute("aria-selected")).toBe("true");

  const field = screen.getByRole("textbox", { name: "Search the binary log" });
  fireEvent.change(field, { target: { value: "cs0103" } });
  await screen.findByText("Nothing found");
  read.mockResolvedValue({ status: "ok", data: failedLog() });
  await reload("Build failed");
  expect((field as HTMLInputElement).value).toBe("cs0103");
  const results = await screen.findByRole("listbox", { name: "Search results" });
  await waitFor(() => expect(within(results).getAllByRole("option")).toHaveLength(1));
});

it("goes back to the summary when the selected node is gone", async () => {
  await show(failedLog());
  select(row(/^x does not exist|^CS0103/));
  vi.mocked(commands.buildBinlogRead).mockResolvedValue({ status: "ok", data: fixedLog() });
  await reload("Build succeeded");
  expect(details().textContent).toContain("Slowest targets");
  expect(rows().filter((r) => r.getAttribute("aria-selected") === "true")).toEqual([]);
  press("ArrowDown");
  expect(row(/^App\.slnx/).getAttribute("aria-selected")).toBe("true");
});

it("starts from the top after the summary, once the log is read again", async () => {
  await show(failedLog());
  select(row(/^Core\.csproj/));
  fireEvent.click(screen.getByRole("button", { name: "Summary" }));
  // The same key is another node here.
  const other = binlog({ projects: ["First", "Second", "Third"].map((name, i) => project(i, name)) });
  vi.mocked(commands.buildBinlogRead).mockResolvedValue({ status: "ok", data: other });
  await reload("Build succeeded");
  press("ArrowDown");
  expect(row(/^First/).getAttribute("aria-selected")).toBe("true");
});

it("keeps the log it has when the file cannot be read again, and says so", async () => {
  await show(failedLog());
  vi.mocked(commands.buildBinlogRead).mockResolvedValue({
    status: "error",
    error: { kind: "io", message: "the file is locked" } as never,
  });
  await reload("The log shown is an earlier one: the file could not be read again. the file is locked");
  row(/^Core\.csproj/);
});

it("looks at the file when the tab or the window is back, and when the focus comes in", async () => {
  vi.spyOn(commands, "buildBinlogRead").mockResolvedValue({ status: "ok", data: failedLog() });
  const stamps = vi.spyOn(commands, "fsStamps").mockResolvedValue({ status: "ok", data: ["1:10"] });
  const view = (shown: boolean) => (
    <>
      <button>Terminal</button>
      <EditorShownProvider value={shown}>
        <div data-editor-focus tabIndex={-1}>
          <BinlogViewer input={{ kind: "binlog", key: `binlog:${PATH}`, path: PATH }} />
        </div>
      </EditorShownProvider>
    </>
  );
  const { container, rerender } = render(view(true));
  await screen.findByRole("tree");
  const looks = async (run: () => void) => {
    stamps.mockClear();
    await act(async () => run());
    return stamps.mock.calls.length;
  };
  const back = () => window.dispatchEvent(new Event("focus"));
  expect(await looks(back)).toBe(1);
  expect(await looks(() => rerender(view(false)))).toBe(0);
  expect(await looks(back)).toBe(0);
  expect(await looks(() => rerender(view(true)))).toBe(1);

  screen.getByRole("button", { name: "Terminal" }).focus();
  expect(await looks(() => container.querySelector<HTMLElement>("[data-editor-focus]")!.focus())).toBe(1);
  expect(await looks(() => screen.getByRole("button", { name: "Reload" }).focus())).toBe(0);
  screen.getByRole("button", { name: "Terminal" }).focus();
  expect(await looks(() => screen.getByRole("tree").focus())).toBe(1);

  // As for open documents, the window's return counts unless that is off.
  useProject.setState({ settings: { files: { syncOnFocus: false } } as never });
  expect(await looks(back)).toBe(0);
  useProject.setState({ settings: null });
});

it("shows the text of the log as text", async () => {
  const html = '<img src=x onerror="alert(1)"><a href="https://example.com">see [here](https://example.com)</a>';
  const { container } = await show(
    binlog({
      projects: [
        project(1, html, {
          targets: [target(html, { tasks: [task(html, { commandLine: html, messages: [message(html)] })] })],
        }),
      ],
      messages: [message(html)],
    }),
  );
  for (const key of ["ArrowDown", "ArrowDown", "ArrowRight", "ArrowDown", "ArrowRight", "ArrowDown"]) {
    press(key);
    expect(container.querySelector("img, a, script")).toBeNull();
  }
  expect(details().textContent).toContain(html);
  expect(within(details()).queryByRole("button")).toBeNull();
  expect(openFile).not.toHaveBeenCalled();
});

it("shows projects named like an object's own members", async () => {
  const names = ["constructor", "__proto__", "toString", ""];
  await show(binlog({ projects: names.map((name, i) => project(i, name)) }));
  expect(rows()).toHaveLength(names.length);
});

it("opens the file of a message where it points, on a click only", async () => {
  await show(failedLog());
  select(row(/^x does not exist|^CS0103/));
  const link = within(details()).getByRole("button", { name: "/s/A.cs:3:4" });
  expect(openFile).not.toHaveBeenCalled();
  fireEvent.click(link);
  expect(openFile).toHaveBeenCalledExactlyOnceWith("/s/A.cs", { selection: { line: 2, col: 3 }, focus: true });
});

it("offers no link for a name that is no file, an address or another network share", async () => {
  const files = ["CSC", "https://example.com/a.cs", "\\\\evil\\share\\a.cs", "jdt://contents/A.class"];
  await show(
    binlog({
      succeeded: false,
      errors: files.length,
      diagnostics: files.map((file, i) => message(`error ${i}`, { severity: "error", file, line: 1, col: 1 })),
    }),
  );
  select(row(/^Errors and Warnings/));
  expect(details().textContent).toContain("https://example.com/a.cs");
  expect(within(details()).queryByRole("button")).toBeNull();
  select(row(/^error 2/));
  press("Enter");
  press("F4");
  expect(openFile).not.toHaveBeenCalled();
});

it("is used from the keyboard", async () => {
  const { container } = await show(failedLog());
  act(() => container.querySelector<HTMLElement>("[data-editor-focus]")!.focus());
  expect(document.activeElement).toBe(screen.getByRole("tree"));
  press("Home");
  press("ArrowDown");
  press("Enter");
  expect(openFile).toHaveBeenLastCalledWith("/s/A.cs", { selection: { line: 2, col: 3 }, focus: true });
  press("ArrowDown");
  press("ArrowDown");
  press("ArrowDown");
  press("F4");
  expect(openFile).toHaveBeenLastCalledWith("/s/Core.csproj", { selection: undefined, focus: true });
  // Enter opens a node that has others below it.
  press("Enter");
  row(/^CoreCompile/);
});

it("shows skipped targets on request, with the reason", async () => {
  await show(failedLog());
  select(row(/^Core\.csproj/));
  press("ArrowRight");
  expect(within(screen.getByRole("tree")).queryByText("PrepareForBuild")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Show skipped targets" }));
  expect(row(/^PrepareForBuild/).textContent).toContain("condition false: '$(Fast)' == ''");
});

it("finds text and goes to the node that has it", async () => {
  await show(failedLog());
  const field = screen.getByRole("textbox", { name: "Search the binary log" });
  fireEvent.change(field, { target: { value: "prepare" } });
  expect(screen.getByText("Searching…")).toBeTruthy();
  const results = await screen.findByRole("listbox", { name: "Search results" });
  await waitFor(() => expect(within(results).getAllByRole("option")).toHaveLength(1));
  expect(screen.queryByRole("tree")).toBeNull();
  fireEvent.keyDown(field, { key: "Enter" });
  // A skipped target is shown for it, with everything above it open.
  await waitFor(() => expect(row(/^PrepareForBuild/).getAttribute("aria-selected")).toBe("true"));
  expect((field as HTMLInputElement).value).toBe("");
  expect(document.activeElement).toBe(screen.getByRole("tree"));
  expect(details().textContent).toContain("condition false: '$(Fast)' == ''");

  fireEvent.change(field, { target: { value: "no such text" } });
  await screen.findByText("Nothing found");
  expect(screen.queryByRole("tree")).toBeNull();
  // Behind the results it keeps its size: shown from nothing, its own observers would resize it in turn.
  expect(screen.getByRole("tree", { hidden: true }).closest("[hidden]")).toBeNull();
  fireEvent.keyDown(field, { key: "Escape" });
  expect(document.activeElement).toBe(screen.getByRole("tree"));
});

it("says when there are more results than shown", async () => {
  await show(binlog({ messages: Array.from({ length: 600 }, (_, i) => message(`needle ${i}`)) }));
  fireEvent.change(screen.getByRole("textbox", { name: "Search the binary log" }), { target: { value: "needle" } });
  await screen.findByText("Showing the first 500 results.");
});

it("goes back to the summary", async () => {
  await show(failedLog());
  select(row(/^App\.slnx/));
  expect(details().textContent).not.toContain("Slowest targets");
  fireEvent.click(screen.getByRole("button", { name: "Summary" }));
  expect(details().textContent).toContain("Slowest targets");
});
