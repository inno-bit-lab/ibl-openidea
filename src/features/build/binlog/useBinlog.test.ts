import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import type { Binlog } from "@/bindings";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { binlog } from "./testLog";
import { followBinlog, type BinlogState } from "./useBinlog";

const PATH = "C:/s/msbuild.binlog";
type Answer = Awaited<ReturnType<typeof commands.buildBinlogRead>>;

let read: MockInstance<typeof commands.buildBinlogRead>;
let stamps: MockInstance<typeof commands.fsStamps>;
let answers: Array<(answer: Answer) => void>;
let state: BinlogState | null;
let log: ReturnType<typeof followBinlog>;

const changed = (over: { created?: string[]; modified?: string[]; removed?: string[] } = { modified: [PATH] }) =>
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], ...over });
const flush = () => vi.advanceTimersByTimeAsync(0);
/** The file's time and size, as the host tells them; null when there is none. */
const stamp = (value: string | null) => stamps.mockResolvedValue({ status: "ok", data: [value] });
/** Looks at the file, as when the tab becomes active, and lets `ms` pass. */
async function check(ms = 0) {
  log.check();
  await vi.advanceTimersByTimeAsync(ms);
}
/** Answers the `n`th read. */
async function answer(n: number, data: Binlog | string) {
  answers[n]!(
    typeof data === "string"
      ? { status: "error", error: { kind: "io", message: data } as never }
      : { status: "ok", data },
  );
  await flush();
}

beforeEach(async () => {
  vi.useFakeTimers();
  answers = [];
  state = null;
  stamps = vi.spyOn(commands, "fsStamps");
  stamp("1:10");
  read = vi.spyOn(commands, "buildBinlogRead").mockImplementation(() => new Promise((done) => answers.push(done)));
  log = followBinlog(PATH, (s) => (state = s));
  await flush();
});
afterEach(() => {
  log.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("reads a changed file once, when nothing has written to it for a while", async () => {
  const [first, second] = [binlog(), binlog()];
  await answer(0, first);
  expect(state).toEqual({ log: first, error: null, reading: false });
  // As the watcher reports a file that is written all the time.
  for (let i = 0; i < 20; i++) {
    changed();
    // oxlint-disable-next-line no-await-in-loop -- one second after the other
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(2);
  // The log it has stays until then.
  expect(state).toEqual({ log: first, error: null, reading: true });
  await answer(1, second);
  expect(state).toEqual({ log: second, error: null, reading: false });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("follows its own file only, also when it is replaced", async () => {
  await answer(0, binlog());
  read.mockResolvedValue({ status: "ok", data: binlog() });
  const reads = async (over: Parameters<typeof changed>[0]) => {
    read.mockClear();
    changed(over);
    await vi.advanceTimersByTimeAsync(10_000);
    return read.mock.calls.length;
  };
  expect(await reads({ modified: ["C:/s/other.binlog", "C:/s/msbuild.binlog.txt"] })).toBe(0);
  expect(await reads({ created: [PATH] })).toBe(1);
  expect(await reads({ removed: ["C:/s"] })).toBe(1);
});

it("reads a log that takes long to read less often", async () => {
  await vi.advanceTimersByTimeAsync(3_000);
  await answer(0, binlog());
  changed();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("lets a read that runs end before a change starts another", async () => {
  changed();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(1);
  await answer(0, binlog());
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("reads at once when asked, and drops the answer to an earlier read", async () => {
  const [older, newer] = [binlog(), binlog()];
  log.reload();
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  await answer(1, newer);
  await answer(0, older);
  expect(state).toEqual({ log: newer, error: null, reading: false });
  log.reload();
  await flush();
  log.reload();
  await flush();
  await answer(2, "too early");
  expect(state).toMatchObject({ log: newer, error: null, reading: true });
  await answer(3, older);
  expect(state!.log).toBe(older);
});

it("keeps the log it has when the file cannot be read again", async () => {
  await answer(0, "not a binary log");
  expect(state).toEqual({ log: null, error: "not a binary log", errorKind: "io", reading: false });
  const good = binlog();
  log.reload();
  await flush();
  await answer(1, good);
  log.reload();
  await flush();
  await answer(2, "locked");
  expect(state).toEqual({ log: good, error: "locked", errorKind: "io", reading: false });
  log.reload();
  await flush();
  await answer(3, good);
  expect(state).toEqual({ log: good, error: null, reading: false });
});

it("reads a log again that was written without an event, once it is looked at", async () => {
  const [first, second] = [binlog(), binlog()];
  await answer(0, first);
  expect(stamps).toHaveBeenCalledWith([PATH]);
  await check(60_000);
  expect(read).toHaveBeenCalledTimes(1);

  stamp("2:10");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(1);
  await check(1_000);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(read).toHaveBeenCalledTimes(2);
  await answer(1, second);
  expect(state).toEqual({ log: second, error: null, reading: false });
  await check(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("waits for a build that still writes a log it hears nothing of", async () => {
  await answer(0, binlog());
  for (let i = 0; i < 20; i++) {
    stamp(`2:${i}`);
    // oxlint-disable-next-line no-await-in-loop -- one second after the other
    await check(1_000);
  }
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("notices what was written while it was reading", async () => {
  stamp("2:10");
  await answer(0, binlog());
  await check(10_000);
  expect(read).toHaveBeenCalledTimes(2);
  // A look while a read runs adds none, and an earlier answer is dropped as ever.
  log.reload();
  await flush();
  await check(10_000);
  expect(read).toHaveBeenCalledTimes(3);
  const newer = binlog();
  await answer(2, newer);
  await answer(1, binlog());
  expect(state!.log).toBe(newer);
});

it("says that a log is gone once, and leaves one alone that it cannot ask about", async () => {
  await answer(0, binlog());
  stamps.mockResolvedValue({ status: "error", error: { kind: "io", message: "no answer" } as never });
  await check(10_000);
  expect(read).toHaveBeenCalledTimes(1);
  stamp(null);
  await check(10_000);
  expect(read).toHaveBeenCalledTimes(2);
  await answer(1, "no such file");
  await check(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("reads the log again at once when its project is trusted", async () => {
  useProject.setState({ project: { root: "C:/s", name: "s" } as never });
  await answer(0, "Project is in Restricted Mode. Trust the project to enable execution.");
  const trust = (trusted: boolean, root = "C:/s") => emitLocalIdeEvent({ type: "projectTrustChanged", root, trusted });
  trust(true, "C:/other");
  await flush();
  expect(read).toHaveBeenCalledTimes(1);
  trust(true);
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  const good = binlog();
  await answer(1, good);
  expect(state).toEqual({ log: good, error: null, reading: false });
  // Trust withdrawn: the log on screen stays as it is.
  trust(false);
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  log.stop();
  trust(true);
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  useProject.setState({ project: null });
});

it("ends with its tab", async () => {
  await answer(0, binlog());
  const last = state;
  changed();
  log.reload();
  await flush();
  log.stop();
  await answer(1, binlog());
  changed();
  stamp("2:10");
  await check(60_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(state).toMatchObject({ log: last!.log });
});
