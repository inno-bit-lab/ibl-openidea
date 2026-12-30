# Upstream resync to v0.1.60: analysis and plan

- **Date**: 2026-12-14
- **Status**: analysis done; stage 1 not started. The owner chose the base (`next/v0.3.2`). The decisions in section 5 are still open.
- **Branch**: `sync/upstream-v0.1.60`, cut from `next/v0.3.2`, with `main` (v0.3.1 release commits) merged in at `21acc986` with no conflicts.
- **Previous sync**: [`2026-10-31-upstream-sync-design.md`](2026-10-31-upstream-sync-design.md), [port map](2026-10-31-upstream-sync-port-map.md), [v0.3.1 ledger](2026-10-31-upstream-sync-v0.3.1-ledger.md).

## 1. Where the fork stands

`main` is the v0.3.1 release (`817e0ef5`). Its merge base with `upstream/main` is `06109aae` (upstream v0.1.31). Upstream `main` is 5,978 commits past that point, at v0.1.60 plus 49 untagged commits. Tracked files went from 3,201 to 9,726.

The upstream ancestry the fork records is honest. `504d859` (the v0.3.0 base) is a real ancestor of `main`. The 33 commits from `504d859` to `06109aae` match the v0.3.1 ledger one for one, and `git diff 06109aae main` deletes no upstream file. No upstream feature up to v0.1.31 is missing without a recorded reason.

`next/v0.3.2` holds 23 commits that never reached `main`: the light Pi profile for commit Suggest, the trust race admission gate with revocation and shutdown, Italian accessible names for menus, lists and dialogs, the localized commit suggestion, profile migration cleanup, and test and CI fixes. The sync starts from it so that this work is not lost a second time.

## 2. What the last sync lost

The v0.3.0 port rebuilt the fork on upstream by hand. The old fork history was then attached with `-s ours` merges (`2cd2eb03`, `904af483`, `e84ee7bc`, `78435008`, `127abeba`, `353cafd2`), which keep the port's tree and discard the other side. So git will never offer the discarded changes again. Every commit that landed on the old line after the port map snapshot is in `main`. The losses are in the v0.2.0 and v0.2.1 multi-repository Git UX that the port re-implemented only in part.

### 2.1 Lost with no record

| Id  | Feature                                                                                                                                                                                               | Evidence                                                                                                                                                                                                                                                                                                                                                                                                   | Restore                                         |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| D1  | Branches pane toolbar in the Git log: Show Only Favorites, Select Current, the Branch Settings menu with Git Settings…                                                                                | `8727ac7f:src/features/vcs/GitLog.tsx:560-700`, `branches.ts:342-380` (`filterFavoriteBranchTree`, `currentBranchFolderKeys`). None of these strings or symbols is in `main`, `next/v0.3.2` or `upstream/main`. The MT-3 plan (line 44) ported only Manage Remotes, Update and New Branch and never lists the rest as dropped. Upstream's `log/BranchesPanel.tsx` brings Expand All and Collapse All back. | S, after the resync, on `log/BranchesPanel.tsx` |
| D2  | Common branches in the multi-repository Branches popup: Update, Push…, Show Diff with Working Tree and Show History for a non-current local branch; delete a common remote branch in every repository | `deleteRemoteInRepos` is in the MT-3 plan (line 44) but in neither `main` nor `upstream/main`. `branchMenu.ts:136-167` on `main` is upstream's menu plus Compare with Current.                                                                                                                                                                                                                             | S, after the resync                             |
| D3  | The Remove Remote confirmation names the repository                                                                                                                                                   | old `gitMenuDialogs.tsx:537`                                                                                                                                                                                                                                                                                                                                                                               | S                                               |
| D4  | Repository nodes in the Commit view show a colour swatch and the current branch                                                                                                                       | `cd6b3a09`                                                                                                                                                                                                                                                                                                                                                                                                 | S                                               |

### 2.2 Dropped on purpose, where upstream does less

The coordinator approved these drops under delegation in October. The owner has not confirmed them, and they are probably most of what feels lost. Section 5 asks the owner to keep or reverse each one.

