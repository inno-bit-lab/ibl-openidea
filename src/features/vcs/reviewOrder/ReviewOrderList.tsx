/** The files of a comparison in the order an agent proposes to review them, riskiest first. */
import clsx from "clsx";
import { Fragment, memo, useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ChangedFile } from "@/bindings";
import { tx } from "@/platform/i18n";
import { Checkbox, Icon } from "@/ui";
import type { DiffData } from "../diffInput";
import { useDiffSource } from "../diffSource";
import { baseName, dirName } from "../model";
import { groupByReview, type RatedFile, type ReviewOrder, type Risk } from "./model";
import styles from "./ReviewOrder.module.css";

const riskLabel = (risk: Risk): string =>
  ({
    high: tx("High risk"),
    medium: tx("Medium risk"),
    low: tx("Low risk"),
    trivial: tx("Trivial"),
  })[risk];

const riskStyle: Record<Risk, string | undefined> = {
  high: styles.high,
  medium: styles.medium,
  low: undefined,
  trivial: undefined,
};

const Row = memo(function Row({
  path,
  rated,
  counts,
  read,
  current,
  viewed,
  onViewed,
  onOpen,
}: {
  path: string;
  rated: RatedFile | null;
  counts: ReviewOrder["counts"][string] | undefined;
  /** False when the agent got the name only: what it says of the change is a guess. */
  read: boolean;
  current: boolean;
  viewed: boolean;
  onViewed: (path: string, viewed: boolean) => void;
  onOpen: (path: string) => void;
}) {
  const folder = dirName(path);
  return (
    <li className={clsx(styles.row, current && styles.current)}>
      <button
        type="button"
        className={styles.path}
        data-review-path
        title={path}
        aria-label={path}
        aria-current={current || undefined}
        onClick={() => onOpen(path)}
      >
        <span>
          {baseName(path)
            .split(".")
            .map((part, i, parts) => (
              <Fragment key={parts.slice(0, i + 1).join(".")}>
                {i > 0 && (
                  <>
                    <wbr />.
                  </>
                )}
                {part}
              </Fragment>
            ))}
        </span>{" "}
        {folder && (
          <span className={styles.dir}>
            {folder.split("/").map((part, i, parts) => (
              <Fragment key={parts.slice(0, i + 1).join("/")}>
                {i > 0 && (
                  <>
                    /<wbr />
                  </>
                )}
                {part}
              </Fragment>
            ))}
          </span>
        )}
      </button>
      <div className={styles.meta}>
        {rated && <span className={clsx(styles.risk, riskStyle[rated.risk])}>{riskLabel(rated.risk)}</span>}
        {counts && (
          <>
            <span className={styles.added}>+{counts.added}</span>
            <span className={styles.removed}>−{counts.removed}</span>
          </>
        )}
        <Checkbox
          className={styles.viewed}
          checked={viewed}
          onChange={(checked) => onViewed(path, checked)}
          label={tx("Viewed")}
          aria-label={tx`Viewed: ${path}`}
        />
      </div>
      {read && rated?.summary && <div className={styles.summary}>{rated.summary}</div>}
      {read && rated?.focus && <div className={styles.focus}>{tx`Check: ${rated.focus}`}</div>}
      {!read && (
        <div className={styles.note}>
          {rated ? tx("Rated from the file name only") : tx("Only the file name was sent")}
        </div>
      )}
    </li>
  );
});

export function ReviewOrderList({
  order,
  files,
  current,
  viewed,
  onViewed,
  onOpen,
  diffRoot,
  diffOf,
  onFocusLost,
}: {
  order: ReviewOrder;
  files: readonly ChangedFile[];
  /** The path of the file whose diff is in front. */
  current: string | null;
  viewed: readonly string[];
  onViewed: (path: string, viewed: boolean) => void;
  /** `paths` is the whole order, folded files included; `index` the file to show. */
  onOpen: (paths: string[], index: number) => void;
  /** The element whose Show Diff actions the list answers while it is up. */
  diffRoot: RefObject<Element | null>;
  diffOf: (paths: string[], index: number) => DiffData | null;
  /** The list goes away with the focus in it. */
  onFocusLost: () => void;
}) {
  const [showTrivial, setShowTrivial] = useState(false);
  const groups = groupByReview(files, order);
  // The current file moving to a folded one (Next File) unfolds them.
  const [followed, setFollowed] = useState<string | null>(null);
  if (current !== followed) {
    setFollowed(current);
    if (groups.trivial.some((e) => e.file.path === current)) setShowTrivial(true);
  }
  const paths = [...groups.code, ...groups.tests, ...groups.unrated, ...groups.trivial].map((e) => e.file.path);
  const nameOnly = new Set(order.nameOnly);
  const seen = new Set(viewed);

  const at = () => Math.max(0, paths.indexOf(current ?? ""));
  useDiffSource(diffRoot, { diff: () => diffOf(paths, at()), show: () => onOpen(paths, at()) });

  // The same two functions for every render, so that a mark or a Next File redraws its rows only.
  const latest = useRef({ paths, onViewed, onOpen, onFocusLost });
  useLayoutEffect(() => {
    latest.current = { paths, onViewed, onOpen, onFocusLost };
  });
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = root.current!;
    return () => {
      if (list.contains(list.ownerDocument.activeElement)) latest.current.onFocusLost();
    };
  }, []);
  useLayoutEffect(() => {
    root.current
      ?.querySelector("[data-review-path][aria-current]")
      ?.closest("li")
      ?.scrollIntoView({ block: "nearest" });
  }, [current]);
  const view = useCallback((path: string, checked: boolean) => latest.current.onViewed(path, checked), []);
  const open = useCallback(
    (path: string) => latest.current.onOpen(latest.current.paths, latest.current.paths.indexOf(path)),
    [],
  );
  const row = ({ file: { path }, rated }: { file: ChangedFile; rated: RatedFile | null }) => (
    <Row
      key={path}
      path={path}
      rated={rated}
      counts={order.counts[path]}
      read={!nameOnly.has(path)}
      current={current === path}
      viewed={seen.has(path)}
      onViewed={view}
      onOpen={open}
    />
  );

  const group = (title: string, entries: typeof groups.code) =>
    entries.length > 0 && (
      <section>
        <h3 className={styles.heading}>{`${title} (${entries.length})`}</h3>
        <ul className={styles.list}>{entries.map(row)}</ul>
      </section>
    );

  return (
    <div className={styles.root} ref={root}>
      {order.summary && <p className={styles.overview}>{order.summary}</p>}
      {order.unseen > 0 && (
        <p className={styles.note}>
          {order.unseen === 1 ? tx("The agent did not see 1 file") : tx`The agent did not see ${order.unseen} files`}
        </p>
      )}
      {group(tx("Code"), groups.code)}
      {group(tx("Tests"), groups.tests)}
      {group(tx("Not rated"), groups.unrated)}
      {groups.trivial.length > 0 && (
        <section>
          <h3 className={styles.heading}>
            <button
              type="button"
              className={styles.fold}
              aria-expanded={showTrivial}
              onClick={() => setShowTrivial(!showTrivial)}
            >
              <Icon name={showTrivial ? "chevron-down" : "chevron-right"} size={12} />
              {tx`Trivial changes (${groups.trivial.length})`}
            </button>
          </h3>
          {showTrivial && <ul className={styles.list}>{groups.trivial.map(row)}</ul>}
        </section>
      )}
    </div>
  );
}
