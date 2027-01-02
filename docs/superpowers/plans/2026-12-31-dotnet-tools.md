# .NET Debug, Build Log and Affected Tests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** add three .NET tools the fork does not have: a graph of all thread stacks while debugging, a viewer for MSBuild binary logs, and automatic reruns of only the tests a change reaches.

**Architecture:** the code comes from three isolated parts of `skuirrels/bayonet` (Apache-2.0), fitted to what we already have. The thread graph is a new tab of the Debug window. The log reader goes into `ide-build`, because upstream has no `ide-dotnet` crate. The affected tests drive our existing Unit Tests window; Bayonet's own test window is not ported.

**Tech Stack:** Rust (`ide-build`, `ide-host`), React/TypeScript, Vitest, tauri-specta bindings.

**Spec:** `docs/superpowers/specs/2026-12-31-upstream-resync-v0.1.65-design.md`, section 5.

## Global Constraints

- Starts after Task 3 of `2026-12-31-resync-v0.1.65.md` (tree at v0.1.64), on the same integration branch `sync/upstream-v0.1.65`. All interfaces below are those of `upstream/main` at `f32bdff0b`; re-check them on the merged tree before Task 1.
- Source: `skuirrels/bayonet` at `b95a53306099032d28e3b5c6edb8d05b0f9882ba`. Read the files with `gh api`; never build or run that repository.
- Each commit that ports code says `Ported from skuirrels/bayonet (Apache-2.0)` and lists what changed. `NOTICE` names the project and its licence once (Task 1).
- Every new text goes through `tx`/`T` and gets an entry in `src/platform/locales/text/en.json`, `zh.json` and `it.json`.
- No new dependency. `flate2`, `serde` and `specta` are already in `ide-build`.
- Never edit `src/bindings.ts` by hand: `pnpm gen:bindings`.
- Cargo runs through `pwsh -NoProfile -File scripts/local/cargo-slot.ps1 -- cargo ...`.

## Review Focus

- A process with more than 64 threads: the graph says how many it left out (Task 1).
- An adapter that suspends one thread only: threads whose stack cannot be read are left out, and the graph still shows the others (Task 1).
- A `.binlog` that expands to gigabytes: the reader stops at a limit with a message instead of exhausting memory (Task 2).
- A binary log written by an old SDK (format below 18), or cut short by a killed build: a readable message, no panic (Task 2).
- A test method whose name exists in two projects, or in two classes of the same name in different namespaces: it runs in both projects, and the class in the other namespace is left alone (Task 4).

---

### Task 1: Parallel Stacks tab

**Files:**

- Create: `src/features/debugger/parallel/model.ts`, `src/features/debugger/parallel/ParallelStacks.tsx`, `src/features/debugger/parallel/ParallelStacks.module.css`
- Modify: `src/features/debugger/ui/DebugToolWindow.tsx` (tab list, panel, `tabExists`), `NOTICE`, the three text catalogs
- Test: `src/features/debugger/parallel/model.test.ts`, `src/features/debugger/__tests__/toolWindow.test.tsx`

**Interfaces:**

- Consumes: `commands.debugThreads(session)`, `commands.debugStackTrace(session, threadId)`, `selectThread(id, threadId)`, `selectFrame(id, frameId, reveal?)`, `DebugSession.stops`.
- Produces: `buildStacks(stacks: readonly ThreadStack[]): StackBox[]`, `layoutStacks(roots: readonly StackBox[]): StacksLayout`, `ParallelStacks({ session }: { session: DebugSession })`.

- [ ] **Step 1: Port the two model tests from Bayonet's `model.test.ts`** (`merges shared callers and splits where the threads diverge`, `puts callers below their callees without overlaps`) and add:

```ts
it("keeps threads of one method on different lines in one box", () => {
  const roots = buildStacks([thread(2, "Queue.Wait"), thread(3, "Queue.Wait")]);
  expect(roots).toHaveLength(1);
  expect(roots[0]!.threads).toEqual([2, 3]);
});

it("returns nothing for threads without frames", () => {
  expect(buildStacks([{ threadId: 1, threadName: "Idle", frames: [] }])).toEqual([]);
});
```

- [ ] **Step 2: Run** `pnpm vitest run src/features/debugger/parallel` — Expected: FAIL, `./model` not found.
- [ ] **Step 3: Port `model.ts` unchanged**, then run the same command. Expected: 4 passed.
- [ ] **Step 4: Write the failing window tests** in `toolWindow.test.tsx`, with the file's own `setup` helpers:

