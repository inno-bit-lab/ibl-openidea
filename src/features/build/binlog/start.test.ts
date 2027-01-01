// Fork: a binary log is recognised, named and offered without its viewer, which loads with the first log opened.
import { expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("./BinlogViewer", (original) => {
  loaded.push("BinlogViewer");
  return original<typeof import("./BinlogViewer")>();
});
vi.mock("./model", (original) => {
  loaded.push("model");
  return original<typeof import("./model")>();
});
vi.mock("../../dotnet/binlog", (original) => {
  loaded.push("dotnet/binlog");
  return original<typeof import("../../dotnet/binlog")>();
});

import { activate as activateDotnet } from "@/features/dotnet";
import { getAction } from "@/platform/actions";
import { preloadLazy } from "@/ui";
import { resolveFileEditor, useContributions } from "@/workbench/contributions";
import { activate } from "../index";

it("is not loaded by the start, nor by naming a log", async () => {
  const off = [activate(), activateDotnet()];
  const { input } = (await resolveFileEditor("/cache/binlogs/Api-1.binlog"))!;
  expect(input).toMatchObject({ kind: "binlog", path: "/cache/binlogs/Api-1.binlog" });
  const kind = useContributions.getState().editorKinds.get("binlog")!;
  expect(kind.title(input)).toBe("Api-1.binlog");
  expect(kind.icon!(input)).toBeTruthy();
  expect(getAction("dotnet.buildWithBinlog")).toBeDefined();
  expect(loaded).toEqual([]);
  preloadLazy(kind.component);
  await vi.waitFor(() => expect(loaded).toEqual(["BinlogViewer", "model"]), 5000);
  off.forEach((f) => f());
});
