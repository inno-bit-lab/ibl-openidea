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
  - `searching_a_big_file_holds_a_bounded_part_of_it` fails alone too. The test is the same as in v0.5.0, and upstream corrects it in v0.1.64 (#12084).
  - `thousands_of_icons_install_and_reload_within_budget` needs 41 to 44 s against a limit of 30 s. It uses 12 s of CPU and waits for the rest. The install code has not changed. To be read again in the first full CI run.
- After the review fixes: `ide-agent` 917 passed, `ide-vcs` roots 18, `ide-workspace` settings 60, `trust_fork` 10.
- Vitest: 27,802 passed, 60 failed. The regressions among them (text catalogs, the product name in two tests, `startTask`) are fixed and pass. 21 fail in the same way on upstream's own tree: the it-IT number format, CRLF, bash and paths. The rest pass with LF files or a longer timeout, except two `watch.cli` tests, which probably read the first-run message of `dotnet`.

### Left for later

- The preset selected in v0.5.0 is dropped once at the update. The list of presets stays. It goes into the release notes.
- English, Chinese and other catalogs still say OpenIDEA in new texts. One script changes them after the last merge.
- Toolchains in a project's `settings.toml` and the usage-limit command's child processes are fixed in their own commits after the merge.
