# Build and CI speed: where the time goes and what to do about it

First checkpoint, 2027-01-01, updated 2027-01-02. Branch `claude/build-speed-4e327d`, cut from `sync/upstream-v0.1.65` at 43af946f9e. Measures 1 to 6 are in `sync/upstream-v0.1.65`. One full CI run confirmed the times of the first four (53265281486, 2027-01-02); measure 6 came after it. Two of its test jobs ended red, for three unstable tests described below.

"Measured" means read from a CI run or timed on the development PC (Ryzen AI MAX+ 395, 16 cores, 64 GB, Windows 11). Everything else is marked as an estimate.

## Summary

The Rust build was slow mostly because two things in `ide-host` made the compiler repeat the same work thousands of times. Three small changes stop that. On the development PC, compiling the tests of everything above `ide-ssh` went from 980 to 377 seconds. None of them changes what the app does.

One more line shortens the release build from 115 to 71 minutes on the PC. An app built that way starts and works on Windows.

The rest of the time went to CI jobs that did one thing after another where they could run side by side. A full run with macOS now takes 80 minutes instead of 170, and 463 runner minutes instead of 569. The longest Rust job went from 75 to 36 minutes on Linux, from 104 to 56 on Windows and from 170 to 79 on macOS.

Converting the app to blood isn't possible today: it would drop macOS 11 to 14, and the language lacks things our code uses everywhere. A pilot on one small crate worked, but it built no faster than Rust.

## Where the time goes

### CI

Minutes per step, from the full run on the sync branch (53130689148) and the last push to `main` with an exact cache hit (52944960113).

| Job           | Clippy | Test build | Test run | Same steps on `main` |
| ------------- | ------ | ---------- | -------- | -------------------- |
| Rust, Linux   | 13.0   | 30.9       | 28.7     | 6.8, 14.0, 18.2      |
| Rust, Windows | 16.6   | 42.0       | 43.3     | 8.8, 20.5, 30.2      |
| Rust, macOS   | 31.4   | 96.9       | 40.1     | never runs there     |

The other jobs run beside these: the frontend job took 41 minutes, 40.4 of them in `pnpm test`, and the four E2E shards took 50, 44, 30 and 32. Setup is 1 to 2 minutes per job. No step waits for a free test slot: nextest keeps every core busy from start to end.

The release build of v0.5.0 compiled for 65 minutes on Linux, 79 on Windows and 139 on macOS, always from an empty cache. Everything below `ide-host` is done after 20 to 25 minutes. `ide-host`, the app and its optimised link take the remaining 48 (Linux), 61 (Windows) and 118 (macOS).

### One crate holds up the Rust build

`ide-host` has 183,000 lines in `src`, and 47 of the other 54 workspace crates are below it. rustc checks types and borrows on one thread, so while `ide-host` compiles, the remaining cores have almost nothing to do. `openidea`, the desktop app in `src-tauri`, can only start after it and was just as slow. In a cold local build of all the tests, third-party crates were done after about 8 minutes. For the next 10, only two compiler processes ran: `ide-host` and its unit tests, on one core each, with 8.2 and 9.5 GB of memory. A macOS runner has 7 GB, which probably explains why its test build printed nothing for 65 minutes. The log doesn't show memory, so this is a guess.

### Why ide-host is slow

Two thirds of its compile time went into one question: may this future move to another thread? rustc answers by walking every type the future can reach. Almost every command reaches `Host` or `Project`, and through them most of the app. Two things made that walk expensive:

1. **SSH key types.** Since upstream 56f615ccf6 (2026-12-23) an SSH session also carries ML-DSA keys, whose sizes are computed by arithmetic on types. rustc repeated that arithmetic in 1,960 functions.
2. **Lifetimes in the app's state.** rustc doesn't keep its answer for a type that has a lifetime anywhere inside, so the whole walk starts again for the next function. Every `dyn Trait` has one, and `Host`, `Project` and `PluginHost` reach many of them, some inside sqlx, redb and tokio. In one compile, 4.5 million proofs were repeats.

