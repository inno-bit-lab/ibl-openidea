/**
 * The Parallel Stacks view of the Debug tool window: all threads' stacks of a suspended session as
 * one graph (see `model.ts`). The selected thread's path is highlighted; clicking a frame selects
 * that thread and frame, and the header of a shared box offers each of its threads.
 */
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { EmptyState, Icon, Menu, Spinner } from "@/ui";
import { selectFrame, selectThread, useDebug, type DebugSession } from "../state";
import {
  buildStacks,
  HEADER_HEIGHT,
  layoutStacks,
  MARGIN,
  ROW_HEIGHT,
  shortName,
  threadNames,
  type StackBox,
  type ThreadStack,
} from "./model";
import styles from "./ParallelStacks.module.css";

/** Threads fetched at most; an app with thousands would take too long. */
const MAX_THREADS = 64;

/** The frames of a thread that the debugger gives at most: `MAX_FRAMES` of `stack_trace` in `ide-dap`. */
const MAX_FRAMES = 400;

interface Loaded {
  stacks: ThreadStack[];
  /** Threads of the program, including those past `MAX_THREADS`. */
  total: number;
  /** Why a stack, or the thread list, could not be read. */
  error: string | null;
}

async function loadStacks(session: DebugSession): Promise<Loaded> {
  let error: string | null = null;
  const failed = <T,>(fallback: T) => {
    return (e: unknown) => {
      error ??= e instanceof Error ? e.message : String(e);
      return fallback;
    };
  };
  // `session.threads` can still hold the previous stop's list: a stop loads it last.
  const threads = await call(commands.debugThreads(session.id)).catch(failed(session.threads));
  // The thread being debugged is drawn however late in the list it is.
  const rank = (id: number) => (id === session.stoppedThread ? 0 : id === session.selectedThread ? 1 : 2);
  const drawn = threads.toSorted((a, b) => rank(a.id) - rank(b.id)).slice(0, MAX_THREADS);
  const stacks = await Promise.all(
    drawn.map(async (t) => ({
      threadId: t.id,
      threadName: t.name,
      frames: await call(commands.debugStackTrace(session.id, t.id)).catch(failed([])),
    })),
  );
  return { stacks: stacks.filter((s) => s.frames.length), total: threads.length, error };
}

/** Selects `threadId` and its frame at `index` (innermost 0). */
async function goToFrame(sessionId: number, threadId: number, index: number) {
  const before = useDebug.getState().sessions[sessionId];
  if (before?.selectedThread !== threadId) {
    const { stopSeq } = useDebug.getState();
    await selectThread(sessionId, threadId);
    // Another frame was clicked, or the program moved on: `index` belongs to the old stack.
    const after = useDebug.getState();
    const session = after.sessions[sessionId];
    if (session?.selectedThread !== threadId || session.stops !== before?.stops || after.stopSeq !== stopSeq) return;
  }
  const frame = useDebug.getState().sessions[sessionId]?.frames[index];
  if (frame) selectFrame(sessionId, frame.id);
}

/** Where to scroll along one axis for a box: nowhere if all of it shows, else to its middle, or its start if larger. */
function scrollTo(scrolled: number, view: number, start: number, size: number): number {
  if (start >= scrolled && start + size <= scrolled + view) return scrolled;
  return Math.max(0, start - Math.max(MARGIN, (view - size) / 2));
}

/** The header of a box several threads are in: a menu of them, each leading to its innermost frame there. */
function ThreadsHeader({ box, names, session }: { box: StackBox; names: string[]; session: DebugSession }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        ref={button}
        type="button"
        className={clsx(styles.header, styles.threads)}
        style={{ height: HEADER_HEIGHT }}
        title={names.join("\n")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {tx`${names.length} Threads`}
        <Icon name="chevron-down" size={12} />
      </button>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={button}
        aria-label="Threads"
        items={box.threads.map((id, i) => ({
          label: names.filter((n) => n === names[i]).length > 1 ? `${names[i]} #${id}` : names[i]!,
          verbatim: true,
          checked: id === session.selectedThread,
          run: () => void goToFrame(session.id, id, box.frames.at(-1)!.indexByThread.get(id)!),
        }))}
      />
    </>
  );
}