| Id  | Fork behaviour                                                                                      | What upstream offers                                              | Effort |
| --- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------ |
| C1  | One Branches tree node per branch name across repositories, aware of where it is checked out        | a tree per repository                                             | L      |
| C2  | Roots filter on any subset of repositories                                                          | one repository or all                                             | M      |
| C3  | "Select in Tree…" picker for the log's Paths filter; the two-pane Compare editor with several paths | text Paths filter; one path per Compare pane                      | M      |
| C4  | Cherry-pick of a selection that spans repositories (`2bbab62b`)                                     | selection limited to one repository                               | L      |
| C5  | Repository picker in the Tag and Reset dialogs                                                      | the commit's or the current repository                            | S      |
| C6  | Multi-repository graph layout (`computeMultiRepoGraph`)                                             | upstream `graphCommit`; quality difference not checked at runtime | M      |
| C7  | Group by Repository in the Commit view as a toggle                                                  | always grouped with two or more repositories                      | S      |
| C8  | Discovery of an existing Antigravity or JetBrains install of agy                                    | install from the agent registry only                              | M      |
| C9  | Website, licence and update links per agent in the catalog                                          | removed                                                           | S      |
| C10 | Standard nodejs, Git and npm folders always on PATH                                                 | user PATH only; clashes with the PATH budget fix                  | S      |
| C11 | Compare with Revision chooses among the file's own commits                                          | branches and tags of the selected repository                      | M      |

None of C1 to C11 or D1 to D4 is in `next/v0.3.2`.

## 3. What upstream added since v0.1.31

Release notes v0.1.32 to v0.1.60 and `git log`; v0.1.52 has a tag but no GitHub release.

- Platform: Wasm plugins and a marketplace (v0.1.36), a built-in MCP server (v0.1.40), the IPC refactor into `crates/ide-command` (v0.1.48, `be384e46`), crate tests moved to `tests/integration/` (v0.1.58), and a mobile companion app (v0.1.60).
- Agents: configurable executable and environment per agent, custom ACP agents, extra launch arguments for built-in agents (v0.1.54), Swarm mode and Agent Memory, rollback of agent turns.
- Git: History for Selection (v0.1.37), Generate Commit Message with a read-only agent (v0.1.47), repository choosers in the Git dialogs (v0.1.45 to v0.1.49), Directory Mappings (v0.1.49), Show Ignored Files and a branch comparison editor (v0.1.51), staging area mode, merge editor, Subversion.
- Windows: the killed process tree is waited for (v0.1.36), Stop ends the whole tree (v0.1.41), project windows stay within the work area (v0.1.52), and the child PATH is kept under the cmd.exe limit (v0.1.60).
- Languages and tools: Python, .NET, Swift, PHP, Ruby, Flutter, Go, Scala, Android, database tools, Docker, HTTP client.
- i18n: 8 new UI languages, but no Italian. The text catalog grew by about 8,160 entries, and the keyed catalog by 149. Upstream requires a complete catalog only for `zh`.
- Release: `release.yml` is split into `release.yml` and `release-build.yml`. New workflows: `nightly`, `mobile`, `homebrew`, `cnb-mirror`, `language-smoke`, `pr-check`, `plugins-index`, `docs-plugin-catalog`, `smoke-flake-report`, `cancel-on-close`. Sixteen non-test files hard-code `l0ng-ai` URLs.

Most upstream equivalents of fork-only features are known from release notes only. The code has not been compared, and the same assumption caused the C rows above. Section 5 sets the policy.

## 4. Plan

### 4.1 Stages

Conflicting files when merging each upstream point into `next/v0.3.2`, from `git merge-tree`:

| Target        | Files | modify/delete |
| ------------- | ----- | ------------- |
| v0.1.36       | 70    | 0             |
| v0.1.40       | 96    | 0             |
| v0.1.45       | 115   | 0             |
| v0.1.47       | 118   | 0             |
| v0.1.48       | 120   | 0             |
| v0.1.50       | 121   | 0             |
| v0.1.55       | 125   | 0             |
| v0.1.60       | 146   | 8             |
| upstream/main | 146   | 8             |

