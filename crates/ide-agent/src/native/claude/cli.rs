//! Starting `claude` in stream-json mode, one process per session.

use ide_core::{CancellationToken, process_tree::ProcessTree};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncWrite};

/// The flags every session runs with: the Agent SDK's, as its process transport passes them.
pub(super) const BASE_ARGS: &[&str] = &[
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompt-tool",
    "stdio",
    "--include-partial-messages",
    "--thinking-display",
    "summarized",
    ALLOW_BYPASS,
];

/// Offers the bypass permission mode. Claude Code refuses it as root (see [`refuses_root`]).
pub(super) const ALLOW_BYPASS: &str = "--allow-dangerously-skip-permissions";

/// Claude Code's output when it exits because it was asked to allow bypassing permissions as root
/// (a container's or server's root user), unless `IS_SANDBOX=1` says it runs in a sandbox.
pub(super) fn refuses_root<'a>(output: impl IntoIterator<Item = &'a String>) -> bool {
    output.into_iter().any(|l| l.contains("cannot be used with root/sudo privileges"))
}

/// How a session's process starts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Start {
    New {
        id: String,
    },
    Resume {
        id: String,
        at: Option<String>,
    },
    /// A copy of `from` (up to `at`) under the id `id`.
    Fork {
        from: String,
        id: String,
        at: Option<String>,
    },
}

impl Start {
    pub fn args(&self) -> Vec<String> {
        let mut out: Vec<String> = BASE_ARGS.iter().map(|a| (*a).to_owned()).collect();
        let mut push = |a: &str, v: &str| {
            out.push(a.to_owned());
            out.push(v.to_owned());
        };
        match self {
            Start::New { id } => push("--session-id", id),
            Start::Resume { id, at } => {
                push("--resume", id);
                if let Some(at) = at {
                    push("--resume-session-at", at);
                }
            }
            Start::Fork { from, id, at } => {
                push("--resume", from);
                if let Some(at) = at {
                    push("--resume-session-at", at);
                }
                out.push("--fork-session".into());
                out.push("--session-id".into());
                out.push(id.clone());
            }
        }
        out
    }
}

pub(super) struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
}

/// A running CLI: its stdio, its local OS process id (if any), and a token that kills it
/// when cancelled. Its stdout ending means it is gone.
pub(super) struct CliIo {
    pub stdin: Pin<Box<dyn AsyncWrite + Send>>,
    pub stdout: Pin<Box<dyn AsyncRead + Send>>,
    pub kill: CancellationToken,
    pub stop_with_commands: Option<tokio::sync::mpsc::Sender<tokio::sync::oneshot::Sender<()>>>,
    pub pid: Option<u32>,
}

pub(super) type OnStderr = Arc<dyn Fn(String) + Send + Sync>;

pub(super) trait Cli: Send + Sync + 'static {
    fn launch(&self, launch: &Launch, on_stderr: OnStderr) -> std::io::Result<CliIo>;
}

/// The real `claude`.
pub(super) struct Process;