A small model (14 nested structs, 60 async functions) shows the second effect alone. With only plain types at the bottom, these proofs take 0.01 s. With one `&'static str`, `Cow<'static, str>` or `dyn Trait` there, they take 0.17 s, and the derive below brings them back to 0.01 s.

Type-checking `ide-host` alone. The first row ran with 12 jobs and the others with 4, which hardly matters for a step that uses one thread:

| Variant                                     | Seconds |
| ------------------------------------------- | ------- |
| As it was                                   | 199     |
| SSH types hidden inside `ide-ssh`           | 156     |
| `Host`, `Project`, `PluginHost` proved once | 127     |
| Both                                        | 60      |

`AppState` in `src-tauri` had the same problem one level up. Proved once as well, it takes the check of `openidea` alone from 93 to 57 seconds.

The same test build, 6 jobs, with everything from `ide-ssh` up compiled again:

| Part                  | Before | Two fixes | With `AppState` |
| --------------------- | ------ | --------- | --------------- |
| Whole build           | 980 s  | 427 s     | 377 s           |
| `ide-host` library    | 464 s  | 158 s     | 150 s           |
| `ide-host` unit tests | 503 s  | 231 s     | 211 s           |
| `openidea` library    | 448 s  | 205 s     | 143 s           |
| `openidea` unit tests | 417 s  | 189 s     | 120 s           |

An earlier pair of runs gave 1,138 and 430 s, but the first ran while another job was using the disk and CPU.

The first change hides the SSH types behind `dyn Any` inside `ide-ssh`. The other two add `#[derive(ide_command::SendSync)]` to four structs. The derive declares them thread-safe and makes the compiler check each field once, so a field that isn't thread-safe still stops the build.

### Building all the tests on the development PC

Use 6 to 8 jobs: `CARGO_BUILD_JOBS=8`. With the default 20 the build ran out of virtual memory twice, in two worktrees. The second time, other programs already held about 50 GB. The sign is `os error 1455`, sometimes followed by hundreds of unrelated errors that start with an E0786 on `ide_host`. With 6 jobs it didn't happen.

## Measures

Ranked by what they save in waiting time. "Sync cost" is what the change adds to every merge from upstream.

| #   | Measure                                                                | Gain                                                                                                                                                                                                           | Risk                                                                                                                                                       | Sync cost                                                                                                                | State                          |
| --- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| 1   | Stop rustc from proving the same thing again in `ide-host` and the app | Test build 980 to 377 s on the PC (measured). In CI, the test build went from 42 to 34 minutes on Windows and from 97 to 44 on macOS (measured)                                                                | Low: same behaviour, every field still checked                                                                                                             | One line on each of four structs, 35 added lines in `ide-command`, about eight changed lines in `ide-ssh`, two new files | In the sync branch             |
| 2   | Run clippy and the `ide-build` tests beside the other Rust tests       | With measure 1, the longest Rust job: Linux 75 to 36 minutes, Windows 104 to 56, macOS 170 to 79 (measured)                                                                                                    | Low                                                                                                                                                        | A few lines in `ci.yml`                                                                                                  | In the sync branch             |
| 3   | Frontend unit tests in four shards                                     | 41 to 11 minutes (measured)                                                                                                                                                                                    | Low: each file runs in exactly one shard                                                                                                                   | One job in `ci.yml`                                                                                                      | In the sync branch             |
| 4   | E2E in six shards instead of four                                      | 51 to 28 minutes (measured)                                                                                                                                                                                    | Low: the six lists add up to the same 2,271 tests                                                                                                          | Three lines in `ci.yml`                                                                                                  | In the sync branch             |
| 5   | Don't save Rust caches that no release can read                        | Frees 5.1 of the 10.5 GB in use, so the caches of `main` stay                                                                                                                                                  | None: releases always started cold                                                                                                                         | Two lines                                                                                                                | In the sync branch             |
| 6   | Build `src-tauri`'s library as `rlib` only                             | Release build on the PC 6,907 to 4,256 s (measured), 38% less. The test build gains little: 377 to 366 s. In CI, at the same ratio: Linux 65 to about 40 minutes, Windows 79 to 49, macOS 139 to 86 (estimate) | Low, but it touches what ships. `openidea.exe` comes out 1,536 bytes smaller, of 436 MB; that app starts and works on Windows, Linux and macOS are untried | One line                                                                                                                 | In the sync branch             |
| 7   | Split the Windows and macOS test runs in two                           | 20 to about 10 minutes and 34 to about 17 (estimate)                                                                                                                                                           | Low                                                                                                                                                        | A few lines                                                                                                              | Proposal, costs runner minutes |