```tsx
it("shows Parallel Stacks for a suspended .NET session", async () => {
  // session: adapter "netcoredbg", status "paused", threads 1 and 2, both stacks answered by the mock
  fireEvent.click(screen.getByRole("tab", { name: "Parallel Stacks" }));
  expect(await screen.findByText("2 Threads")).toBeInTheDocument();
});

it("keeps the graph when one thread's stack cannot be read", async () => {
  // debugStackTrace rejects for thread 2
  fireEvent.click(screen.getByRole("tab", { name: "Parallel Stacks" }));
  expect(await screen.findByRole("button", { name: /Program\.Main/ })).toBeInTheDocument();
});

it("says how many threads were left out past 64", async () => {
  // 70 threads
  fireEvent.click(screen.getByRole("tab", { name: "Parallel Stacks" }));
  expect(await screen.findByText("Showing 64 of 70 threads")).toBeInTheDocument();
});
```

- [ ] **Step 5: Port `ParallelStacks.tsx`** with these changes: the reload key is `` `${session.id}:${session.stops}` ``; the thread total stays in state so the view can print `tx`Showing ${shown} of ${total} threads``; colours come from existing theme tokens only.
- [ ] **Step 6: Add the tab** `["parallelStacks", "Parallel Stacks"]` right after `variables`. It is available to every adapter, so `tabExists` returns `true` for it.
- [ ] **Step 7: Run** `pnpm vitest run src/features/debugger src/platform/locales/textCatalog.test.ts src/platform/i18n.test.ts` — Expected: PASS.
- [ ] **Step 8: Add Bayonet to `NOTICE`** (name, URL, "Copyright its contributors, licensed under the Apache License 2.0", the three parts used) and commit: `feat(debugger): show all thread stacks as one graph`.

### Task 2: Binary log reader

**Files:**

- Create: `crates/ide-build/src/binlog.rs`, `crates/ide-build/tests/fixtures/binlog/small.binlog`
- Modify: `crates/ide-build/src/lib.rs` (`pub mod binlog;`), `crates/ide-host/src/ops/build.rs` (command and its `domain!` entry), `src/bindings.ts` and `src-tauri/tests/commands.snap` (generated)
- Test: in `binlog.rs`

**Interfaces:**

- Produces: `ide_build::binlog::read(path: &Path) -> IdeResult<Binlog>`; `parse(bytes: &[u8]) -> IdeResult<Binlog>`; host commands `build_binlog_read(host, window, path: PathBuf) -> IdeResult<Binlog>` and `build_binlog_new(host, window, file: PathBuf) -> IdeResult<IpcPath>`.

- [ ] **Step 1: Make the fixture** from a one-file console project: `dotnet new console -o small && dotnet build small -bl:small.binlog`. The repository is public and a binary log records paths and environment variables, so build it under `C:\binlog-fixture` in a shell that has only `PATH`, `SystemRoot`, `TEMP` and `DOTNET_CLI_HOME`. Then check it: `gzip -dc small.binlog | grep -aiE 'users|token|secret|password'` prints nothing. Keep it under 300 KB.
- [ ] **Step 2: Write the failing tests:** Bayonet's three (`formats_messages_like_string_format`, `reads_seven_bit_integers`, `rejects_old_and_broken_logs`) plus:

```rust
#[test]
fn reads_a_real_log() {
    let log = read(&fixture("small.binlog")).unwrap();
    assert!(log.succeeded && !log.truncated);
    assert!(log.projects.iter().any(|p| p.targets.iter().any(|t| t.name == "CoreCompile")));
}

#[test]
fn a_log_cut_short_does_not_panic() {
    let bytes = unzipped("small.binlog");
    for cut in [5, 9, bytes.len() / 2, bytes.len() - 1] {
        let _ = parse(&bytes[..cut]); // must return
    }
}

#[test]
fn a_log_that_expands_past_the_limit_is_refused() {
    let err = read_limited(&fixture("small.binlog"), 1024).unwrap_err();
    assert!(err.message.contains("too large"), "{}", err.message);
}
```

