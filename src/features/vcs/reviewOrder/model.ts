/**
 * Review order of a comparison: how an agent rates each file and how the rated files group.
 * The path rules and grouping follow antoinemairesse/PromenADE `ade-review` (Apache-2.0).
 */
import type { ChangedFile } from "@/bindings";
import { tx } from "@/platform/i18n";
import { unfence } from "../agentRequest";

const RISKS = ["high", "medium", "low", "trivial"] as const;
export type Risk = (typeof RISKS)[number];

export interface RatedFile {
  path: string;
  risk: Risk;
  summary: string;
  /** What the reviewer should check closely. */
  focus: string | null;
}

export interface ReviewOrder {
  summary: string;
  /** In the agent's order. */
  files: RatedFile[];
  /** Files the agent was told nothing about. */
  unseen: number;
  /** Paths listed for the agent without their patch. */
  nameOnly: string[];
  /** Changed lines per path, where the comparison counted them. */
  counts: Record<string, { added: number; removed: number }>;
}

export interface ReviewGroups<T> {
  code: T[];
  tests: T[];
  trivial: T[];
  unrated: T[];
}

interface ReviewEntry {
  file: ChangedFile;
  rated: RatedFile | null;
}

const MAX_TEXT = 300;

const TEST_PATHS = [
  /(^|\/)(tests?|__tests__|specs?)\//,
  /\.Tests?\//,
  /(^|\/)test_[^/]+\.py$/,
  /(^|\/)tests\.rs$/,
  /_(test|spec)\.[^/.]+$/,
  /\.(test|spec)\.[^/.]+$/,
  /(Test|Tests|IT|Spec)\.(cs|fs|vb|java|kt|scala|groovy|swift|php)$/,
];

const GENERATED_PATHS = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.sum|gradle\.lockfile)$/,
  /(^|\/)(Cargo|poetry|Pipfile|uv|composer|Gemfile)\.lock$/,
  /(^|\/)packages\.lock\.json$/,
  /(^|\/)(dist|node_modules|vendor|generated|__generated__|__snapshots__)\//,
  /\.(min\.js|min\.css|map|snap)$/,
  /\.generated\.[^/]+$/,
  /\.(g\.cs|g\.i\.cs|g\.dart|pb\.go|Designer\.cs)$/,
  /_pb2\.py$/,
  /ModelSnapshot\.cs$/,
];

export const isTestPath = (path: string): boolean => !/\.md$/i.test(path) && TEST_PATHS.some((p) => p.test(path));

export const isGenerated = (path: string): boolean => GENERATED_PATHS.some((p) => p.test(path));

const invalidReply = () => new Error(tx("The agent returned an invalid review order."));

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim().slice(0, MAX_TEXT) : "");

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The rating of the agent's answer, one JSON object. Files that are not in the comparison, have
 * no known risk or come twice are left out.
 */
export function parseReviewReply(
  reply: string,
  files: readonly ChangedFile[],
): Omit<ReviewOrder, "unseen" | "nameOnly" | "counts"> {
  const body = unfence(reply.replace(/\r\n/g, "\n").trim());
  let parsed: unknown;
  try {
    parsed = body === undefined ? undefined : JSON.parse(body);
  } catch {
    throw invalidReply();
  }
  const answer = objectOf(parsed);
  if (answer?.version !== 1) throw invalidReply();
  if (answer.status === "failure") {
    const error = textOf(answer.error);
    if (error) throw new Error(tx`The agent could not rate the files: ${error}`);
  }
  if (answer.status !== "success" || !Array.isArray(answer.files)) throw invalidReply();

  const left = new Set(files.map((f) => f.path));
  const rated: RatedFile[] = [];
  for (const value of answer.files) {
    const entry = objectOf(value);
    const risk = RISKS.find((r) => r === entry?.risk);
    const path = entry?.path;
    if (!risk || typeof path !== "string" || !left.delete(path)) continue;
    rated.push({ path, risk, summary: textOf(entry!.summary), focus: textOf(entry!.focus) || null });
  }
  return { summary: textOf(answer.summary), files: rated };
}

/** Riskiest first, the agent's order within a risk; files it did not rate keep the comparison's. */
export function groupByReview(files: readonly ChangedFile[], order: ReviewOrder): ReviewGroups<ReviewEntry> {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const groups: ReviewGroups<ReviewEntry> = { code: [], tests: [], trivial: [], unrated: [] };
  const byRisk = [...order.files].sort((a, b) => RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk));
  for (const rated of byRisk) {
    const file = byPath.get(rated.path);
    if (!file) continue;
    byPath.delete(rated.path);
    const group = rated.risk === "trivial" ? "trivial" : isTestPath(file.path) ? "tests" : "code";
    groups[group].push({ file, rated });
  }
  groups.unrated = [...byPath.values()].map((file) => ({ file, rated: null }));
  return groups;
}