Upstream touches 117 to 154 fork files in every interval, so most of the conflict work happens at the first stage whatever the boundary. Stages keep the build fixes small enough to bisect:

1. **v0.1.47**, the last tag before the IPC refactor (`be384e46` is in v0.1.48).
2. **v0.1.55**, which absorbs the IPC refactor and still has no modify/delete conflicts.
3. **upstream/main**, with the test move and the `commands/agent.rs` removal.

Every merge and its commit run with `-c rerere.enabled=true`, so later stages reuse earlier resolutions without changing the shared repository config. The rules from the previous sync still hold. `src/bindings.ts` is regenerated, never merged by hand. `Cargo.lock` comes from the merged tree. Both take upstream's version as a placeholder until the tree compiles. VCS and agent files are resolved one by one, never with a blanket `--ours` or `--theirs`.

### 4.2 Guard against silent losses

A real merge does not turn every loss into a conflict: 40 fork files auto-merge although upstream changed them too, and 58 fork-only files are exposed to API drift. After each stage, every kept feature below must still be findable in the merged tree:

| Feature                            | Token                               | Where on `next/v0.3.2`                                                                      |
| ---------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------- |
| Commit Suggest backend             | `agent_complete`, `CompletionScope` | `crates/ide-host/src/ops/agent.rs`, `crates/ide-agent/src/lib.rs`                           |
| Light Pi profile for Suggest       | `pi_light`                          | `crates/ide-agent/src/pi_light.rs`                                                          |
| Agent presets and custom arguments | `agent_set_args`, `extra_args`      | `crates/ide-host/src/ops/agent.rs`, `crates/ide-agent/src/model.rs`                         |
| History for Selection              | `SelectionHistory`                  | `src/features/vcs/SelectionHistory.tsx`                                                     |
| Show Ignored Files                 | `vcs_ignored`                       | `crates/ide-host/src/rpc.rs`                                                                |
| Two-pane Compare Branches          | `CompareBranches`                   | `src/features/vcs/CompareBranches.tsx`                                                      |
| Repository pickers in Git dialogs  | dialog repo selects                 | `src/features/vcs/gitMenuDialogs.tsx:229,309,399,453-470,657,768-774,880`                   |
| Ancestor repository exclusion      | roots filtering                     | `crates/ide-vcs/src/roots.rs:70,291`                                                        |
| Dialog and balloon viewport clamp  | CSS max sizes                       | `src/ui/Dialog.module.css:21`, `Feedback.module.css:120,177`, `Notifications.module.css:19` |
| Identity migration and progress    | `check_destinations`                | `src-tauri/src/migrate.rs`                                                                  |
| Identifier                         | `it.innobitlab.iblopenidea`         | `src-tauri/tauri.conf.json`, `src-tauri/src/dev.rs`                                         |
| Windows process tree teardown      | `process_tree`                      | `crates/ide-core/src/lib.rs`                                                                |
| PATH budget                        | `extend_process_path`               | `crates/ide-tools/src/lib.rs`                                                               |
| Project trust and trust races      | `trust_gate`                        | `crates/ide-host/src/trust.rs`                                                              |
| Update Project without options     | `showUpdateOptions` default `false` | `crates/ide-core/src/workflow_settings.rs`                                                  |
| Italian UI                         | `it.json` complete                  | `src/platform/locales/it.json`, `src/platform/locales/text/it.json`, `textCatalog.test.ts`  |

```sh
for t in agent_complete CompletionScope pi_light agent_set_args extra_args SelectionHistory vcs_ignored CompareBranches check_destinations it.innobitlab.iblopenidea process_tree extend_process_path trust_gate showUpdateOptions; do
  printf '%s: ' "$t"; git grep -l "$t" -- src src-tauri crates | wc -l
done
```

A token that drops to zero stops the stage until someone explains it. If the fork version gives way to upstream's, write that down in section 6.

### 4.3 Release targets

The fork is for private use on one x86_64 PC, which dual boots Windows and Omarchy. By default the release builds only:

- Windows x64 (`x86_64-pc-windows-msvc`);
- Linux x86_64 for Omarchy. Omarchy is Arch based, so `.deb` and `.rpm` do not fit; the candidates are AppImage or a pacman package.