- [ ] **Step 3: Run** `cargo test -p ide-build binlog` — Expected: FAIL to compile, `binlog` missing.
- [ ] **Step 4: Port `binlog.rs`** with two changes. `read` calls `read_limited(path, MAX_LOG_BYTES)`, where `MAX_LOG_BYTES: u64 = 1 << 30` and the decoder is wrapped in `Read::take(limit + 1)`. Time spans use `e.saturating_sub(s)`.
- [ ] **Step 5: Run the same command.** Expected: PASS.
- [ ] **Step 6: Add the two host commands** next to `build_dotnet_command`, both `#[command(trust = trusted)]`. `build_binlog_read` accepts only a `.binlog` path and reads inside `host.blocking`. `build_binlog_new` returns `<build_cache_dir>/binlogs/<file stem>-<unix ms>.binlog`, creates the folder and deletes all but the nine newest logs in it, so that ten remain after the build.
- [ ] **Step 7: Test the rotation** in `crates/ide-host/tests/integration`: with twelve logs present, `build_binlog_new` leaves the nine newest and returns a path that does not exist yet.
- [ ] **Step 8: Run** `pnpm gen:bindings`, then `cargo test -p ide-build -p ide-host binlog`. Expected: PASS, and `git diff --stat` lists `src/bindings.ts` and `commands.snap`.
- [ ] **Step 9: Commit** `feat(build): read MSBuild binary logs`.

### Task 3: Binary log viewer and "Build with Binary Log"

**Files:**

- Create: `src/features/build/binlog/{model.ts,BinlogViewer.tsx,Binlog.module.css}`
- Modify: `src/features/dotnet/index.ts` (editor kind, file provider, action), the .NET tool window's project menu, the text catalogs
- Test: `src/features/build/binlog/model.test.ts`, `src/features/dotnet/window.test.ts`

**Interfaces:**

- Consumes: `commands.buildBinlogRead(path)`, `commands.buildBinlogNew(file)`, `commands.buildDotnetCommand(file, "build", options, request, clear, onEvent)`, `registerEditorKind`, `registerFileEditorProvider`.
- Produces: action `dotnet.buildWithBinlog`, editor kind `binlog`.

- [ ] **Step 1: Port `model.test.ts`**, run it (Expected: FAIL, module missing), port `model.ts`, run again (Expected: PASS).
- [ ] **Step 2: Port `BinlogViewer.tsx`.** When `log.truncated` is true, the header reads "Only the first 200,000 messages are shown".
- [ ] **Step 3: Write the failing test** in `window.test.ts`:

```ts
it("builds with a binary log and opens it when the build ends", async () => {
  // buildBinlogNew answers "/cache/binlogs/Api-1.binlog"
  await executeAction("dotnet.buildWithBinlog", "/p/Api/Api.csproj");
  expect(buildDotnetCommand.mock.calls[0]![2]).toContain("-bl:/cache/binlogs/Api-1.binlog");
  expect(openFile).toHaveBeenCalledWith("/cache/binlogs/Api-1.binlog", expect.anything());
});
```

- [ ] **Step 4: Register the kind, the provider and the action.** The provider's `resolve` matches `/\.binlog$/i`. The action opens the log for failed builds too, and does nothing when the build was cancelled.
- [ ] **Step 5: Run** `pnpm vitest run src/features/build src/features/dotnet src/platform/locales/textCatalog.test.ts` — Expected: PASS. Commit `feat(dotnet): open MSBuild binary logs`.

### Task 4: Which tests a change reaches

**Files:**

- Create: `src/features/run/affectedTests.ts`
- Modify: `src/features/run/unitTests.ts`
- Test: `src/features/run/affectedTests.test.ts`, `src/features/run/unitTests.test.ts`

**Interfaces:**

- Consumes: `commands.docSnapshot`, `commands.docOutline`, `commands.lspReferences(request, doc, pos, includeDeclaration, projectWide, libraries, countOnly, onPartial)`, `withDocument` from `@/features/code-insight/ipc`.
- Produces:
  - in `unitTests.ts`: `methodIds(qualified: string): string[]`, the node ids of the tests named `Namespace.Class.Method`, in every project that has one;
  - in `affectedTests.ts`: `membersOf(text: string, outline: readonly OutlineItem[]): Map<string, Member>`, `changedMembers(before, after): Member[]`, `affectedTests(changes: readonly { path: string; member: Member }[]): Promise<{ ids: string[]; incomplete: boolean }>`, where `Member` is `{ key: string; qualified: string; name: string; range: Range; at: Pos; text: string }`.

Bayonet finds a test by the line it stands on. Our VSTest discovery reports no file or line, so this port matches by qualified name.

- [ ] **Step 1: Write the failing test for `methodIds`**, with the file's fixture of discovered tests:

```ts
it("finds a test by its qualified name only", async () => {
  await discover();
  expect(methodIds("Shop.Tests.CartTests.SumsPrices")).toHaveLength(1);
  expect(methodIds("Other.CartTests.SumsPrices")).toEqual([]);
  // The outline names a nested class with a dot, discovery with a plus.
  expect(methodIds("Shop.Tests.CartTests.Discounts.TakesTenPercentFromHundred")).toHaveLength(1);
});
```

- [ ] **Step 2: Implement `methodIds`** over the existing `methods` map, comparing with `+` read as `.`. Run `pnpm vitest run src/features/run/unitTests.test.ts`. Expected: PASS.
- [ ] **Step 3: Port the tests of `membersOf`, `changedMembers` and `affectedTests`** from Bayonet's `continuous.test.ts`, with `methodIds` in place of the line lookup, and add:

```ts
it("follows callers up to three calls and reports a search that ran out", async () => {
  // Price() <- Total() <- Checkout() <- Pay() <- CartTests.Pays()
  const { ids, incomplete } = await affectedTests([{ path: "/p/Cart.cs", member: price }]);
  expect(ids).toEqual([]);
  expect(incomplete).toBe(true);
});
```

- [ ] **Step 4: Port the functions.** Limits: `MAX_DEPTH = 3`, `MAX_SEARCHES = 40`. Unlike Bayonet, reaching `MAX_DEPTH` sets `incomplete` as well. `countOnly` is not in v0.1.64: leave it out, and pass `false` when the v0.1.65 stage adds it.
- [ ] **Step 5: Run** `pnpm vitest run src/features/run/affectedTests.test.ts` — Expected: PASS. Commit `feat(run): find the .NET tests a change reaches`.

### Task 5: Rerun them on save

**Files:**

- Create: `src/features/run/continuousTests.ts`
- Modify: `src/features/run/index.ts` (start the watcher), `src/features/run/UnitTestsView.tsx` (toolbar toggle and status line), the text catalogs
- Test: `src/features/run/continuousTests.test.ts`

**Interfaces:**

- Consumes: `affectedTests`, `changedMembers`, `membersOf`, `runUnitTests(ids, "run")`, `onEditorEvent`, `openEditorPaths`, `autoTestDelay()`.
- Produces: `type ContinuousMode = "off" | "save"`, `useContinuousTests` (`{ mode, analysing, last: string | null }`), `setContinuousMode(mode)`, `watchContinuousTests(): () => void`.

Rider's "after a successful build" mode is left out: `runUnitTests` builds first, so it would build twice.

- [ ] **Step 1: Write the failing tests** (fake timers, mocked `runUnitTests`):

```ts
it("runs only the tests reached by the saved change", …)      // runUnitTests called once with [id of SumsPrices]
it("joins saves that follow each other within the delay", …)  // two saves, one call
it("waits for a running test session and then runs once", …)  // no call while busy, one after
it("does nothing while off, and forgets pending changes when switched off", …)
it("says so when no test reaches the change", …)              // last === "No tests reach Price"
it("warns that the search was incomplete", …)                 // last ends with "some callers were not searched"
```

- [ ] **Step 2: Run** `pnpm vitest run src/features/run/continuousTests.test.ts` — Expected: FAIL, module missing.
- [ ] **Step 3: Implement from Bayonet's `watchContinuous`/`rerunAffected`.** Use `autoTestDelay()` as the delay, so the existing "Set AutoTest Delay" applies here too. The mode is stored per project under `openidea.dotnet.continuousTests:<root>` and is `off` by default. When tests were never discovered, call `discover()` first instead of running everything.
- [ ] **Step 4: Add the toggle** "Rerun Affected Tests on Save" to the Unit Tests toolbar with the `rerunAutomatically` icon, and `last` as a line below the toolbar.
- [ ] **Step 5: Run** `pnpm vitest run src/features/run src/platform/locales/textCatalog.test.ts`, then `pnpm typecheck && pnpm lint && pnpm format:check && pnpm knip`. Expected: all pass.
- [ ] **Step 6: Check in the app** (`pnpm tauri dev`) on a solution with an xUnit project: edit a method, save, see only its tests run. Set a breakpoint with two tasks running and open Parallel Stacks. Run "Build with Binary Log" on a project with a compile error.
- [ ] **Step 7: Commit** `feat(run): rerun the affected .NET tests on save`.