On measure 6: `src-tauri` asks for its library in three formats, a static library, a DLL and the Rust one. Nothing uses the first two, because the phone app is a crate of its own in `mobile`. Because of them the compiler translates every dependency twice, links an 81 MB DLL that nobody ships, and can't start on the app until `ide-host` is completely done.

Both builds started from an empty folder with 10 jobs and measure 1 in place, except for `AppState`. The last step, which neither format affects, took 1,688 and 1,675 s, so the PC was equally fast both times.

A third build, with the real interface inside and the PC in use for other work, took 82 minutes. That app was started on Windows with a profile of its own: first response after one second, and no error or warning in its log. Opening a project and a file, editing and saving, the commit window, the Git history, search in files and the terminal all worked. The tests of `openidea` pass with this change, except `installs_a_server_and_finds_it_again`, which fails now and then without it too; run alone it passed 20 times out of 20.

Looked at and left out:

- **A shared compiler cache (sccache).** 93% of the commits that change Rust code force `ide-host` to compile again, so the slow crate would almost never come from the cache. The space on GitHub is already full.
- **Merging test binaries.** `ide-host` has 16 small ones beside its main one. Merged, they would save at most 150 of the 1,150 compiler-seconds that are left, and every upstream change to those 16 files would conflict.
- **Optimising dependencies less in CI.** Tests build them at `opt-level = 2`. On a cold run they keep our crates waiting for 10 to 14 minutes before `ide-host` starts; with the cache of `main` it is 2 to 3. Lower levels would shorten cold runs only, and the tests that lean on SQLite, wasmtime and encryption would run slower. Not measured.
- **Less debug info.** Nothing left to cut: our crates keep line numbers only, dependencies have none.
- **A faster linker on Windows.** The LLVM linker that comes with Rust builds `ide-host`'s largest test binary, compile included, in 43 s both times. Microsoft's took 63 and 47. On a small binary there is no steady difference. Too little for a setting that could behave differently from the release.
- **Faster linkers on Linux and macOS.** Rust already links with LLD on Linux x64. On macOS it uses Apple's linker; the LLD that comes with Rust is untried there, and CI would be the only place to try it.
- **A lighter release profile.** One codegen unit and thin LTO make the release slow to build and the app small and fast. `release-fast` in `Cargo.toml` turns both off, but it would change what ships. Not measured.
- **Building the release binaries once.** Already so: the signing step packs what the compile step built, and the two servers are for other targets than the desktop app.
- **Duplicate dependencies.** 40 crates are present in more than one version. All their versions together are 175 of the 1,890 compiler-seconds spent on third-party code, so removing every duplicate would save less than that.
- **Cutting `ide-host` into smaller crates.** It would help most, and upstream edits that crate in 47% of its Rust commits, so every merge would hurt. Measure 1 removes most of the reason.
- **The owner's PC or a MacBook as a runner.** The repository is public, so a pull request could run its code on that machine. It is safe only if pull requests never reach it: manual runs and pushes to `main` only, in a throwaway virtual machine, with approval required for outside contributors.

## Converting the project to blood

Answer: no for the application. The next two sections are a desk reading of blood v0.0.30 (2027-01-01) and its documents. The pilot after them was built and measured.