export function ParallelStacks({ session }: { session: DebugSession }) {
  // A new stop means new stacks, and so does a held thread resuming: `stopSeq` moves when the
  // selection leaves it, the held list when it was another one.
  const stopSeq = useDebug((s) => s.stopSeq);
  const held = session.suspendedThreads?.map((t) => t.id).join();
  const key = `${session.id}:${session.stops}:${stopSeq}:${held}`;
  const [loaded, setLoaded] = useState<(Loaded & { key: string }) | null>(null);
  const paused = session.status === "paused";
  // The latest session, read when `key` says the stacks changed.
  const load = useEffectEvent(() => loadStacks(session));
  useEffect(() => {
    if (!paused) return;
    let live = true;
    void load().then((result) => {
      if (live) setLoaded({ key, ...result });
    });
    return () => {
      live = false;
    };
  }, [key, paused]);
  const current = paused && loaded?.key === key ? loaded : null;
  const layout = useMemo(() => (current ? layoutStacks(buildStacks(current.stacks)) : null), [current]);
  const selected = session.selectedThread;
  const selectedIndex = session.frames.findIndex((f) => f.id === session.selectedFrame);

  // Callers are at the bottom, so a short stack can start out of sight. Once for each stop:
  // from then on the view is the user's, also when the stacks are read again.
  const canvas = useRef<HTMLDivElement>(null);
  const scrolled = useRef<{ stops: number; left: number; top: number } | null>(null);
  const showSelected = useEffectEvent(() => {
    const el = canvas.current;
    if (el && scrolled.current?.stops === session.stops) {
      el.scrollLeft = scrolled.current.left;
      el.scrollTop = scrolled.current.top;
      return;
    }
    const index = Math.max(0, selectedIndex);
    const box = layout?.boxes.find(
      (p) => selected != null && p.box.frames.some((f) => f.indexByThread.get(selected) === index),
    );
    if (!el) return;
    if (box) {
      el.scrollLeft = scrollTo(el.scrollLeft, el.clientWidth, box.x, box.width);
      el.scrollTop = scrollTo(el.scrollTop, el.clientHeight, box.y, box.height);
    }
    // There is no scroll event if the box was in view.
    scrolled.current = { stops: session.stops, left: el.scrollLeft, top: el.scrollTop };
  });
  useLayoutEffect(() => showSelected(), [layout]);

  if (!paused)
    return <EmptyState className={styles.empty} title="Parallel stacks are shown while the program is suspended" />;
  if (!current || !layout) return <Spinner size={16} />;
  const { stacks, total, error } = current;
  if (!layout.boxes.length)
    return (
      <EmptyState
        className={styles.empty}
        title={error === null ? "No threads" : tx`Could not load the frames: ${current.error}`}
      />
    );
  const byId = new Map(layout.boxes.map((p) => [p.box.id, p]));
  return (
    <div className={styles.root}>
      {(total > MAX_THREADS || (error !== null && stacks.length < total)) && (
        <div className={styles.note}>{tx`Showing ${stacks.length} of ${total} threads`}</div>
      )}
      {stacks.some((s) => s.frames.length >= MAX_FRAMES) && (
        <div className={styles.note}>{tx`Only the innermost ${MAX_FRAMES} frames of a thread are shown`}</div>
      )}
      <div
        ref={canvas}
        className={styles.canvas}
        onScroll={({ currentTarget: el }) => {
          scrolled.current = { stops: session.stops, left: el.scrollLeft, top: el.scrollTop };
        }}
      >
        <div className={styles.graph} style={{ width: layout.width, height: layout.height }}>
          <svg className={styles.edges} width={layout.width} height={layout.height} aria-hidden>
            {layout.boxes.map((p) => {
              const parent = p.parent ? byId.get(p.parent) : null;
              if (!parent) return null;
              const x1 = p.x + p.width / 2;
              const y1 = p.y + p.height;
              const x2 = Math.min(Math.max(x1, parent.x + 12), parent.x + parent.width - 12);
              const y2 = parent.y;
              const mid = (y1 + y2) / 2;
              return (
                <path
                  key={p.box.id}
                  d={`M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2}`}
                  className={clsx(
                    styles.edge,
                    selected != null && p.box.threads.includes(selected) && styles.edgeCurrent,
                  )}
                />
              );
            })}
          </svg>
          {layout.boxes.map((p) => {
            const names = threadNames(p.box, stacks);
            const mine = selected != null && p.box.threads.includes(selected);
            const target = mine ? selected! : p.box.threads[0]!;
            return (
              <div
                key={p.box.id}
                role="group"
                aria-label={names.join(", ")}
                className={clsx(styles.box, mine && styles.current)}
                style={{ left: p.x, top: p.y, width: p.width, height: p.height }}
              >
                {names.length === 1 ? (
                  <div className={styles.header} style={{ height: HEADER_HEIGHT }} title={names[0]}>
                    {names[0]}
                  </div>
                ) : (
                  <ThreadsHeader box={p.box} names={names} session={session} />
                )}
                {[...p.box.frames].reverse().map((f) => {
                  const index = f.indexByThread.get(target)!;
                  const line = f.lines.get(target);
                  const active = mine && index === selectedIndex;
                  const where = f.path ? `${basename(f.path)}:${(line ?? 0) + 1}` : "";
                  return (
                    <button
                      key={index}
                      type="button"
                      aria-current={active || undefined}
                      className={clsx(styles.frame, active && styles.active)}
                      style={{ height: ROW_HEIGHT }}
                      title={where ? `${f.name}\n${where}` : f.name}
                      onClick={() => void goToFrame(session.id, target, index)}
                    >
                      {shortName(f.name)}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