Other targets (Windows arm64, macOS, Linux arm64) stay in the workflow behind `workflow_dispatch` inputs and are off by default. The mobile app, which arrives at stage 3, is not built at all: `mobile.yml` is disabled and no mobile target goes into the release. Its sources stay in the tree, because removing them would only turn every later sync into delete conflicts. Upstream-only workflows are disabled or guarded to this repository. This change comes after the last stage, because upstream restructured the release workflows. An AppImage built on Ubuntu has not been tested on Arch with Hyprland and Wayland, so the owner checks it on the Omarchy install.

### 4.4 Verification and network

Only CI verifies a stage, and that needs a push of the sync branch. Before the first push, read the `on:` triggers of the new upstream workflows so that none of them publishes or mirrors anything from the fork. Local builds follow the slot rules of the previous sync.

The owner's home network is metered. Estimates measured on 2026-12-14 (crate sizes use the local cache average of 158 KB, so they are approximate):

| Item                                                                                                | Download or upload                                         |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Push of the sync branch (objects GitHub does not have yet)                                          | about 80 MB at stage 1, 140 MB at stage 2, 240 MB in total |
| Rust toolchain: none on PATH, only an old 1.88 folder under rustup; the workspace needs 1.96        | about 250 to 350 MB, once                                  |
| Crates: 1,060 missing from the local cache for `upstream/main` (962 already at stage 1; 252 cached) | about 150 to 300 MB, once                                  |
| npm: 212 new packages against the current lockfile                                                  | about 50 to 150 MB, once                                   |
| CI builds                                                                                           | none on the owner's network                                |

A first full local build at the end costs about 0.5 to 0.8 GB of download, plus tens of GB of disk for `target` (not measured). Later builds download almost nothing. Local builds therefore wait for an unmetered network, and each stage is verified in CI.

### 4.5 Italian

After each stage, the Italian catalogs (`src/platform/locales/it.json`, `src/platform/locales/text/it.json`) get every key upstream introduced, so `textCatalog.test.ts` passes for `it`. Untranslated upstream strings are part of the stage, not a later cleanup.

## 5. Decisions

Decided by the owner on 2026-12-14:

- **Fork features that upstream now covers too** (History for Selection, commit Suggest, repository pickers, Show Ignored Files, branch comparison, agent arguments): the fork version stays, because the owner tailored it. Only upstream elements that improve it are taken, on top of the fork version. Each overlap gets a parity note in section 6.
- **Italian**: aligned to new keys at every stage (section 4.5).
- **Size and download cost** of the resync (section 4.4): accepted, including a first local build.
- **Mobile app**: not built (section 4.3).

Still open:

1. **C1 to C11**: keep each one dropped, or restore it on top of upstream after the resync.
2. **Remote development server assets.** The `openidea-server-*.gz` builds serve remote development on Linux and macOS hosts. Should they follow the default (off) or stay on?

## 6. Stage log

### Stage 1: upstream v0.1.47

Merge commit `8150ea97`: 118 conflicting files. Twenty-five were mechanical, and three resolvers worked through the other 93 on disjoint sets (VCS, other frontend, backend with agents). Before the merge commit, the token guard and the "only fork files differ from v0.1.47" check both passed.

Follow-up work on the same branch:

- **Build.** `cargo check --workspace --all-targets` is clean. The fork initializers were adapted to upstream's new fields, and the fork's deploy `lstat` and `remove_empty_dir` were extended to upstream's FTP backend. `src/bindings.ts` was regenerated and has `agentComplete`, `agentSetArgs` and `vcsIgnored` again. `pnpm typecheck` is clean.
- **Branches pane.** The GitLog split dropped three fork features, which were ported onto upstream's `log/BranchesPanel.tsx`: New Branch and Update on every selected branch, the Manage Remotes… button, and the multi-selection menu.
- **Generate Commit Message.** Upstream's action is hidden. The fork's Suggest is the only entry point.
- **Italian.** The catalogs have every key of stage 1: 80 keyed and 3,454 text entries were added, and stale entries were dropped. Upstream text catalogs in other languages had their brand keys renamed to IBLOpenIdea, and entries for strings the fork replaced were removed. The locale tests pass.

