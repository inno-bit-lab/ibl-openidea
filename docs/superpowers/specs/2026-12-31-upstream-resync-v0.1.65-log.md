# Upstream resync to v0.1.65: log

## Guard

```bash
for t in agent_complete CompletionScope pi_light agent_set_args extra_args SelectionHistory CompareBranches BranchComparisonEditor hasAiAttribution suggestThinking check_destinations it.innobitlab.iblopenidea process_tree extend_process_path trust_gate showUpdateOptions vcsIgnoredFiles; do
  printf '%s: ' "$t"; git grep -lF "$t" -- src src-tauri crates | wc -l
done
```

`SelectionHistory`, `CompareBranches` and `BranchComparisonEditor` also exist in upstream, so their counts prove nothing. The fork's tests in `src/features/vcs/__tests__` cover them.

## Baseline on 1bdaf16db

| Token                       | Files |
| --------------------------- | ----- |
| `agent_complete`            | 6     |
| `CompletionScope`           | 5     |
| `pi_light`                  | 3     |
| `agent_set_args`            | 8     |
| `extra_args`                | 11    |
| `SelectionHistory`          | 6     |
| `CompareBranches`           | 8     |
| `BranchComparisonEditor`    | 4     |
| `hasAiAttribution`          | 1     |
| `suggestThinking`           | 8     |
| `check_destinations`        | 1     |
| `it.innobitlab.iblopenidea` | 8     |
| `process_tree`              | 14    |
| `extend_process_path`       | 11    |
| `trust_gate`                | 4     |
| `showUpdateOptions`         | 10    |
| `vcsIgnoredFiles`           | 3     |

## Windows handle reuse test, before notify 9

`cargo test -p ide-vfs stopping_a_watch_never` on Windows with 32 logical CPUs and notify 8.2.0, run three times without the `ignore` attribute. All three failed with `threads that wait forever`:

| Run | Stuck threads |
| --- | ------------- |
| 1   | 11            |
| 2   | 3             |
| 3   | 6             |

The test is now ignored, and Task 3 enables it with notify 9.

## Stage 1: v0.1.62

Merged with rerere; 34 files needed a person after the mechanical part (fixtures, released WIT snapshots, icons, text catalogs merged by key, `Cargo.lock` from upstream).

### Host, trust, settings, manifests

- `Cargo.toml`, `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`: upstream's versions and features, the fork's identity, version 0.5.0, scripts, update address, and `mobile` outside the workspace. `Cargo.lock` keeps the fork's `rquickjs` 0.15 (RUSTSEC-2026-0709).
- `src-tauri/tauri.macos.conf.json`: upstream's `icon.icon` (light and dark variants for macOS 26) is not taken, because it shows upstream's logo. The app keeps `icon.icns`.
- `workflow_settings.rs`: both sides' tests and fields. `watch.rs`: both sides' tests.
- `ops/project.rs`: upstream's `create_workspace` checks the trust of every project a workspace gains, so it replaces the fork's own check.
- `project.rs`, `trust.rs`, `rpc.rs`: the fork's gate, epoch and phone refusal stay. Upstream's restart of language servers for attached members and its Android preview stop run inside the fork's revocation. `TrustStore::member_trusted` is new: it applies the fork's rule for members of a trusted container to upstream's language-server context.
- `trust.rs`: a second `stop()` of the Android preview after the requests are cancelled, so a waiting render cannot start another JVM.
- `ide-vcs/src/roots.rs` merged without a conflict, but upstream now lists linked repositories, and the fork's rule for nested ones then dropped the project's own repository. A link no longer counts as nested; a real clone still does.
- `project.rs`: a new upstream test joined `packages/local` with a slash and failed on a Windows machine with a long temp path. Only the fixture changed. v0.1.64 has the same fixture.
- `ide-ssh/src/filesystem.rs` merged without a conflict but did not compile: upstream's new P2P transport needed an answer in the fork's `lstat` and `remove_empty_dir`. The second one refuses, because the protocol only deletes recursively.
- Every new upstream command was read against its trust class. None runs an untrusted project's code without the gate.