impl Cli for Process {
    fn launch(&self, l: &Launch, on_stderr: OnStderr) -> std::io::Result<CliIo> {
        use std::process::Stdio;
        let mut cmd = tokio::process::Command::new(&l.program);
        ide_core::process::prepare_with(cmd.as_std_mut(), l.env.iter().map(|(name, _)| name));
        // Fork (Windows): a suspended start assigned to a job object that owns the whole tree.
        ProcessTree::contain(cmd.as_std_mut());
        // Upstream: `claude` may be a wrapper (`claude.cmd` → node): stopping it stops what it
        // started. Its own process group on Unix (where `ProcessTree` is a no-op); a no-op on Windows.
        ide_core::process::own_group(cmd.as_std_mut());
        cmd.args(&l.args)
            .current_dir(&l.cwd)
            .envs(ide_core::process::shell_env())
            .envs(l.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            // Started from inside Claude Code (a terminal in it), the CLI would think it is nested.
            .env_remove("CLAUDECODE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd.spawn()?;
        let pid = child.id();
        #[cfg(windows)]
        let tree = {
            let handle = child.raw_handle().ok_or_else(|| std::io::Error::other("child handle unavailable"))?;
            // SAFETY: child remains owned during this temporary handle borrow.
            let borrowed = unsafe { std::os::windows::io::BorrowedHandle::borrow_raw(handle) };
            ProcessTree::adopt(&borrowed)?
        };
        #[cfg(not(windows))]
        let tree = ProcessTree::adopt(&child)?;
        let stdin = child.stdin.take().ok_or_else(|| std::io::Error::other("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("no stdout"))?;
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(ide_jsonrpc::output::read_lines(stderr, move |line| on_stderr(line)));
        }
        let kill = CancellationToken::new();
        let token = kill.clone();
        let (stop, mut requests) = tokio::sync::mpsc::channel::<tokio::sync::oneshot::Sender<()>>(1);
        tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => {}
                _ = token.cancelled() => {
                    if let Err(error) = tokio::task::spawn_blocking(move || tree.kill()).await {
                        tracing::warn!(%error, "Claude process-tree teardown task failed");
                    }
                    // Upstream's process-group kill covers Unix; on Windows the job above ended the tree.
                    #[cfg(unix)]
                    if let Some(pid) = child.id() {
                        let _ = tokio::task::spawn_blocking(move || ide_core::process::kill_tree_of(pid)).await;
                    }
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                }
                Some(done) = requests.recv() => {
                    stop_with_commands(&mut child, tree).await;
                    let _ = done.send(());
                }
            }
            // On a natural exit the owned job closes here and ends descendants.
        });
        Ok(CliIo { stdin: Box::pin(stdin), stdout: Box::pin(stdout), kill, stop_with_commands: Some(stop), pid })
    }
}

