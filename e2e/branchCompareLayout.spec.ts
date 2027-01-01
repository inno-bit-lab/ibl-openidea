/**
 * Fork: Compare with Current opens the fork's two-pane Compare editor (`CompareBranches.tsx`); upstream's
 * `BranchComparisonEditor` is kept compiling but is not opened (owner, 2026-12-14). Same guarantees as
 * upstream's spec, on the fork editor: one editor tab per comparison, two commit ranges with their own
 * selection and filter, a resizable divider, and the branch diff of the whole comparison.
 */
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("Branch comparison reuses one editor tab and keeps both commit ranges independent", async ({
  workbench: page,
}) => {
  const branch = "feature/settlement-reconciliation-and-international-ledger-reporting";
  const current = "feature/review-quarterly-settlement-audit";
  const incomingSubject = "Keep regional settlement references stable during the report export";
  const outgoingSubject = "Preserve the audit trail for settlement retries";
  await page.setViewportSize({ width: 1120, height: 760 });
  await stubDesktop(page);
  await page.evaluate(
    async ({ branch, current, incomingSubject, outgoingSubject }) => {
      const root = "/dev/acme-api";
      const branchInfo = {
        head: current,
        headCommit: "b".repeat(40),
        upstream: null,
        ahead: 0,
        behind: 0,
        operation: null,
      };
      const entry = (letter: string, summary: string) => ({
        id: letter.repeat(40),
        shortId: letter.repeat(8),
        parents: ["a".repeat(40)],
        refs: [],
        summary,
        message: summary + "\n\nUpdate the audit report context.",
        author: "Sam Rivera",
        email: "sam@example.invalid",
        timeMs: 1795100000000,
      });
      const h = window.__ipc.handlers;
      h.vcs_roots = () => [{ root, ...branchInfo }];
      h.vcs_branch_info = () => branchInfo;
      h.vcs_status = () => [];
      h.vcs_branches = () => [];
      h.vcs_log_refs = () => ({});
      h.vcs_config_get = () => null;
      h.vcs_commit_files = () => [];
      h.vcs_diff_revisions = () => [{ path: "src/ledger.ts", kind: "modified", oldPath: null }];
      h.vcs_log_details_batch = ({ revisions }) =>
        (revisions as string[]).map(() => ({ message: "", containingBranches: [], signature: "N" }));
      // The fork editor asks each pane's range by full ref, of the branch and of the one current at the start.
      const [ours, theirs] = [`refs/heads/${current}`, `refs/heads/${branch}`];
      h.vcs_log = ({ query }) => {
        const { range, skip, text } = query as { range: string | null; skip: number; text: string | null };
        if (skip) return [];
        const rows =
          range === `${ours}..${theirs}`
            ? [entry("c", incomingSubject)]
            : range === `${theirs}..${ours}`
              ? [entry("b", outgoingSubject)]
              : [];
        return text ? rows.filter((commit) => commit.summary.includes(text)) : rows;
      };
      h.window_open_comparison = () => null;
      const store = "/src/features/vcs/store.ts";
      const { useVcs } = await import(/* @vite-ignore */ store);
      useVcs.setState({ available: true, root, repo: root, roots: [root], branch: branchInfo });
      const path = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ path);
      const target = { name: branch, rev: `refs/heads/${branch}` };
      await executeAction("vcs.log.compareBranches", target);
      await executeAction("vcs.log.compareBranches", target);
    },
    { branch, current, incomingSubject, outgoingSubject },
  );
  await expect(page.getByRole("tab", { name: `Compare: ${branch} and ${current}` })).toHaveCount(1);
  const incoming = page.getByRole("listbox", { name: `Commits in ${branch} not in ${current}` });
  const outgoing = page.getByRole("listbox", { name: `Commits in ${current} not in ${branch}` });
  await expect(incoming.getByText(incomingSubject, { exact: true })).toBeVisible();
  await expect(outgoing.getByText(outgoingSubject, { exact: true })).toBeVisible();
  await incoming.getByRole("option", { name: incomingSubject }).click();
  await outgoing.getByRole("option", { name: outgoingSubject }).click();
  await expect(incoming.getByRole("option", { selected: true })).toHaveCount(1);
  await expect(outgoing.getByRole("option", { selected: true })).toHaveCount(1);

  // Each range has its own filter: filtering one leaves the other listed.
  const incomingFilters = page.getByRole("toolbar", { name: `Compare ${branch} with ${current}` });
  const search = incomingFilters.getByRole("textbox", { name: "Filter by message" });
  await search.click();
  await search.fill("does not match");
  await expect(incoming.getByRole("option")).toHaveCount(0);
  await expect(outgoing.getByText(outgoingSubject, { exact: true })).toBeVisible();
  await expect(outgoing.getByRole("option", { selected: true })).toHaveCount(1);
  await search.fill("");
  await expect(incoming.getByText(incomingSubject, { exact: true })).toBeVisible();

  // The divider between the two ranges moves with the keyboard.
  const divider = page.locator("#vcs-compare-branches > [role=separator]");
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  const start = (await divider.boundingBox())!.y;
  await divider.focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await divider.boundingBox())!.y).toBeGreaterThan(start + 1);

  await page.setViewportSize({ width: 440, height: 660 });
  await expect(incoming.getByRole("option")).toBeVisible();
  await expect(outgoing.getByRole("option")).toBeVisible();
  await incomingFilters.getByRole("button", { name: "Show Diff Between Branches", exact: true }).click();
  // The branch diff opens as a tab of the Compare tool window (upstream), not a separate window.
  await expect(
    page
      .getByRole("tablist", { name: "Comparisons" })
      .getByRole("tab", { name: new RegExp(`^Changes between .*${branch}`) }),
  ).toBeVisible();
  expect(await ipcCalls(page, "window_open_comparison")).toEqual([]);
  await page.getByRole("tree", { name: "Changed files" }).getByText("ledger.ts").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByRole("menuitem", { name: "Show Diff in a New Tab" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Create Patch…" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Get", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await page.getByRole("tablist", { name: "Editor tabs" }).getByRole("button", { name: "Close Tab" }).click();
  await expect(incoming).toHaveCount(0);
  await expect(outgoing).toHaveCount(0);
});
