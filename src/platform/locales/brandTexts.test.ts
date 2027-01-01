// @vitest-environment node
/**
 * IBLOpenIdea fork: the app is called IBLOpenIdea in every language. The texts in `src/` stay as
 * upstream wrote them, because they are the keys of the catalogs; `scripts/brand-texts.ts` changes
 * the values and writes `brand/en.json`, the texts English shows instead of its source texts.
 * A merge of upstream brings new values with the old name: these tests fail until it runs again.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP, UPSTREAM, UPSTREAM_TEXTS, brandValues, englishTexts } from "../../../scripts/brand-texts.ts";

type Catalog = Record<string, string>;

const RUN = "Run `pnpm gen:brand-texts`";
const DIR = new URL("./", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, DIR), "utf8");
const parse = (path: string) => JSON.parse(read(path)) as Catalog;
const catalogs = ["", "text/"].flatMap((dir) =>
  readdirSync(new URL(`./${dir}`, DIR))
    .filter((file) => file.endsWith(".json"))
    .map((file) => dir + file),
);
const isUpstream = (key: string) => Object.hasOwn(UPSTREAM_TEXTS, key);

describe("the app's name in the catalogs", () => {
  it.each(catalogs.filter((path) => path !== "text/en.json"))("is the fork's in %s", (path) => {
    const wrong = Object.entries(parse(path)).filter(([key, text]) => text.includes(isUpstream(key) ? APP : UPSTREAM));
    expect(wrong, RUN).toEqual([]);
    expect(brandValues(read(path)) === read(path), `${RUN}: ${path} is not what it writes`).toBe(true);
  });

  it("stays upstream's in text/en.json, whose texts are the keys", () => {
    const named = Object.entries(parse("text/en.json")).filter(([key]) => key.includes(UPSTREAM));
    expect(named.filter(([key, text]) => key !== text)).toEqual([]);
  });

  it("is the fork's in every text the English table must have", () => {
    const named = Object.keys(parse("text/it.json")).filter((key) => key.includes(UPSTREAM));
    expect(named.length).toBeGreaterThan(50);
    const english = existsSync(new URL("brand/en.json", DIR)) ? parse("brand/en.json") : {};
    const keys = Object.keys(english);
    expect(
      named.filter((key) => !isUpstream(key) && !Object.hasOwn(english, key)),
      `${RUN}: texts missing from brand/en.json`,
    ).toEqual([]);
    expect(
      keys.filter((key) => !named.includes(key)),
      `${RUN}: texts of brand/en.json that no longer exist`,
    ).toEqual([]);
    expect(keys.filter(isUpstream), `${RUN}: exceptions in brand/en.json`).toEqual([]);
    for (const [key, text] of Object.entries(english))
      expect(text, RUN).toBe(key.replaceAll("OpenIDEA", "IBLOpenIdea"));
  });

  it("is upstream's only in texts that exist and name it, each with its reason", () => {
    const keyed = parse("en.json");
    const texts = parse("text/it.json");
    for (const [key, reason] of Object.entries(UPSTREAM_TEXTS)) {
      expect(reason.trim(), key).not.toBe("");
      const english = keyed[key] ?? (Object.hasOwn(texts, key) ? key : undefined);
      expect(english, `no catalog has ${JSON.stringify(key)}`).toContain(UPSTREAM);
    }
  });
});

describe("brandValues", () => {
  const [exception] = Object.keys(UPSTREAM_TEXTS);
  const before = [
    "{",
    '  "app.title.default": "OpenIDEA",',
    '  "Say \\"OpenIDEA\\": {name}" :"\\u00abOpenIDEA\\u00bb \\\\ OpenIDEA\'dan {name}",',
    '  "10": "openidea-server, .openidea/run.toml",',
    `  ${JSON.stringify(exception)}: "IBLOpenIdea 1, OpenIDEA 2"`,
    "}",
  ];

  it("changes the name in the values and nothing else of the file", () => {
    const after = [
      "{",
      '  "app.title.default": "IBLOpenIdea",',
      '  "Say \\"OpenIDEA\\": {name}" :"\\u00abIBLOpenIdea\\u00bb \\\\ IBLOpenIdea\'dan {name}",',
      '  "10": "openidea-server, .openidea/run.toml",',
      `  ${JSON.stringify(exception)}: "OpenIDEA 1, OpenIDEA 2"`,
      "}",
    ];
    for (const end of ["\n", "\r\n"]) {
      const once = brandValues(before.join(end) + end);
      expect(once).toBe(after.join(end) + end);
      expect(brandValues(once)).toBe(once);
    }
  });
});

describe("englishTexts", () => {
  it("has the source texts that name the app, in their order, without the exceptions", () => {
    const [exception] = Object.keys(UPSTREAM_TEXTS);
    const source = { "Update OpenIDEA": "x", Cancel: "x", [exception!]: "x", "An OpenIDEA build of OpenIDEA": "x" };
    expect(Object.entries(englishTexts(source))).toEqual([
      ["Update OpenIDEA", "Update IBLOpenIdea"],
      ["An OpenIDEA build of OpenIDEA", "An IBLOpenIdea build of IBLOpenIdea"],
    ]);
  });
});
