import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useProject } from "@/platform/project";
import { useContinuousTests } from "./continuousMode";
import { resetRuns, useRun } from "./store";
import { TestResults } from "./testing";
import { resetUnitTests, useUnitTests, type UnitTestProject } from "./unitTests";
import { UnitTestsView } from "./UnitTestsView";

const project = (trusted: boolean) => useProject.setState({ project: { root: "/p", trusted } as never });
const toggle = () => screen.getByRole("button", { name: "Rerun Affected Tests on Save" });

beforeEach(() => {
  localStorage.clear();
  useUnitTests.setState({ loaded: true });
  project(true);
});
afterEach(() => {
  useContinuousTests.setState({ mode: "off", analysing: false, last: null });
  resetUnitTests();
  resetRuns(false);
});

it("lists the tests once the project is trusted", async () => {
  useUnitTests.setState({ loaded: false });
  project(false);
  render(<UnitTestsView />);
  await act(async () => {});
  expect(screen.queryAllByRole("treeitem")).toEqual([]);
  const config = { kind: "dotnet-test", detected: true, name: "T", params: { project: "T/T.csproj" } };
  useRun.setState({ loaded: true, configs: [config as never] });
  await act(async () => project(true));
  expect(screen.getByRole("treeitem").textContent).toMatch(/^T/);
});

it("tells a listing that was stopped from a build that failed", () => {
  const results = new TestResults();
  const projects = (["listing stopped, refresh to retry", "CS1002"] as const).map((error, i) => {
    results.node([`P${i}`]);
    return { name: `P${i}`, project: `P${i}.csproj`, targetPath: "", error, discovering: false } as UnitTestProject;
  });
  useUnitTests.setState({ projects, results });
  render(<UnitTestsView />);
  const [stopped, failed] = screen.getAllByRole("treeitem");
  expect(stopped!.textContent).toBe("P0listing stopped, refresh to retry");
  expect(failed!.textContent).toBe("P1build failed");
});

describe("rerun on save in Unit Tests", () => {
  it("is switched by its toolbar button", () => {
    render(<UnitTestsView />);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle());
    expect(useContinuousTests.getState().mode).toBe("save");
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("cannot be switched on in an untrusted project", () => {
    project(false);
    render(<UnitTestsView />);
    fireEvent.click(toggle());
    expect(useContinuousTests.getState().mode).toBe("off");
    const reason = "Project is in Restricted Mode. Trust the project to enable execution.";
    expect(toggle()).toHaveAttribute("data-tooltip", reason);
    act(() => project(true));
    expect(toggle()).toHaveAttribute("data-tooltip", "Rerun Affected Tests on Save");
  });

  it("shows what it is doing and what it did", () => {
    render(<UnitTestsView />);
    expect(screen.queryByRole("status")).toBeNull();
    act(() => useContinuousTests.setState({ analysing: true }));
    expect(screen.getByRole("status").textContent).toBe("Finding affected tests…");
    act(() => useContinuousTests.setState({ analysing: false, last: "No tests reach Price" }));
    expect(screen.getByRole("status").textContent).toBe("No tests reach Price");
  });
});