Parity notes and decisions:

- **History for Selection.** The fork version stays. Upstream adds a backend `git log -L` that follows renames, a "Local Changes" row and an editor tab. The fork has client-side block tracking, a "Changes only" filter, a comparison of two revisions and real line numbers. Upstream's search keywords were added to the fork action. The owner decided on 2026-12-14 to graft rename following and the Local Changes row onto the fork version, then remove upstream's unused code.
- **Worktrees panel.** During the merge, upstream's tree of every repository's worktrees replaced the fork's repository picker. On 2026-12-14 the owner asked for the picker back, on top of upstream's panel.
- **Italian product names.** Product, language and protocol names, and short technical labels, stay in English (for example Ruby, FTP, SFTP, class loader). They are listed in `SAME_IN_IT` (owner, 2026-12-14).
- **Generate Commit Message.** The fork's Suggest stays. Upstream runs a short real agent task that is deleted afterwards. The fork uses a throwaway read-only session, the light Pi profile and the Restricted Mode cancel.
- **Push from one repository of several.** Upstream's dialog, restricted to that repository, now with the fork's "Set upstream" checkbox on top (owner, 2026-12-14).
- **Show Diff with Working Tree and Show Diff Between Branches.** These now use upstream's Compare tool window and comparison windows instead of the fork dialogs (owner, 2026-12-14).
- **Update of the current branch.** This now goes through upstream's `vcs.update` action, with the same effect (owner, 2026-12-14).
- **Process tree.** The fork's Windows job object and upstream's process-group and `taskkill` kill both remain, in `claude/cli.rs` and `ide-jsonrpc`. Folding them into one is left for a later tidy-up.

### Stage 2: upstream v0.1.55

Built in its own worktree (`.claude/worktrees/resync-stage2`, branch `sync/upstream-stage2`) while the stage 1 trust fixes were still running, from stage 1 plus the verified History for Selection and Worktrees work (`9168f3cb`). Merge commit `dbdf7502`: 84 conflicting files. Eleven were mechanical; the other 73 were split across three resolvers (VCS, other frontend, backend with agents). The fork commands `agent_complete`, `agent_set_args` and `vcs_ignored` were re-declared with upstream's IPC command declarations (v0.1.48). The fork menu labels were re-applied in `crates/ide-host/src/menu.rs`, where upstream moved the menu spec.

Owner decisions on 2026-12-14:

- **Show Ignored Files.** Upstream's mechanism (v0.1.51, `vcsIgnoredFiles`), with the fork's behaviour on top: available in every Commit view mode, ignored rows can't be deleted or checked, F4 and Local History work, and the fork's count text stays. The fork's `vcs_ignored` command is removed.
- **Repository pickers in Git dialogs.** Upstream's `RepoPicker`, with the fork's detail (folder icon and repository path).
- **History for Selection.** The entry is restored in the editor tab menu as well.
- **Settings › Version Control.** Upstream's Directory Mappings table replaces the fork's nested-roots listing.
- **Branches pane, several branches selected.** Upstream's menus act on the selection: Push… for every current branch, and Show Diff with Working Tree for each branch. The fork's Compare with Current and Checkout for a multi-branch selection are restored on top.
- **Push, "Set upstream".** In both the single-repository and the multi-repository dialog, the fork's rule applies: on and locked for a branch with no upstream, off and changeable for a tracked branch.
- **Group By › Module.** Upstream's rule: it is offered only when the project has modules.
- **New Worktree.** Upstream's behaviour: a branch that no worktree uses is checked out directly, with no `-wt` branch.
- **Agent launch arguments.** The fork's arguments field is the only one shown. Upstream's "Additional arguments" row for built-in ACP agents is hidden.

Security fixes after an independent review of the merged trust code (`30930494`):

