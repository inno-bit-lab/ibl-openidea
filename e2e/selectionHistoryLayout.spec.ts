import type { EditorView } from "@codemirror/view";
import { expect, stubDesktop, test } from "./fixtures";

// Fork: History for Selection is a dialog (diff, revision list, commit message), not upstream's
// editor tab with a revision grid; it keeps upstream's backend history and Local Changes row.
test("selection history keeps a full-width diff above a keyboard-resizable revision list", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1140, height: 740 });
  const filename = "QuarterlyCrossBorderSettlementReconciliationProjection.ts";
  const path = `/dev/acme-api/modules/${filename}`;
  const lastMessage = "Introduce the reconciliation projection for pending cross-border merchant settlements";
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    (await import(/* @vite-ignore */ backend))
      .docBackend()
      .files.set(path, "export const pending = 0;\nconst projection = uncommitted;\n");
    const service = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
  }, path);
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("uncommitted");
  await editor.evaluate((el) => {
    const view = (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    const line = view.state.doc.line(2);
    view.dispatch({ selection: { anchor: line.from, head: line.to } });
    view.focus();
  });
  await stubDesktop(page);
  await page.evaluate(
    async ({ path, lastMessage }) => {
      const revisions = Array.from({ length: 22 }, (_, i) => ({
        id: (i + 16).toString(16).padStart(40, "0"),
        shortId: (i + 16).toString(16).padStart(7, "0"),
        author: "Alexandra Reconciliation Coordinator",
        email: "coordinator@example.test",
        timeMs: 1738329600000 - i * 86400000,
        summary: i === 21 ? lastMessage : `Update reconciliation estimate ${22 - i}`,
        path,
        before: `const projection = estimate${21 - i};\n`,
        after: `const projection = estimate${22 - i};\n`,
        beforeLine: 1,
        afterLine: 1,
      }));
      window.__ipc.handlers.cancel_request = () => null;
      window.__ipc.handlers.vcs_block_history_summary = () => ({
        anchor: { commit: revisions[0]!.id, lines: [1, 1] },
        head: "const projection = estimate22;\n",
        diffs: revisions.slice(0, 4),
        rest: revisions.slice(4).map(({ id, shortId, author, email, timeMs, summary }) => ({
          id,
          shortId,
          author,
          email,
          timeMs,
          summary,
          ranges: [{ path, start: 2, end: 2 }],
        })),
      });
      window.__ipc.handlers.vcs_block_history_revisions = (args: unknown) => {
        const { commits } = args as { commits: string[] };
        return revisions.filter((r) => commits.includes(r.id));
      };
      window.__ipc.handlers.vcs_block_history_revisions_at = (args: unknown) => {
        const { spots } = args as { spots: { id: string }[] };
        const ids = new Set(spots.map((s) => s.id));
        return revisions.filter((r) => ids.has(r.id));
      };
      const actions = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actions)).executeAction("vcs.showHistoryForSelection");
    },
    { path, lastMessage },
  );

  const dialog = page.getByRole("dialog", { name: "History for Selection", exact: true });
  const diff = dialog.locator(".cm-mergeView");
  await expect(diff).toContainText("uncommitted");
  const revisions = dialog.getByRole("listbox", { name: "Selection revisions", exact: true });
  await expect(revisions).toBeVisible();
  await expect(revisions.getByRole("option")).toHaveCount(23);
  await expect(revisions.getByRole("option", { selected: true })).toContainText("Local Changes");
  const preview = (await diff.boundingBox())!;
  const list = (await revisions.boundingBox())!;
  expect(list.y).toBeGreaterThanOrEqual(preview.y + preview.height - 1);
  expect(preview.width).toBeGreaterThanOrEqual(list.width - 2);

  const columns = ["Version", "Date", "Author", "Commit Message"].map((label) =>
    dialog.getByText(label, { exact: true }),
  );
  for (const column of columns) await expect(column).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "Changes only" })).toBeChecked();

  // The first split handle (between the diff and the list); the diff's own pane divider is vertical.
  const divider = dialog.locator('[role="separator"][aria-orientation="horizontal"]').first();
  await expect(divider).toBeVisible();
  expect((await divider.boundingBox())!.y).toBeLessThan(list.y);
  const initial = (await divider.boundingBox())!.y;
  await divider.focus();
  await divider.press("ArrowUp");
  await expect.poll(async () => (await divider.boundingBox())!.y).toBeLessThan(initial);
  expect((await revisions.boundingBox())!.height).toBeGreaterThan(list.height);
  await expect(revisions.getByRole("option", { selected: true })).toContainText("Local Changes");

  await revisions.focus();
  await revisions.press("End");
  const last = revisions.getByRole("option", { selected: true });
  // The row chosen with the keyboard is scrolled into the list's view.
  await expect(last).toBeInViewport();
  await expect(last.getByTitle(lastMessage, { exact: true })).toHaveText(lastMessage);
  await expect(diff).toContainText("estimate1");
  await expect(dialog.getByText("Commit Message:", { exact: true })).toBeVisible();
  const subject = (await columns[3]!.boundingBox())!;
  expect(
    Math.abs(subject.x - (await last.getByTitle(lastMessage, { exact: true }).boundingBox())!.x),
  ).toBeLessThanOrEqual(1);

  // A narrow window: the dialog fits, keeps the diff above the list and does not scroll sideways.
  await page.setViewportSize({ width: 490, height: 620 });
  await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeInViewport({ ratio: 1 });
  await expect.poll(async () => (await dialog.boundingBox())!.width).toBeLessThanOrEqual(490);
  const narrowDiff = (await diff.boundingBox())!;
  const narrowList = (await revisions.boundingBox())!;
  expect(narrowList.y).toBeGreaterThanOrEqual(narrowDiff.y + narrowDiff.height - 1);
  expect(narrowDiff.width).toBeGreaterThanOrEqual(narrowList.width - 2);
  expect(await revisions.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});
