/** Compare Branches tab inputs; kept apart from `CompareBranches` so registering the tabs does not load it (nor the Git log). */
import { tx } from "@/platform/i18n";
import type { EditorInput } from "@/workbench/contributions";
import { currentRepo } from "./store";

export const COMPARE_BRANCHES_KIND = "vcs.compareBranches";

export interface CompareBranchesData {
  branch: string;
  /** The current branch's name, for titles; "HEAD" when each repository compares with its own. */
  current: string;
  repo: string | null;
  /** Several repositories (a branch common to them); otherwise `repo` alone. */
  repos?: readonly string[];
}

export function compareBranchesTitle(data: CompareBranchesData): string {
  return tx`Compare: ${data.branch} and ${data.current}`;
}

export function compareBranchesInput(
  branch: string,
  current: string,
  repo: string | null = currentRepo(),
  repos?: readonly string[],
): EditorInput {
  const repoKey = repos && repos.length > 1 ? repos.join("|") : (repo ?? "");
  const data: CompareBranchesData = { branch, current, repo, repos };
  return { kind: COMPARE_BRANCHES_KIND, key: `compareBranches:${repoKey}:${branch}:${current}`, path: "", data };
}

/**
 * Upstream's branch comparison editor kind and data (`BranchComparisonEditor.tsx`). Fork: kept so restored
 * tabs and upstream callers compile; Compare with Current opens the fork's two-pane editor instead.
 */
export const BRANCH_COMPARISON_KIND = "git-branch-comparison";

interface ComparisonRef {
  name: string;
  rev: string;
}

export interface BranchComparisonTarget extends ComparisonRef {
  repositories?: readonly string[];
  /** What `rev` is compared with instead of the current branch (Compare Branches). */
  base?: ComparisonRef;
}

export interface BranchComparisonData {
  branch: ComparisonRef;
  current: ComparisonRef;
  repositories: string[];
}

export function branchComparisonTitle({ branch, current }: BranchComparisonData) {
  return tx`Compare ${current.name} with ${branch.name}`;
}

export function comparisonPaneIds(key: string): [string, string] {
  return [`${key}:incoming`, `${key}:outgoing`];
}