- **Model-catalog discovery.** Merged upstream code made it reachable from an untrusted project through `agent_commands` (allowed in Restricted Mode) and `load_levels`, and it launched the agent CLI in the project folder. It now runs only when the project admits agents. A lookup in flight stops on revoke, close and shutdown.
- **Deleting or archiving a task while its session opens.** This left an untracked running agent, a bug inherited from upstream. Registration now refuses the session and kills it.
- **Revocation.** Agents are killed before upstream's content-root refresh, which can be slow with Maven.
- **`complete()`.** It re-checks the trust epoch after the launch lookup and before spawning.
- **Native agent processes.** Copilot and Codex run in the fork's Windows job object. Copilot discovery and its auth probe kill their process on drop.
- **Properties files.** A `\` escape keeps its meaning on save. Upstream #650 had removed the encoder branch that the fork's decoder relied on.
- **Identity.** The credential store and the plugin CLI use the fork's identifier. Secrets saved under the old service are copied once and never deleted. `dogfood:remote` reads the fork's settings folder, and the Windows icon source is the fork logo.

These fixes were made on stage 2. The first attempt, on stage 1, stopped part-way; its partial patch is kept only as a reference. The stage 1 branch must not be released on its own.

Verification (stage 2 code, before the trust fixes for the frontend; after them for Rust):

- `cargo check --workspace --all-targets --locked` passes.
- Clippy is clean with `-D warnings` on the crates touched.
- Fork-heavy Rust tests pass. Examples: `ide-agent` 529, the trust suites, `ide-vfs`, `ide-ssh`.
- Typecheck, knip, oxlint and the format check pass.
- Vitest: 17,907 passed. The failures are environment-only on this machine: Windows paths, timers and CRLF, the it-IT locale, tools missing from PATH, and timeouts under load.

Local test recipe on Windows: put `~/.cargo/bin` on a trimmed PATH, because the deep worktree path pushes test PATHs past cmd.exe's 8,191-character limit. Set `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.autocrlf GIT_CONFIG_VALUE_0=false`. Commit from a short `subst` drive, so lint-staged's argument lists fit, and pass `--max-arg-length` to lint-staged through `SIMPLE_GIT_HOOKS_RC`.

### Stage 3: upstream main (`26a73248`, v0.1.60 and later)

Built in `.claude/worktrees/resync-stage3`, branch `sync/upstream-stage3`. Merge commit `2553d7f9`: 105 conflicting files, of which 41 were mechanical. The rest were split across three resolvers (VCS, other frontend, backend) and a translator. The stage 2 CI fixes were merged in at `51ac50d9`.

Owner decisions on 2026-12-15:

- **CI.** Pull requests run only the light checks: changes, frontend, text catalog, cargo deny, and Rust on Ubuntu. The full matrix, e2e, the server, plugins and the language smoke run on push to `main` or by hand. During long work, intermediate checkpoints are not pushed to an open PR, so PR #36 (stage 2) was closed and the resync comes back as a single PR.
- **Release targets.** Windows x64 and Linux x86_64 as an AppImage for Omarchy, plus the Linux x86_64 remote-dev server, are built by default. Everything else is opt-in. The mobile app is excluded from the Cargo workspace and never built.
- **Phone pairing.** It stays on the desktop, but a paired phone cannot change project trust.
- **Nightly update channel.** It stays visible and points to the fork's releases.
- **Small fixes approved.** The History for Selection list scrolls to the keyboard selection. Agent arguments appear in the displayed launch command. A late Suggest answer that would overwrite a typed message shows a notice.

Follow-up on stage 3, after the merge:

- **Build.** Merge leftovers fixed in `ide-core` (a duplicate `tracing` key), `ide-agent` (provider options, session open errors, swarm `instructions`) and test literals in `ide-workspace` and `ide-host`. `Cargo.lock` differs from upstream only in the workspace versions, the dropped mobile crates, and `tracing-subscriber` for `ide-tools`. `bindings.ts` and `commands.snap` were regenerated; the snapshot differs from upstream by the three fork commands.
- **Headless agents.** Agents kept for automations after a window closes, and the managers the scheduler builds, now follow project trust: revocation from Settings, every scheduler tick (a `--scheduler` worker reads decisions made in the app), retention, and reopening the project.
- **Swarms.** They start only after admission is set, and their tick and member moves run only while the project admits agents. A push or pull in flight at revocation is dropped and its git killed. On Windows the kill does not reach hook processes that git already started. The swarm's git does not go through the restricted runner, because that would also turn off smudge filters such as Git LFS in trusted projects.
- **MCP server test.** `agent_mcp_test` runs under the project's agent admission, and revocation kills the server.
- **Gradle model reads.** On a grant they run outside the trust gate, so closing the project does not wait for them. Execution opens only if no close or later decision came in between.
- **Trust store and workspaces.** A trust reload reads the file under the lock. A container workspace needs every member trusted, and New Workspace refuses an untrusted member with the same message as attaching one. A member inside the container's own folder comes with the container's trust unless it was restricted on its own; the full CI found the stricter first version locked out workspaces whose projects sit in their folder.
- **Environment.** `DEVELOPER_DIR` is cleared before the gate opens. Project plugins unload on every revocation path, phone and server included.
- **Phones.** A paired phone can no longer change project or remote trust. Creating a project from a scaffold stays allowed: it trusts only the folder it just generated and refuses an existing non-empty one.
- **Identity.** The CLI and `--scheduler` run the identity migration without a dialog; the scheduler logs the report. The scheduler's login service uses `it.innobitlab.iblopenidea.scheduler` and `iblopenidea-scheduler.*`, so it no longer collides with an installed OpenIDEA.
- **Update sources.** The updater (Stable and Nightly) and the remote-dev server download only from the fork's GitHub releases. The CNB mirror is gone from both. The plugin index and the plugin SDK stay upstream's.
- **Agent arguments.** Arguments set through Arguments… appear in the launch command Settings shows.
- **Frontend.** History for Selection loads diffs on demand, like upstream, and keeps the fork's client-side tracking, 150-commit limit, rename following, Local Changes row and "Changes only". Suggest is offered only when the commit includes a Git repository. About, What's New and the boot screen link to the fork. Italian: 53 more names in `SAME_IN_IT`, orphaned entries removed.

The stage 2 e2e fixes were merged in at `e42d5e70`. In the branch comparison spec, the fork's Show Diff Between Branches button now opens upstream's Compare tool window tab. The agent arguments spec reads the executable as a combo box, and the commit message spec reads the message with `fieldText`.

Verification of the stage 3 tree, on Windows:

- `cargo check --workspace --all-targets --locked`, clippy with `-D warnings` on the whole workspace, and `cargo fmt --check` pass. Cargo still warns that `qrcode` in `ide-host` is unused; the manifest is upstream's and `phones.rs` uses the crate.
- Rust tests, run again after the follow-up: `ide-agent`, `ide-workspace`, `ide-tools` and `openidea` pass. In `ide-host` one upstream test failed because of the fork's rule that a container workspace needs every member trusted: its fixture did not trust a nested member, and now does. The other `ide-host` failures come from this machine. Two Maven tests fail on a corporate mirror in `~/.m2`, one test fails on a profile defined there, two formatter tests and one Gradle test fail because a POSIX test path resolves to the `subst` drive's root, the automation and plugin tests that fail under load pass alone, and `mcp_secrets` fails because the Windows watcher records the project's settings file in Local History. That code is the same as upstream's, but on Windows it can leave an MCP header value in Local History; this needs a follow-up.
- The plugin CLI scaffolds the SDK dependency from this fork's release tag; upstream has no `v0.3.x` tags.
- Typecheck, knip and oxlint pass. The format check fails only on `CLAUDE.md`, a symlink checked out as text on this machine.
- Vitest: 24,979 passed, 26 failed. Rerun alone, the fork's agent preset tests and the markdown preview pass. Every other failure is environmental: the it-IT locale, Windows paths and CRLF, bash scripts under Windows, dotnet units, cold-import timeouts, and the unstable main-menu test. Problems' local-inspection test already failed on stage 2.
- Playwright, on the specs the resync touched (agent arguments, agent version, boot, branch comparison, commit message, selection history): 11 passed with one worker. With several workers the first load hits the 10-second splash timeout on this machine.
