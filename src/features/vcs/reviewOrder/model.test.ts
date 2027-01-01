import type { ChangedFile } from "@/bindings";
import { describe, expect, it } from "vitest";
import { groupByReview, isGenerated, isTestPath, parseReviewReply, type Risk } from "./model";

const files = (...paths: string[]): ChangedFile[] => paths.map((path) => ({ path, kind: "modified", oldPath: null }));
const rated = (path: string, risk: string) => ({ path, risk, summary: `about ${path}`, focus: null });
const reply = (list: unknown[]) => JSON.stringify({ version: 1, status: "success", summary: "s", files: list });
const order = (risks: Record<string, Risk>) => ({
  summary: "",
  unseen: 0,
  nameOnly: [],
  counts: {},
  files: Object.entries(risks).map(([path, risk]) => ({ path, risk, summary: "", focus: null })),
});

it.each([
  "src/Cart.test.ts",
  "tests/Api.Tests/CartTests.cs",
  "Shop.Tests/Fixture.cs",
  "src/test/java/ATest.java",
  "pkg/a_test.go",
])("%s is a test", (p) => expect(isTestPath(p)).toBe(true));

it.each(["src/latest.ts", "src/Contest.cs", "docs/testing.md"])("%s is not", (p) => expect(isTestPath(p)).toBe(false));

it.each(["src/acp/tests.rs", "tests.rs", "crates/x/tests/it.rs"])("Rust %s is a test", (p) =>
  expect(isTestPath(p)).toBe(true),
);

it.each(["docs/superpowers/specs/2026-design.md", "tests/README.md", "a.test.md", "src/contests.rs"])(
  "%s is not a test",
  (p) => expect(isTestPath(p)).toBe(false),
);

it.each([
  "pnpm-lock.yaml",
  "packages.lock.json",
  "wwwroot/site.min.js",
  "Migrations/ShopContextModelSnapshot.cs",
  "Api.g.cs",
])("%s is generated", (p) => expect(isGenerated(p)).toBe(true));

it("does not treat EF Core migrations as generated", () =>
  expect(isGenerated("Migrations/20261231_AddOrders.cs")).toBe(false));

describe("groupByReview", () => {
  it("orders by risk, keeps the agent's order within a risk, and puts tests after the code", () => {
    const g = groupByReview(
      files("a.cs", "b.cs", "c.cs", "ATests.cs"),
      order({ "c.cs": "high", "a.cs": "low", "b.cs": "high", "ATests.cs": "high" }),
    );
    expect(g.code.map((x) => x.file.path)).toEqual(["c.cs", "b.cs", "a.cs"]);
    expect(g.tests.map((x) => x.file.path)).toEqual(["ATests.cs"]);
  });

  it("puts trivial files apart", () => {
    const g = groupByReview(files("a.cs", "ATests.cs"), order({ "a.cs": "trivial", "ATests.cs": "trivial" }));
    expect(g.trivial.map((x) => x.file.path)).toEqual(["a.cs", "ATests.cs"]);
    expect(g.code).toEqual([]);
    expect(g.tests).toEqual([]);
  });

  it("lists a file the agent left out as unrated and ignores one it invented", () => {
    const r = parseReviewReply(reply([rated("a.cs", "low"), rated("ghost.cs", "high")]), files("a.cs", "b.cs"));
    const g = groupByReview(files("a.cs", "b.cs"), { ...r, unseen: 0, nameOnly: [], counts: {} });
    expect(r.files.map((f) => f.path)).toEqual(["a.cs"]);
    expect(g.unrated.map((x) => x.file.path)).toEqual(["b.cs"]);
    expect(g.unrated[0]!.rated).toBeNull();
  });
});

describe("parseReviewReply", () => {
  it.each(["", "no json", '{"version":2}', '{"version":1,"status":"success","files":"x"}'])("refuses %j", (raw) =>
    expect(() => parseReviewReply(raw, files("a.cs"))).toThrow(),
  );

  it("accepts one fence around the whole reply", () => {
    const r = parseReviewReply("```json\n" + reply([rated("a.cs", "high")]) + "\n```", files("a.cs"));
    expect(r.summary).toBe("s");
    expect(r.files[0]!.risk).toBe("high");
  });

  it("reports a failure with its reason", () => {
    const raw = '{"version":1,"status":"failure","error":"too large"}';
    expect(() => parseReviewReply(raw, files("a.cs"))).toThrow("too large");
  });

  it("leaves a file with an unknown risk, or a repeated one, unrated", () => {
    const list = [rated("a.cs", "severe"), rated("b.cs", "low"), rated("b.cs", "high"), null, "x"];
    const r = parseReviewReply(reply(list), files("a.cs", "b.cs"));
    expect(r.files.map((f) => [f.path, f.risk])).toEqual([["b.cs", "low"]]);
  });

  it("cuts summaries and focus at 300 characters", () => {
    const long = "x".repeat(400);
    const raw = JSON.stringify({
      version: 1,
      status: "success",
      summary: long,
      files: [{ path: "a.cs", risk: "low", summary: long, focus: long }],
    });
    const r = parseReviewReply(raw, files("a.cs"));
    expect([r.summary.length, r.files[0]!.summary.length, r.files[0]!.focus!.length]).toEqual([300, 300, 300]);
  });
});