async fn stop_with_commands(child: &mut tokio::process::Child, tree: ProcessTree) {
    let pid = child.id().filter(|&p| safe_pid(p));
    #[cfg(unix)]
    let killed = if let Some(pid) = pid {
        tokio::task::spawn_blocking(move || {
            freeze_commands(pid, ide_core::process::descendants, |pid, sig| {
                let pid = rustix::process::Pid::from_raw(pid as i32).unwrap();
                rustix::process::kill_process(pid, sig).is_ok()
            })
        })
        .await
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    if let Some(pid) = pid {
        let _ = tokio::task::spawn_blocking(move || ide_core::process::kill_tree_of(pid)).await;
        let _ = child.start_kill();
    }
    let _ = child.wait().await;
    // Fork (Windows): `taskkill /T` above follows live parents only. The job also ends the commands
    // whose parent has already exited.
    if let Err(error) = tokio::task::spawn_blocking(move || tree.kill_after_exit()).await {
        tracing::warn!(%error, "Claude process-tree teardown task failed");
    }
    #[cfg(unix)]
    if !killed.is_empty() {
        let _ = tokio::task::spawn_blocking(move || wait_for_commands(killed)).await;
    }
}

fn safe_pid(pid: u32) -> bool {
    pid > 1 && pid != std::process::id() && (!cfg!(unix) || i32::try_from(pid).is_ok())
}

// Commands can have their own process groups. Once claude exits, its reparented commands
// are indistinguishable from unrelated processes. Walk the tree with claude stopped so it
// cannot start more commands. Signal by pid because a group can include processes outside the tree.
#[cfg(unix)]
fn freeze_commands(
    root: u32,
    mut descendants: impl FnMut(u32) -> Vec<u32>,
    mut signal: impl FnMut(u32, rustix::process::Signal) -> bool,
) -> Vec<u32> {
    use rustix::process::Signal;
    use std::collections::BTreeSet;

    if !safe_pid(root) || !signal(root, Signal::STOP) {
        return Vec::new();
    }
    let snapshot = |pids: Vec<u32>| pids.into_iter().filter(|&p| p != root && safe_pid(p)).collect::<BTreeSet<_>>();
    let mut stopped = BTreeSet::new();
    let mut latest = snapshot(descendants(root));
    for _ in 0..5 {
        let new: Vec<_> = latest.difference(&stopped).copied().collect();
        if new.is_empty() {
            break;
        }
        stopped.extend(new.into_iter().filter(|&p| signal(p, Signal::STOP)));
        latest = snapshot(descendants(root));
    }
    // A command orphaned after our SIGSTOP would otherwise remain suspended.
    for &pid in stopped.difference(&latest) {
        signal(pid, Signal::CONT);
    }
    latest.into_iter().filter(|&p| signal(p, Signal::KILL)).collect()
}

#[cfg(unix)]
fn wait_for_commands(mut killed: Vec<u32>) {
    use std::time::{Duration, Instant};
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        killed.retain(|&p| ide_core::process::process_alive(p));
        if killed.is_empty() {
            return;
        }
        if Instant::now() >= deadline {
            tracing::warn!(?killed, "Claude commands still present after rollback stop");
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Starts a program on another machine.
pub(crate) type StartRemote = Arc<dyn Fn(crate::machines::RemoteLaunch) -> crate::machines::RemoteIo + Send + Sync>;

/// `claude` on another machine. Files this side wrote for it go along (`--mcp-config`, which holds
/// MCP credentials) or are left out (`--add-dir` folders that are only here).
pub(super) struct Remote(pub StartRemote);

impl Cli for Remote {
    fn launch(&self, l: &Launch, _on_stderr: OnStderr) -> std::io::Result<CliIo> {
        let mut args = Vec::with_capacity(l.args.len());
        let mut files = Vec::new();
        let mut it = l.args.iter();
        while let Some(arg) = it.next() {
            match arg.as_str() {
                "--add-dir" => {
                    it.next();
                }
                "--mcp-config" => {
                    let Some(value) = it.next() else { continue };
                    let value = if Path::new(value).is_file() {
                        let name = format!("mcp-{}.json", files.len());
                        files.push((name.clone(), std::fs::read_to_string(value)?));
                        crate::machines::RemoteLaunch::file_arg(&name)
                    } else {
                        value.clone()
                    };
                    args.extend(["--mcp-config".to_owned(), value]);
                }
                _ => args.push(arg.clone()),
            }
        }
        let io = (self.0)(crate::machines::RemoteLaunch {
            program: l.program.clone(),
            args,
            env: l.env.clone(),
            cwd: l.cwd.to_string_lossy().into_owned(),
            files,
        });
        Ok(CliIo { stdin: io.stdin, stdout: io.stdout, kill: io.kill, stop_with_commands: None, pid: None })
    }
}

/// Claude Code's configuration directory (`CLAUDE_CONFIG_DIR`, else `~/.claude`); an empty value counts as
/// unset, and a leading `~` is the user's home.
pub(crate) fn config_dir(env: &[(String, String)]) -> Option<PathBuf> {
    let set = env
        .iter()
        .find(|(k, v)| k == "CLAUDE_CONFIG_DIR" && !v.is_empty())
        .map(|(_, v)| PathBuf::from(crate::provider::expand_home(v)))
        .or_else(|| std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()).map(PathBuf::from));
    set.or_else(|| {
        std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(|h| Path::new(&h).join(".claude"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    mod process_groups {
        use super::*;
        use ide_core::process::process_alive;
        use std::process::Command;
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::time::{sleep, timeout};

        #[test]
        fn commands_appearing_between_snapshots_are_stopped_before_being_killed() {
            use rustix::process::Signal;
            let ids: Vec<_> = (2..).filter(|&p| safe_pid(p)).take(3).collect();
            let (root, parent, leaf) = (ids[0], ids[1], ids[2]);
            let mut snapshots = [vec![parent], vec![parent, leaf], vec![parent, leaf]].into_iter();
            let mut signals = Vec::new();
            let killed = freeze_commands(
                root,
                |_| snapshots.next().unwrap(),
                |p, sig| {
                    signals.push((p, sig));
                    true
                },
            );
            assert_eq!(killed, [parent, leaf]);
            assert_eq!(
                signals,
                [
                    (root, Signal::STOP),
                    (parent, Signal::STOP),
                    (leaf, Signal::STOP),
                    (parent, Signal::KILL),
                    (leaf, Signal::KILL)
                ]
            );
        }

        #[test]
        fn a_stopped_command_missing_from_the_latest_snapshot_is_resumed() {
            use rustix::process::Signal;
            let ids: Vec<_> = (2..).filter(|&p| safe_pid(p)).take(2).collect();
            let (root, child) = (ids[0], ids[1]);
            let mut snapshots = [vec![child], vec![]].into_iter();
            let mut signals = Vec::new();
            let killed = freeze_commands(
                root,
                |_| snapshots.next().unwrap(),
                |p, sig| {
                    signals.push((p, sig));
                    true
                },
            );
            assert!(killed.is_empty());
            assert_eq!(signals, [(root, Signal::STOP), (child, Signal::STOP), (child, Signal::CONT)]);
        }

        #[test]
        fn unsafe_pids_are_never_signalled() {
            let unsafe_pids = [0, 1, std::process::id(), u32::MAX];
            for root in unsafe_pids {
                freeze_commands(root, |_| panic!("unexpected snapshot"), |_, _| panic!("unexpected signal"));
            }
            let root = (2..).find(|&p| safe_pid(p)).unwrap();
            let killed = freeze_commands(
                root,
                |_| unsafe_pids.to_vec(),
                |p, sig| {
                    assert_eq!((p, sig), (root, rustix::process::Signal::STOP));
                    true
                },
            );
            assert!(killed.is_empty());
        }

        #[test]
        fn a_growing_tree_is_frozen_for_at_most_five_rounds() {
            let ids: Vec<_> = (2..).filter(|&p| safe_pid(p)).take(7).collect();
            let mut snapshots = 0;
            let killed = freeze_commands(
                ids[0],
                |_| {
                    snapshots += 1;
                    ids[1..=snapshots].to_vec()
                },
                |_, _| true,
            );
            // The final snapshot checks membership after the fifth round of stops.
            assert_eq!(snapshots, 6);
            assert_eq!(killed, ids[1..]);
        }

        struct Neighbor(std::process::Child);

        impl Drop for Neighbor {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        fn group(pid: u32) -> u32 {
            let ps = Command::new("ps").args(["-o", "pgid=", "-p", &pid.to_string()]).output().unwrap();
            assert!(ps.status.success());
            String::from_utf8(ps.stdout).unwrap().trim().parse().unwrap()
        }

        async fn check_stop(with_commands: bool) {
            let mut neighbor = Neighbor(Command::new("sleep").arg("30").spawn().unwrap());
            // Both commands exit on EOF, even if the test unwinds before reading their pids.
            let leaf = r#"echo "$$"; read -r -t 30"#;
            let parent = r#"set -m; echo "$$"; bash -c "$1" <&3 & read -r -t 30 <&3; wait"#;
            let root = r#"set -m; exec 3<&0; bash -c "$1" bash "$2" <&3 & wait"#;
            let launch = Launch {
                program: "bash".into(),
                args: ["-c", root, "bash", parent, leaf].map(String::from).to_vec(),
                cwd: std::env::temp_dir(),
                env: vec![],
            };
            let io = Process.launch(&launch, Arc::new(|_| {})).unwrap();
            let root_pid = io.pid.unwrap();
            let mut lines = BufReader::new(io.stdout).lines();
            let mut commands = Vec::new();
            for _ in 0..2 {
                let line = timeout(Duration::from_secs(5), lines.next_line()).await.unwrap().unwrap().unwrap();
                let pid: u32 = line.parse().unwrap();
                assert!(pid > 1 && pid != std::process::id());
                commands.push(pid);
            }
            let root_group = group(root_pid);
            let parent_group = group(commands[0]);
            let leaf_group = group(commands[1]);
            assert_ne!(root_group, parent_group);
            assert_ne!(root_group, leaf_group);
            assert_ne!(parent_group, leaf_group);

            if with_commands {
                let (done, answer) = tokio::sync::oneshot::channel();
                io.stop_with_commands.unwrap().send(done).await.unwrap();
                timeout(Duration::from_secs(10), answer).await.unwrap().unwrap();
                assert!(!process_alive(root_pid));
            } else {
                io.kill.cancel();
                timeout(Duration::from_secs(5), async {
                    while process_alive(root_pid) {
                        sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
            }
            assert!(neighbor.0.try_wait().unwrap().is_none());
            assert_eq!(commands.iter().map(|&pid| process_alive(pid)).collect::<Vec<_>>(), [!with_commands; 2]);
            drop(io.stdin);
        }

        #[tokio::test]
        async fn stopping_with_commands_reaches_other_groups() {
            check_stop(true).await;
        }

        #[tokio::test]
        async fn plain_kill_leaves_commands_in_other_groups_running() {
            check_stop(false).await;
        }
    }

    #[test]
    fn session_flags() {
        let tail = |s: Start| s.args()[BASE_ARGS.len()..].join(" ");
        assert_eq!(tail(Start::New { id: "a".into() }), "--session-id a");
        assert_eq!(tail(Start::Resume { id: "a".into(), at: Some("u".into()) }), "--resume a --resume-session-at u");
        assert_eq!(
            tail(Start::Fork { from: "a".into(), id: "b".into(), at: None }),
            "--resume a --fork-session --session-id b"
        );
    }

    #[cfg(windows)]
    const TREE_ROLE: &str = "IBL_CLAUDE_TREE_ROLE";

    #[cfg(windows)]
    // The descendant is intentionally left for the launcher's kill token.
    #[allow(clippy::zombie_processes)]
    #[test]
    fn process_tree_fixture() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};
        let Some(role) = std::env::var_os(TREE_ROLE) else { return };
        if role == "grandchild" {
            std::fs::write("grandchild.ready", b"ready").unwrap();
            std::thread::sleep(Duration::from_secs(120));
            return;
        }
        let start = |role: &str| {
            let mut command = Command::new(std::env::current_exe().unwrap());
            ide_core::process::prepare(&mut command);
            command
                .args(["--exact", "native::claude::cli::tests::process_tree_fixture", "--nocapture"])
                .env(TREE_ROLE, role)
                .stdin(Stdio::null())
                .spawn()
                .unwrap()
        };
        if role == "starter" {
            std::fs::write("grandchild.pid", start("grandchild").id().to_string()).unwrap();
            return;
        }
        std::fs::write("leader.pid", std::process::id().to_string()).unwrap();
        let grandchild = if role == "orphaning parent" {
            // The process between the two exits: nothing leads from here to the grandchild.
            assert!(start("starter").wait().unwrap().success());
            std::fs::read_to_string("grandchild.pid").unwrap()
        } else {
            assert_eq!(role, "parent");
            let grandchild = start("grandchild").id().to_string();
            std::fs::write("grandchild.pid", &grandchild).unwrap();
            grandchild
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while !std::path::Path::new("grandchild.ready").exists() {
            assert!(Instant::now() < deadline, "grandchild startup timeout");
            std::thread::sleep(Duration::from_millis(10));
        }
        println!("ready {grandchild}");
        std::io::stdout().flush().unwrap();
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn process_tree_kill_token_ends_descendants_and_releases_cwd() {
        check_tree_stop(false).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn stopping_with_commands_ends_orphans_too_and_releases_cwd() {
        check_tree_stop(true).await;
    }

    #[cfg(windows)]
    async fn check_tree_stop(with_commands: bool) {
        use ide_core::process_tree::{is_process_in_job, terminate_pid, wait_for_pid_exit};
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, AsyncReadExt};
        struct Owned(tempfile::TempDir, Vec<u32>);
        impl Drop for Owned {
            fn drop(&mut self) {
                for file in ["grandchild.pid", "leader.pid"] {
                    if let Some(pid) =
                        std::fs::read_to_string(self.0.path().join(file)).ok().and_then(|s| s.parse::<u32>().ok())
                        && !self.1.contains(&pid)
                    {
                        self.1.push(pid);
                    }
                }
                for pid in self.1.iter().rev() {
                    let _ = terminate_pid(*pid);
                    eprintln!(
                        "PROCESS_TREE_T4 teardown pid={pid} gone={:?}",
                        wait_for_pid_exit(*pid, Duration::from_secs(5))
                    );
                }
            }
        }
        let mut owned = Owned(tempfile::tempdir().unwrap(), Vec::new());
        eprintln!("PROCESS_TREE_T4 in_job={}", is_process_in_job(std::process::id()).unwrap());
        let launch = Launch {
            program: std::env::current_exe().unwrap().to_str().unwrap().into(),
            args: vec![
                "--exact".into(),
                "native::claude::cli::tests::process_tree_fixture".into(),
                "--nocapture".into(),
            ],
            cwd: owned.0.path().into(),
            env: vec![(TREE_ROLE.into(), if with_commands { "orphaning parent" } else { "parent" }.into())],
        };
        let CliIo { stdin: _stdin, stdout, kill, stop_with_commands, pid } =
            Process.launch(&launch, Arc::new(|_| {})).unwrap();
        let mut reader = tokio::io::BufReader::new(stdout);
        let grandchild = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).await.unwrap() > 0, "fixture ended before ready");
                if let Some(pid) = line.trim().strip_prefix("ready ").and_then(|v| v.parse::<u32>().ok()) {
                    break pid;
                }
            }
        })
        .await
        .expect("fixture readiness timeout");
        let leader = std::fs::read_to_string(owned.0.path().join("leader.pid")).unwrap();
        owned.1.extend([leader.parse::<u32>().unwrap(), grandchild]);
        assert_eq!(pid, Some(owned.1[0]));
        eprintln!("PROCESS_TREE_T4 leader={leader} grandchild={grandchild}");
        assert!(!wait_for_pid_exit(grandchild, Duration::from_millis(100)).unwrap(), "fixture exited before kill");
        if with_commands {
            let (done, answer) = tokio::sync::oneshot::channel();
            stop_with_commands.unwrap().send(done).await.unwrap();
            tokio::time::timeout(Duration::from_secs(10), answer).await.unwrap().unwrap();
        } else {
            kill.cancel();
        }
        let mut tail = Vec::new();
        let eof =
            matches!(tokio::time::timeout(Duration::from_secs(5), reader.read_to_end(&mut tail)).await, Ok(Ok(_)));
        let gone = wait_for_pid_exit(grandchild, Duration::from_secs(5)).unwrap();
        let removed = std::fs::remove_dir_all(owned.0.path());
        eprintln!("PROCESS_TREE_T4 eof={eof} grandchild_gone={gone} cwd_removable={removed:?}");
        assert!(eof && gone && removed.is_ok(), "native Claude left its descendant or locked cwd");
    }

    #[test]
    fn an_empty_config_dir_is_unset() {
        let dir = config_dir(&[("CLAUDE_CONFIG_DIR".into(), String::new())]);
        assert!(dir.is_some_and(|d| d.is_absolute()));
        let set = config_dir(&[("CLAUDE_CONFIG_DIR".into(), "/home/me/.claude-work".into())]);
        assert_eq!(set, Some(PathBuf::from("/home/me/.claude-work")));
    }

    #[test]
    fn a_config_dir_under_the_home_folder_can_start_with_a_tilde() {
        let home = crate::home_dir().unwrap();
        let dir = config_dir(&[("CLAUDE_CONFIG_DIR".into(), "~/.claude-work".into())]);
        assert_eq!(dir, Some(home.join(".claude-work")));
    }
}