[blood](https://github.com/anomalyco/blood) is a programming language that compiles to native code and WebAssembly. Its repository is three weeks old, its README calls it "early pre-alpha" with no compatibility before 1.0, and it releases several times a week. Converting to it means rewriting code.

### What rules out the whole application

- **macOS.** blood builds for macOS 15.0 and refuses anything older. We ship for macOS 11, so one blood part inside the app would drop macOS 11 to 14.
- **Windows.** The owner's main platform is "experimental" there. It builds programs and DLLs, no static libraries, so each blood part would be one more DLL to sign, install and update.
- **Language.** It has no `dyn`, associated types or generic trait methods. Our crates use `dyn` 1,085 times, among others for version control backends, plugins and agents.
- **Libraries.** The app stands on Tauri, tokio and wasmtime, among 1,253 packages. Tauri apps are written in Rust, and our plugins are `wasm32-wasip2` components, a target blood doesn't list.
- **Size.** About 1.06 million lines of Rust in 54 crates, plus the React window, which would stay as it is.
- **Upstream.** It writes Rust: 2,038 commits changed Rust code in December alone. Every converted file leaves the merges for good, and each later fix to it has to be written again by hand.

### What could live beside Rust

blood exports C functions, so a part that takes text or numbers and returns them can sit behind a C header. That fits small pure-logic crates: parsers, formatters, version comparisons. It doesn't fit async code, anything holding a project, or anything that talks to Tauri or the plugins.

Those small crates are not what makes the build slow. `ide-jvm-attach`, 2,600 lines, type-checks in 0.24 s; `ide-host` takes 199 s and is the crate that fits least.

### The pilot

The pilot converts the text-only part of `ide-jvm-attach`: class histograms, Java properties files, JDK version strings and heap dump replies. That is about 250 lines of logic with 17 tests, and it uses no files, processes or network. The crates with the fewest lines fit worse: `ide-command` is a procedural macro, `ide-fonts` and `ide-drag-out` call system APIs, and `ide-jvm-inspect` has 4 tests and an async stream.

The blood version sits in a folder of its own next to an equal Rust extract, and nothing in the app uses either. blood and the LLVM tools it needs on Windows came from the official GitHub releases, 374 MB with both checksums verified. They were unpacked in one folder, without an installer and without touching the system `PATH`.

All 17 tests pass in blood too. On 200,000 random texts the two versions gave the same results.

Seconds on the development PC, median of five runs, and sizes:

|                                       | Rust    | blood   |
| ------------------------------------- | ------- | ------- |
| Tests, from nothing                   | 2.28    | 4.07    |
| Tests, one line changed               | 1.77    | 2.62    |
| Tests, nothing changed                | 0.12    | 0.30    |
| Check only, one line changed          | 0.30    | 0.31    |
| Optimised DLL, from nothing           | 2.33    | 2.18    |
| Optimised DLL, one line changed       | 2.17    | 1.45    |
| DLL size, bytes                       | 127,488 | 125,440 |
| Reading a 5.6 MB histogram, ms        | 45.6    | 29.4    |
| Lines of code, without tests/comments | 245     | 251     |
| Lines of tests                        | 179     | 130     |

Tests, which is what a developer waits for, are slower in blood. The optimised DLL after a small change is faster. The reading times don't compare like with like, because the blood version handles fewer kinds of space.

What had to be given up:

- **Unicode spaces.** blood's `trim` knows ASCII spaces only. With a no-break space or a similar character in the text, three of the four parsers give a different result from Rust's.
- **A static library.** blood refuses to build one on Windows, so the result is a DLL.
- **Long durations.** blood's `Duration` ends at 292 years and ours can hold more, so the pilot has a type of its own.
- **Errors across the C boundary.** When blood code traps, the C caller gets a 0 and has to ask for the error code separately.

The pilot changes nothing in the answer: blood works for small text parsers, those parsers are not what makes the build slow, and macOS 11 to 14 would still be lost. It is worth another look when blood reaches 1.0 or supports older macOS.

## What is on the branch

| Commit     | Content                                            | Checked                                                                                                          |
| ---------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 3777c656b7 | Frontend unit tests in four shards                 | The shards together hold every test file once                                                                    |
| e5337aa56c | Release jobs stop saving Rust caches               | Read in the logs: no release ever restored one                                                                   |
| 30e2ed2cb6 | Clippy and the `ide-build` tests in their own jobs | Workflow parses; `ide-build` compiles alone with the features it has in the workspace                            |
| df960bf545 | E2E in six shards                                  | The six lists add up to the full suite, no test twice                                                            |
| 6abfbc91fe | SSH types hidden inside `ide-ssh`                  | 191 tests of `ide-ssh` and `ide-remote` pass, clippy clean                                                       |
| 670cb2e366 | `SendSync` on `Host`, `Project`, `PluginHost`      | The macro's two examples pass, including one that must not compile; clippy clean on `ide-command` and `ide-host` |
| 3018d42fb9 | `SendSync` on `AppState`                           | Clippy clean on `openidea`. One of its tests fails now and then, also on the sync branch without these changes   |

The whole Rust suite ran once on this branch, on the development PC: 11,927 passed and 33 failed. 28 of the 33 fail on `sync/upstream-v0.1.65` too, without these changes. 14 of those need Maven Central. The other five passed three times out of three when run alone, so the load of the whole suite is the likely reason; two of them had hit a 5-second limit. Clippy is clean on the whole workspace.

The CI run compiled the three fixes on Linux, Windows and macOS, with clippy clean on all three.

Measure 6 is the commit "build(app): compile the desktop library in one form only". No CI run has compiled it yet.

The `ide-build` tests, run alone as the new job does, can't all pass on this PC without downloading packages. With Maven offline, 660 pass and 14 fail for packages that only Maven Central can supply. The same 14 fail in the binary built with the whole workspace, so running the crate alone isn't the cause. In the CI run this job passes on all three platforms.

### The CI run

Run 53265281486, started by hand on 2027-01-02 with macOS on, against run 53130689148. Both started without a cache. Minutes of the longest job of each kind:

| Jobs           | Before | Estimate | Measured |
| -------------- | ------ | -------- | -------- |
| Rust, Linux    | 75     | 36       | 36       |
| Rust, Windows  | 104    | 52       | 56       |
| Rust, macOS    | 170    | 79       | 79       |
| Frontend tests | 41     | 11       | 11       |
| E2E            | 51     | 26       | 28       |

23 of the 25 jobs that do the work passed. The Rust tests ended red on two platforms, for 1 test of 11,260 on Windows and 2 of 12,494 on macOS. A failed step makes the job skip its last two checks, which take 13 seconds on Linux, so the times above still hold.

| Platform | Test                                                                               | Why it fails now and then (by reading)                                            |
| -------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Windows  | `ide-terminal` `commands_come_from_the_shells_path`                                | Adds a file and expects the folder's time to change; on Windows it can stay equal |
| macOS    | `ide-agent` `a_task_runs_until_its_last_opencode_child_ends`                       | Looks at a state 100 ms after the turn ends                                       |
| macOS    | `ide-host` `wall_clock_timeout_records_wasm_cpu_and_stalled_host_call_diagnostics` | Expects a call to outlast a 160 ms limit                                          |

The only change here near any of them is the derive on `PluginHost`, which adds nothing that runs. All three passed in the earlier full runs we looked at. On the development PC the Windows one fails too: 23 times in 167 runs, with a binary built before these changes. `.config/nextest.toml` already has a list of such tests that get a second and third attempt.

The split jobs give the Rust caches new names, so the first run on `main` after a merge starts cold too, and from then on `main` keeps three Rust caches per system instead of one.

The jobs have new names, such as `Rust (ubuntu-latest, clippy)` and `E2E (1/6)`. `main` has no required checks today, so nothing waits for the old ones. Pull requests still run Linux only.

## Decisions for the owner

1. Decided on 2027-01-02: everything on this branch goes into `sync/upstream-v0.1.65`, the CI changes and this report included. The commit ids in this report are those of `sync/upstream-v0.1.65`.
2. Done on 2027-01-02: the CI run that checks the estimates.
3. Decided on 2027-01-02: `src-tauri` is built as `rlib` only. It works on Windows. Linux compiles it with the next CI run, macOS with the next release or a run with macOS on.
4. Done on 2027-01-02: the blood pilot. Recommended: stop here.
5. Whether to offer the three fixes to upstream, which has the same slow build. If they take them, our merges get simpler.
