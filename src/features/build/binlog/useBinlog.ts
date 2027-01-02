/**
 * The log of a viewer: read when it opens, when asked, and when its file has been written again. The
 * watcher tells of that, but not for a file outside the project or one that Git ignores, as it does
 * logs by the usual `.gitignore` of a .NET project: those are looked at when the user comes back.
 */
import { useEffect, useRef, useState } from "react";
import type { Binlog } from "@/bindings";
import { call, commands, IpcError, onIdeEvent } from "@/platform/ipc";
import { insideAnyOf } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { usePaneShown } from "@/workbench/contributions";

export interface BinlogState {
  /** The last log read; it stays while the file is read again, and when that fails. */
  log: Binlog | null;
  /** Why the last read failed. */
  error: string | null;
  errorKind?: IpcError["kind"];
  reading: boolean;
}

const START: BinlogState = { log: null, error: null, reading: true };

/** How long a file is left alone after a change; one that is written all the time reports a change every second. */
const QUIET_MS = 2_000;
/** How many times as long as it took a change waits after a read, for a build that writes its log now and then. */
const REST = 4;

export interface BinlogFollower {
  /** Reads the log now. */
  reload(): void;
  /** Reads the log if its file is not the one that was read last. */
  check(): void;
  stop(): void;
}

/** Reads the log at `path` and follows its file, telling `show` what there is. */
export function followBinlog(path: string, show: (state: BinlogState) => void): BinlogFollower {
  let state = START;
  let newest = 0;
  let restedAt = 0;
  /** The file's stamp when the last read began, once known. */
  let stamped: string | null | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Changes when a wait starts or ends, so that an earlier one goes no further. */
  let turn = 0;
  const set = (patch: Partial<BinlogState>) => show((state = { ...state, ...patch }));

  /** The file's time and size; null when it is gone, undefined when the host does not say. */
  const stamp = async () => {
    try {
      return (await call(commands.fsStamps([path])))[0] ?? null;
    } catch {
      return undefined;
    }
  };
  const endWait = () => {
    clearTimeout(timer);
    timer = undefined;
    return ++turn;
  };
  const read = async () => {
    endWait();
    const mine = ++newest;
    const from = performance.now();
    if (!state.reading) set({ reading: true });
    // Asked first: what is written during the read gives another one.
    stamped = undefined;
    const now = await stamp();
    if (mine !== newest) return;
    stamped = now;
    const patch = await call(commands.buildBinlogRead(path)).then(
      (log) => ({ log, error: null, errorKind: undefined }),
      (e: unknown) => ({
        error: e instanceof Error ? e.message : String(e),
        errorKind: e instanceof IpcError ? e.kind : undefined,
      }),
    );
    if (mine !== newest) return;
    restedAt = performance.now() + REST * (performance.now() - from);
    set({ ...patch, reading: false });
  };
  /** Reads the log once its file is quiet: no event came, and it is still as `seen` when no events do. */
  const wait = (seen?: string | null) => {
    const mine = endWait();
    timer = setTimeout(
      async () => {
        const now = seen === undefined ? seen : await stamp();
        if (mine !== turn) return;
        if (state.reading || (now !== undefined && now !== seen)) wait(now);
        else void read();
      },
      Math.max(QUIET_MS, restedAt - performance.now()),
    );
  };
  const off = onIdeEvent("fsChanged", (e) => {
    if (insideAnyOf([...e.created, ...e.modified, ...e.removed])(path)) wait();
  });
  // The host reads no log in Restricted Mode.
  const offTrust = onIdeEvent("projectTrustChanged", (e) => {
    if (e.trusted && e.root === useProject.getState().project?.root) void read();
  });
  void read();
  return {
    reload: () => void read(),
    check: () => {
      if (stamped === undefined || timer !== undefined) return;
      const mine = turn;
      void stamp().then((now) => {
        if (mine === turn && now !== undefined && now !== stamped) wait(now);
      });
    },
    stop: () => {
      off();
      offTrust();
      endWait();
      newest++;
    },
  };
}

export function useBinlog(path: string): BinlogState & { reload: () => void; check: () => void } {
  const [state, setState] = useState(START);
  const follower = useRef<BinlogFollower | null>(null);
  const shown = usePaneShown();
  useEffect(() => {
    const started = followBinlog(path, setState);
    follower.current = started;
    return started.stop;
  }, [path]);
  useEffect(() => {
    if (!shown) return;
    const check = () => follower.current?.check();
    const onFocus = () => {
      if (useProject.getState().settings?.files?.syncOnFocus !== false) check();
    };
    check();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [shown]);
  return { ...state, reload: () => follower.current?.reload(), check: () => follower.current?.check() };
}
