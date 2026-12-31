# Upstream resync to v0.1.65, with parts of three forks: design

Written on 2026-12-31 against `origin/main` `1bdaf16db` (v0.5.0) and `upstream/main` `f32bdff0b`. The last sync stopped at `26a73248`, 3,548 upstream commits ago.

Three plans implement this design:

1. [Resync to v0.1.65](../plans/2026-12-31-resync-v0.1.65.md), which also fixes the hanging Windows tests.
2. [.NET tools](../plans/2026-12-31-dotnet-tools.md), from Bayonet.
3. [Agent conflict resolution and review order](../plans/2026-12-31-agent-merge-and-review-order.md), from NDK2509's fork and PromenADE.

All three land on one branch and in one pull request, to save runners. Plans 2 and 3 need the merged tree but not each other.

## 1. What the user gets

| Source    | Features                                                                                                                                                                                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upstream  | Claude Code in the terminal works with the IDE window; agent edits can be reviewed in the editor; live output of running commands and subagents; Solution view and EF Core tools; faster C# on large solutions; terminal completion; Docker, HTTP and database work; an option to block background network requests |
| Upstream  | Fixes for data loss (#11594, #11577, #13515, #14741, #14776, #12385), security (#13596, #10722, #13354, #13355, #13330), Windows, terminal stalls and Wayland                                                                                                                                                       |
| Bayonet   | All thread stacks as one graph; viewer for MSBuild binary logs; rerun of only the .NET tests a change reaches                                                                                                                                                                                                       |
| NDK2509   | The agent proposes resolutions in the merge editor                                                                                                                                                                                                                                                                  |
| PromenADE | The agent orders the files of a comparison by risk                                                                                                                                                                                                                                                                  |

## 2. The merge

A simulated merge of `upstream/main` conflicts in 268 files. 71 need work by hand; most of the others are plugin fixtures, WIT snapshots, icons and locales that are regenerated or copied. The conflicts by hand grow evenly with the target:

| Target        | By hand |
| ------------- | ------- |
| v0.1.61       | 16      |
| v0.1.62       | 33      |
| v0.1.63       | 52      |
| v0.1.64       | 62      |
| upstream/main | 71      |

The merge runs in three stages: v0.1.62, v0.1.64 and v0.1.65. The method is that of the [v0.1.60 resync](2026-12-14-upstream-resync-v0.1.60.md): real merges, `rerere`, and a search for the fork's own features after every stage. About 130 files merge without a conflict although both sides changed them, and that is where a feature can disappear unnoticed.

v0.1.65 was not out on 2026-12-31; upstream had only published a nightly build. The work starts without it: the first two stages, then plans 2 and 3, then the last stage once the tag exists. Only that last stage brings the link between Claude Code in the terminal and the IDE window.

## 3. The hanging Windows tests

### What happens

Two `Rust (windows-latest)` jobs failed because one test ran into its 300-second limit: `plugin_diagnostics::typing_is_debounced…` on 2026-12-31 and `java_build::pom_launch_uses_dependency_classpath…` on 2026-12-30. Upstream has the same problem with three other tests. Its issue #11776 is open, the cause is listed as unknown, and the tests are retried.

### Cause

The defect is in `notify` 8.2.0, the crate that watches folders. When a watch stops, `stop_watch` closes the folder's handle and then waits for the last read to end. If a change was already queued, its completion routine starts another read on the closed handle. Windows may have given the same handle value to another thread by then. The new read lands on that thread's folder, and both threads wait inside the kernel forever.

Evidence, all from this machine on 2026-12-31:

- With 4 CPUs, as on the hosted runner, `moving_a_repository_into_the_project_registers_it` hung twice in about 1,460 runs of the four suspect tests. With all 32 CPUs there was no hang in 400 runs, too few to say that it cannot happen.
- The stacks of the second hang show the test already finished. It is deleting its temporary folder (`remove_dir_all` in `NtQueryDirectoryFile`) while `notify-rs windows loop` is inside `ReadDirectoryChangesW`, called from the completion routine.
- A small program that stops watches while other threads list a different folder blocked all four of those threads in both runs with `notify` 8.2.0, within about 6 seconds. With 9.0.0 none blocked in two runs of about 9,700 stops each.
- `notify` 9.0.0 closes the handle after the wait and marks the watch as stopping. Its source gives the reuse of handle values as the reason.
- Both upstream commits that hung on 20 and 23 December used 8.2.0. Upstream moved to 9.0.0 on 27 December for another reason (#11387).

The product has the defect too. In v0.5.0 on Windows, closing a project while its files change can block any thread that opens a folder at that moment.

### What is not proven

The stacks come from one of upstream's three tests, not from the two that failed here. `typing_is_debounced…` closes a project and deletes its folder in the same way, so the same cause is very likely. `pom_launch_uses_dependency_classpath…` does too, but it also downloads Maven plugins and took 72 seconds in the run where it passed. A slow network could explain its failure as well.

### Second defect

The project watcher can also wait for itself. Its callback holds a temporary reference to the watcher; when that is the last one, `Drop` joins the thread it runs on. A test program with our `ide-vfs` confirmed it: after 20 seconds the thread was still blocked. Upstream fixed it in #11605.

### Decision

Both fixes arrive with v0.1.64. We add a regression test for the handle defect, which upstream does not have. It found the defect in 3 runs out of 3 on this machine, but less often with 4 CPUs, so it is run here and not only in CI. Upstream's retries stay in `.config/nextest.toml` so that the file does not diverge, and the CI log is checked to show that they are no longer used.

## 4. Fork features that stay

The rules of the v0.1.60 resync still hold. Where they meet something new in upstream:

- **Suggest** stays the only entry for commit messages, with our format checks and rules. It gains upstream's option to ask a provider's model directly (#13685, #13579).
- **Updates** come only from our releases. Upstream's updater can now go through a download mirror (#11929). We take that part, because it is off until the user enters a mirror, the address behind it stays ours, and every bundle's signature is checked.
- **Project trust**: upstream's fix for folders inside a restricted project (#13596) is taken, and our `trust_gate` stays.
- **Release targets, identity, macOS installer, Italian** stay as they are. Every new key gets an Italian text; upstream's own Italian catalog is used where we have no entry.
- **CI limits** become upstream's: Rust 60 minutes on Linux and 120 elsewhere, Frontend 60, E2E 60. The local commit `56dcb148c`, never merged, is then superseded.
- **Mobile** stays excluded.

The other two red jobs of the v0.5.0 run are fixed by the merge: the Kotlin server moves to a version that has not expired (#13628), and the colour preview test no longer depends on timing (#12080).

## 5. From Bayonet

Bayonet is Apache-2.0, by a single author. The code is read and fitted, never run.

- **Parallel Stacks** becomes a tab of the Debug window. The model is ported unchanged. The view says how many threads it leaves out.
- **Binary log viewer**: the reader goes into `ide-build`, with a limit on the decompressed size that Bayonet lacks. "Build with Binary Log" writes the log and opens it, for failed builds too.
- **Affected tests**: only the search for the tests a change reaches is ported. It runs them through our Unit Tests window. Bayonet's own test window, and its mode that reruns after a build, are left out.

## 6. From NDK2509 and PromenADE

Both are Apache-2.0. Both features use the isolated request behind Suggest: the agent gets one text and returns one text, without tools or access to files.

- **Conflict resolution**: the agent's proposals go into the Result pane as one change that can be undone. The user still presses Apply. A conflict that the user touched in the meantime keeps the user's version. NDK2509's redesign of the merge editor is left out.
- **Review order**: a button in the Compare tab groups the files into code by risk, tests, not rated and trivial. A file the agent did not rate is always shown. PromenADE's GitLab, comment and MCP parts are left out.

## 7. Verification and cost

- Local checks run on Windows as each task ends. Linux and macOS are covered by CI only.
- Full CI is started by hand twice: once on the tree at v0.1.64, to confirm the Windows fix, and once on the finished branch.
- The merge needs 158 new crates (about 25 MB at the cache average) and new npm packages.
- `git merge --no-ff` into `main` after the user's approval. No squash, no auto-merge.

## 8. Not included

- The release that follows (version, notes, installers).
- The Aspire plugin `gordysc/openidea-aspire`, which can be installed by hand to try it.
- The `PR check` workflow that ends in `startup_failure` on every pull request.