### Agents backend

- `lib.rs`, archive and delete: upstream asks the agent to close its session before the kill, and the fork marks the task first, so a late start is still stopped. An agent that supports `session/close` gets up to 2 seconds. A trust revocation ends that wait and kills the agent at once.
- `lib.rs`, trust: `prepare_swarm` and `refresh_usage_limits` are new in upstream and started without the fork's admission check. Both have it now. `revoke()` also cancels a running checkpoint.
- `swarm.rs`: members wake concurrently, as upstream does, and each one carries the fork's epoch. A revocation between the push and the wake rolls the wake back.
- `automations/mod.rs`, `ops/agent.rs`: upstream's idle release and its lookup outside the async runtime, with the fork's `keep_headless` and `admit()`.
- `catalogs.rs`, `node_runtime.rs`, `native/codex/tests.rs`: both sides.
- `provider.rs` merged without a conflict but did not compile: the fork's `CustomAgent` literals lacked the new icon fields.
- `tests.rs` keeps all 340 tests. The fork's fake-agent flag is now `completion_v2`, because upstream added its own `v2`.

### Version control UI

- `branchMenu.ts`, `log/BranchesPanel.tsx`: upstream's Compare Branches for two selected branches beside the fork's menu for a selection. It opens the fork's two-pane editor (`CompareBranches.tsx`), which now takes a base.
- `cm.ts`: upstream's mirrored gutter and the fork's `firstLine` together.
- `selectionHistoryKind.ts` stays deleted. Upstream's Local History for a selection (#11199) is kept beside the fork's Git dialog, since it lists saves that were never committed.
- The Tags group of the Branches pane starts collapsed and loads when opened (upstream #11285).

### Agents UI and the rest of the frontend

- `HomeEditor.tsx`, `store.ts`, `storeState.ts`, `storePersistence.ts`: upstream's drafts per project, groups and custom logos with the fork's presets, disabled agents and trust checks. The selected preset now stays in its project, because a preset carries a mode and a mode can grant access. Editing a preset also updates the drafts of other projects that use it.
- `store.ts`, `startTask`: the fork refuses an agent missing from the list, but only once a list has arrived. Before that the backend answers, as upstream expects.
- `NewTaskTitleItem.tsx` (new upstream menu): it skips agents disabled in Manage Agents.
- `contextMenus.ts`, `index.ts`, `Dialog.test.tsx`, `controller.test.ts`, `taskProject.test.ts`, `agents.test.ts`: both sides.
- `e2e/paneHighlightDrag.spec.ts`: upstream's helper; the fork's quarantine stays.
- `tray.rs`: upstream's new tray menu read only the English and Chinese catalogs. It reads the Italian one too, and all three say IBLOpenIdea.
- `webServer.tsx`, `nativeFolders.ts`, `SwarmPanel.tsx`: Open in Browser shows the refusal in Restricted Mode, Open In uses the fork's name and mark, and Switch Agent leaves out disabled agents.

### Italian

786 texts came from upstream's own Italian on `main`, with the product name changed; 4 were translated here. 48 unused texts were dropped.

### Checks

On Windows, on the merged tree.

- `cargo fmt --check` and clippy with `-D warnings` on the whole workspace pass. `pnpm typecheck`, `pnpm lint` and `pnpm knip` pass. The regenerated `bindings.ts` and `commands.snap` are identical to the committed ones.
- Guard: no token count is below its baseline.
- `cargo test --workspace`: 9,921 passed, 43 failed, 307 ignored.
  - 30 Maven tests failed because this machine's Maven settings point to a mirror that did not serve the plugins, and the local cache was empty. With empty settings and a separate repository all 74 tests of the two groups pass.
  - 9 pass when run alone: 5 depend on the Git Bash environment, 2 on the load, and 2 on `core.autocrlf` being forced through the environment by the local test script.
  - `lsp_server_context_isolates_untrusted_members_and_external_roots` is the fixture above; it passes now.
  - `workspace_models_use_member_settings_paths_and_caches` counts a profile from the user's own Maven settings, as in the v0.1.60 resync.
  - `searching_a_big_file_holds_a_bounded_part_of_it` fails alone too. The test is the same as in v0.5.0. See Stage 2 for the reason.
  - `thousands_of_icons_install_and_reload_within_budget` needs 41 to 44 s against a limit of 30 s. It uses 12 s of CPU and waits for the rest. The install code has not changed. To be read again in the first full CI run.
- After the review fixes: `ide-agent` 917 passed, `ide-vcs` roots 18, `ide-workspace` settings 60, `trust_fork` 10.
- Vitest: 27,802 passed, 60 failed. The regressions among them (text catalogs, the product name in two tests, `startTask`) are fixed and pass. 21 fail in the same way on upstream's own tree: the it-IT number format, CRLF, bash and paths. The rest pass with LF files or a longer timeout, except two `watch.cli` tests, which probably read the first-run message of `dotnet`.

### Left for later

- The preset selected in v0.5.0 is dropped once at the update. The list of presets stays. It goes into the release notes.
- English, Chinese and other catalogs still say OpenIDEA in new texts. One script changes them after the last merge.
- Toolchains in a project's `settings.toml` and the usage-limit command's child processes are fixed in their own commits after the merge.

## Stage 2: v0.1.64

57 files needed a person, in four groups. Two reviewers read the result, one for Rust and one for the frontend.

### Host, trust, settings, manifests

- `Cargo.toml`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `src-tauri/Info.plist`: upstream's versions and features, the fork's identity and version 0.5.0. `Cargo.lock` was regenerated: only the fork's own versions and the mobile crate differ from upstream's. `notify` is 9.0.0.
- `trust.rs`: the fork's rule stays, so a workspace is trusted only if every member outside its folder is trusted. The trust banner now names such a member, which upstream's banner did not. The order of a revocation is unchanged, and upstream's new loop over loose-file windows follows it.
- `rpc.rs`: upstream's new `file_trust_set` can trust a whole folder, and a paired phone could call it. It is now among the commands a phone is refused, on every platform.
- `encoding.rs`: upstream has its own fix for escapes in properties files, with the same results as the fork's, so the fork's is gone. The tests of both stay.
- `ide-account`: upstream's development builds talk to its staging service. The fork has no account service in any build.
- Remote server: upstream also builds it for Windows. In the fork the two Windows builds are optional in `scripts/release-plan.ts`. A host whose server is not in the release now gets that reason, without the advice to download the missing file.
- Updates: `source_endpoints` gives only the fork's addresses. Upstream's download mirror is a user setting, empty by default. A package that comes through it is still checked against the fork's key.
- `ci.yml`, `release-build.yml`: the fork's rules for pull requests and its choice of servers, with upstream's longer limits. The Frontend job has a new step, `pnpm check:bundle`.
- The 57 new commands that need no trust were read one by one. None runs a program of the project.

### Agents backend

- `ide-jsonrpc/src/lib.rs`, `native/claude/cli.rs`: upstream's stop, which also ends the commands of the CLI, and the fork's job object. The new stop closes the job too, so a grandchild whose parent has gone ends as well.
- `lib.rs`: all the new ways to start an agent go through the fork's admission: listing sessions, loading the history of an imported task, refreshing a session, `claude auth status`. A revocation also ends the new wait of a rewind.
- `lib.rs`: a revocation, and the deletion of a task at work, now close the turn in upstream's review queue. Without this the user's later edits would have counted as the agent's.
- In Restricted Mode an imported task opens without its history and without a message. A notice needs a new field from the backend.

### Version control UI

- `BranchWidget.tsx`: upstream moved the popup to `BranchesPopup.tsx`, and Manage Remotes… moved with it.
- `CompareBranches.tsx`, `operations.tsx` merged without a conflict but were wrong. The first imported a dialog that upstream had removed; its user filter is now upstream's popup. In the second, the tabs of Show Diff with Working Tree could open in the wrong order.
- With different branches selected, the menu is upstream's plus the fork's two entries. It no longer lists the actions of the branch under the pointer.
- `HunkPopup.tsx`: upstream adds a commit field to the gutter popup. The field stays and its agent button does not, because Suggest is the fork's only entry for commit messages. In Restricted Mode the commit is refused with its reason.

### Agents UI and the rest of the frontend

- One list of switched-off agents. Upstream added its own, and the fork's is copied into it once. Settings and Manage Agents write the same list, and an Apply in Settings no longer undoes a change made in Manage Agents.
- A switched-off agent is now also left out of automations, Compare Models and swarm mentions.
- `src-tauri/src/commands/plugin.rs` (macOS) merged without a conflict but did not compile: upstream's list of secrets used a function the fork had removed. It lists the fork's entries and the old service's.
- `src/platform/i18n.ts`: upstream now ships Italian too, so the locale was listed twice.
- `CookiesDialog.tsx`: a refused action now shows its reason. Before, a refused list read as "No cookies".
- `Menu.tsx`: a name the user wrote, such as a Quick List's, is no longer translated in the label for screen readers.

### Italian

1,858 texts came from upstream's release and 14 from its `main`; 8 were translated here. 15 texts are the same in both languages and are listed in `SAME_IN_IT`.

### Checks

On Windows, on the merged tree with the follow-up commits below.

- `cargo fmt --check` and clippy with `-D warnings` on the whole workspace pass. `pnpm typecheck` and `pnpm knip` pass. `bindings.ts` and `commands.snap` were regenerated, and only the fork's entries differ from upstream's.
- Guard: no token count is below its baseline.
- `cargo test --workspace`: 11,886 passed, 20 failed, 328 ignored.
  - 15 of the tests pass when run alone from PowerShell: 7 depend on the Git Bash environment, 7 on the load, and 1 on the clean Maven settings that the local script sets for the other tests.
  - `workspace_models_use_member_settings_paths_and_caches`: the user's own Maven settings, as before.
  - `searching_a_big_file_holds_a_bounded_part_of_it` counts the memory of every search thread together. It passes with 4 CPUs and exceeds its 4 MiB with the 32 of this machine.
  - `npm_has_room_for_local_bins_and_sees_tools_installed_after_startup` is new in upstream and expects folders that do not exist yet on `PATH`. The fork puts only the existing ones there, so the test now creates them.
  - `observers_hear_before_and_after_files_are_put_back`: upstream corrected the test after the release (#14634). The same lines are taken here.
- Windows hangs: the four suspect tests ran 5,000 times, 14 at a time on 4 CPUs. None hung, and the longest run took 9.1 s. Before notify 9 and #11605 there were 2 hangs in about 1,460 runs. `typing_is_debounced…` failed 8 times at an assertion that gives the test 100 ms to occupy a plugin, which the load can use up.
- Vitest: 46,247 passed, 28 failed. 25 fail in the same way on upstream's own tree and one passes with LF files. The other two were the fork's and are corrected in the merge: the translated name of a Quick List, and hand cursors on five buttons, which upstream keeps for links. Stage 1 had put the second down to CRLF by mistake.
- `pnpm check:bundle`: three windows were over their start-up budget. They pass now, and no budget was raised.

### Follow-up commits

- `fix(trust)`: on a mapped network drive a loose file could count as trusted inside a restricted project. Restrictions saved by v0.5.0 under the share's name keep holding. A revocation reaches loose files at once.
- `fix(remote)`: only a 404 is reported as a release without a server.
- `perf(vcs)`: the branch comparison editor loads on first use.
- Tests: the fork's update source, the handle reuse test, and the two test fixes above.

### Left for later

- The Kotlin compiler of the Android preview can outlive a revocation by up to 105 seconds (upstream's code).
- The IDE's MCP tools refuse a workspace member that its window trusts.
- A review turn can be written just after a revocation, and stays until the next grant.
- Only CI can check the Unix branches, `plugin.rs` and the Dock tile on macOS, the workflows, and the e2e specs.

## Features from other forks, on top of v0.1.64

They were added before v0.1.65 because that release is not out yet. `NOTICE` names the three sources, and each commit message lists what differs from the original.

### .NET tools, from Bayonet

- Binary logs: `.binlog` files open in a viewer, and "Build with Binary Log" opens the log of the build it ran. The host treats the file as untrusted and stops at 512 MiB or 30 seconds. It reads no log in Restricted Mode.
- Parallel Stacks: a tab of the Debug window with the stacks of all threads as one graph.
- Affected tests: the Unit Tests window runs the tests a change reaches. "Rerun Affected Tests on Save" does it after each save. It is off by default and kept per project.

Finding the callers of a change needs a C# language server. While the server starts or loads the project the run waits, a minute at most. Without one, only the tests the change reaches directly run, and the line in the window names the server to install or start. The callers are not searched later either, until the code changes again.

An earlier version kept such a change until a server answered. It ran tests twice, and some tests of later saves never ran, so it was replaced.

### Conflicts and review order, from NDK2509 and PromenADE

- The merge editor can ask the agent for the open conflicts. Its proposals go into Result as one step that Undo reverts, and nothing is saved.
- Compare can list its files in order of risk, with what to check in each. Large comparisons, or files that are not UTF-8, send only the names of some files, and the list says which.
- Both use the agent chosen for Suggest. That setting now also takes a model of a configured provider, which is asked directly, without starting an agent. Such an answer is limited to 4,096 tokens, as upstream's are.
- A revocation of trust ends a direct request. Without this it could have been sent again after an HTTP 429 or 5xx.

### Checks

- `pnpm typecheck`, `pnpm knip` and `pnpm lint` pass.
- `cargo test --workspace`: 11,863 passed, 75 failed, 328 ignored.
  - Most of them need Maven, and ran with this machine's own settings. With clean settings and a separate repository all 125 Maven tests pass.
  - The other 15 were run again alone from PowerShell, and 13 pass.
  - `workspace_models_use_member_settings_paths_and_caches`: the user's own Maven settings, as before.
  - `a_recording_dumped_before_the_jvm_is_killed_opens_like_one_written_on_exit` fails with GraalVM 21.0.2, this machine's `JAVA_HOME`, and passes with three other JDKs. The profiler has not changed since Stage 2, when it passed.
- `pnpm check:bundle` passes. The main window loads 15,959 KB at the start, out of 16,000.
- Vitest: 46,719 passed, 27 failed. 25 fail in the same way on upstream's own tree and one passes with LF files. `scripts/dogfood.test.ts` took 3.9 s against its limit of 3 s, and passes alone. The last fix to the rerun on save came after that run, and only the tests of `src/features/run` were repeated for it.
- On Windows the first run of the `dotnet` CLI adds the tools folder of its home to the user's `PATH` in the registry. The tests use temporary homes, so each run left entries for deleted folders. They now set `DOTNET_ADD_GLOBAL_TOOLS_TO_PATH=false`.
- The agent automation tests saved agents with an environment, which is a secret, and left entries in the Windows Credential Manager. The shared host configuration of the tests now keeps secrets in memory.
- The debug app was driven by hand-written scripts with a stand-in for the C# server, the debugger, the agents and the model provider. That found 23 defects, most of them small. 22 are fixed; the viewer of binary logs still breaks its summary labels in a window of 620 px. The last three fixes have tests but were not tried in the app. Nothing has been tried yet with a real C# server, debugger, agent or provider.

## The app's name and the final review

The branch stops at v0.1.64. The owner decided not to wait for v0.1.65, so the file name and the branch name promise one release more than they hold.

### The app's name

- The interface says IBLOpenIdea in every language. The source texts still say OpenIDEA, because they are the keys of the catalogs. `pnpm gen:brand-texts` rewrites the values of the eleven catalogs and a small table for English. Run it after each merge: `brandTexts.test.ts` fails when a text was missed.
- The backend's messages and the tools of the MCP server say IBLOpenIdea too. Names that other programs see, such as the one given to a database, stay as they were.
- Some things belong to upstream and keep their name: the Unity package, the phone app, the account service, the MCP header and the copyright line. The Italian text about the account service said that IBLOpenIdea receives the GitHub data. It is upstream's service that receives it.
- A project, folder or branch called OpenIDEA keeps its name.

### Final review

Four reviewers read the whole branch, one area each. They found nothing critical and three important defects, all fixed:

- The installer wrote its "Open with" entries under upstream's registry key, so installing one app took over the entries of the other.
- Compare with Current followed `HEAD`. After a checkout of the other branch it kept its title and showed no differences.
- Every attempt in Compare Models ran with the effort of the New Task page, whatever its row said.

The last two are also in v0.5.0. Most of the minor findings are fixed too, in the same commits. Another reviewer then checked every fix. For most of them that reviewer also put the old code back, and the new tests failed.

### Checks

- `pnpm typecheck`, `pnpm knip` and `pnpm lint` pass, and so does clippy on the whole workspace.
- `pnpm check:bundle` passes. The main window loads 15,962 KB at the start, out of 16,000.
- Vitest: 46,862 passed, 27 failed. 26 of them failed in the run before the names too. The last one, in `multiPushTarget.test.tsx`, passes alone.
- `cargo test --workspace`: 11,914 passed, 30 failed.
  - 14 need a Maven plugin that is not on this machine, and the run was offline. Their code has not changed since all 125 Maven tests passed.
  - One compared a message that had just been renamed. It is corrected and passes.
  - `the_repository_placeholder_follows_the_maven_options_of_the_project` fails because of the `MAVEN_ARGS` of that run, and passes without them.
  - `workspace_models_use_member_settings_paths_and_caches` and `a_recording_dumped_before_the_jvm_is_killed_opens_like_one_written_on_exit` fail because of this machine's Maven settings and `JAVA_HOME`, as before.
  - The others pass alone, two of them not every time. `thousands_of_icons_install_and_reload_within_budget` takes about 30 s here, which is its limit. `a_later_spawned_root_joins_the_job` lets its `cmd` start a child before the job takes it, and failed in 2 of the last 6 runs. The test is the same in v0.5.0.
- With 20 parallel jobs the build of the tests ran out of virtual memory on this machine. It needs `CARGO_BUILD_JOBS=8`.
- The debug app was driven by scripts again, with the same stand-ins: the fixes above, the names in Italian, English and French, and a profile with the data of v0.5.0. All of it worked. That run found six more defects, and five are fixed. The row of an attempt in Compare Models is one of them: what an attempt may do without asking could not be read. Those five fixes have tests, and the changes to the page were seen in screenshots of the e2e setup, but they were not tried in the app.

### Left for later

- Only CI can compile the installer, the Unix and macOS branches, and run `scripts/smoke-paths.test.ts`, which needs `jq`.
- The macOS release build has not run since the merges. The Dock tile plug-in is new in it.
- A long answer of a model that is asked directly can stop at 4,096 tokens. The merge editor then says that the reply was cut off.
- Cancel in the merge editor and in the review order stops waiting, but the agent goes on for up to 180 seconds.
- Leaving the merge tab drops the resolutions not applied yet, without a question.
- The commit made from the gutter popup ignores the author, the date and the checks before a commit. That is upstream's design.
- A few progress sentences and error messages of the backend are still in English.
- After a change of language, the tree row "Database Consoles" keeps the old one until a restart.
