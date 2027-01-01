#![cfg(windows)]

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;
use std::process::Output;

const CMD_PATH_LIMIT: usize = 8191;

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    outer: PathBuf,
    helper_dir: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app-data");
        let helper_dir = tmp.path().join("last-helper-dir");
        std::fs::create_dir(&helper_dir).unwrap();
        let outer = tmp.path().join("outer.cmd");
        std::fs::write(&outer, "@echo off\r\ncall path_budget_helper.cmd\r\nexit /b %errorlevel%\r\n").unwrap();
        std::fs::write(helper_dir.join("path_budget_helper.cmd"), "@echo PATH_BUDGET_OK\r\n").unwrap();
        Self { _tmp: tmp, root, outer, helper_dir }
    }

    fn path_at_least(&self, chars: usize) -> OsString {
        let mut padding = Vec::new();
        loop {
            let path = std::env::join_paths(padding.iter().chain(std::iter::once(&self.helper_dir))).unwrap();
            if path_chars(&path) >= chars {
                assert_eq!(std::env::split_paths(&path).last().as_deref(), Some(self.helper_dir.as_path()));
                return path;
            }
            // Nonexistent absolute entries under the fixture, each well below MAX_PATH.
            padding.push(self._tmp.path().join(format!("padding-{:04}-{}", padding.len(), "x".repeat(70))));
        }
    }

    /// Folders with long names that exist, so that Windows has a short name for each.
    fn long_folders(&self, chars: usize) -> OsString {
        let mut dirs = Vec::new();
        loop {
            let path = std::env::join_paths(&dirs).unwrap();
            if path_chars(&path) >= chars {
                return path;
            }
            let dir = self._tmp.path().join(format!("{:04}-{}", dirs.len(), "x".repeat(120)));
            std::fs::create_dir(&dir).unwrap();
            dirs.push(dir);
        }
    }

    /// Composes a PATH from `path` in the two ways that take one.
    fn compose(&self, path: &OsStr) -> OsString {
        let platform = ide_tools::platform::Platform::current();
        let _ = ide_tools::Tools::with_paths(self.root.join("tools"), path.to_owned(), platform);
        ide_tools::path_with_tools(&self.root, path)
    }

    fn run(&self, name: &str, path: &OsStr) -> Output {
        let mut command = std::process::Command::new(&self.outer);
        ide_core::process::prepare(&mut command);
        let output = command
            .current_dir(self.outer.parent().unwrap())
            .env("PATH", path)
            .env("PATHEXT", ".COM;.EXE;.BAT;.CMD")
            .output()
            .unwrap();
        eprintln!(
            "CMD_FIXTURE {name} chars={} entries={} status={} stdout={:?} stderr={:?}",
            path_chars(path),
            std::env::split_paths(path).count(),
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }
}

fn path_chars(path: &OsStr) -> usize {
    use std::os::windows::ffi::OsStrExt;
    path.encode_wide().count()
}

fn helper_ran(output: &Output) -> bool {
    output.status.success() && String::from_utf8_lossy(&output.stdout).contains("PATH_BUDGET_OK")
}

#[test]
fn cmd_shim_finds_the_last_path_entry_below_the_limit() {
    let fixture = Fixture::new();
    let path = fixture.path_at_least(7000);
    assert!(path_chars(&path) < CMD_PATH_LIMIT);
    assert!(helper_ran(&fixture.run("positive-control", &path)));
}

#[test]
fn cmd_shim_loses_the_helper_above_the_inherited_path_limit() {
    let fixture = Fixture::new();
    let path = fixture.path_at_least(9000);
    assert!(path_chars(&path) > CMD_PATH_LIMIT);
    assert!(!helper_ran(&fixture.run("negative-control", &path)));
}

#[test]
fn managed_composition_keeps_cmd_shims_within_the_path_budget() {
    let fixture = Fixture::new();
    let candidates = ide_tools::tools_bin_dirs(&fixture.root);
    assert!(candidates.len() > 1);
    std::fs::create_dir_all(&candidates[0]).unwrap();
    let base = fixture.path_at_least(7000);
    let composed = ide_tools::path_with_tools(&fixture.root, &base);
    let output = fixture.run("production-composition", &composed);
    eprintln!("MANAGED_CANDIDATES total={} existing=1", candidates.len());
    assert!(path_chars(&composed) < CMD_PATH_LIMIT, "managed contribution exceeded the cmd budget");
    assert!(helper_ran(&output));
}

#[derive(Clone)]
struct WarningCapture(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for WarningCapture {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The warnings logged by `run`.
fn warnings(run: impl FnOnce()) -> String {
    let bytes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let capture = WarningCapture(bytes.clone());
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::WARN)
        .with_ansi(false)
        .without_time()
        .with_target(false)
        .with_writer(move || capture.clone())
        .finish();
    tracing::subscriber::with_default(subscriber, run);
    let log = String::from_utf8(bytes.lock().unwrap().clone()).unwrap();
    eprintln!("COMPOSER_WARNINGS\n{log}");
    log
}

/// What a program other than cmd.exe gets of `path` at launch.
fn trimmed(path: &OsStr) -> OsString {
    ide_core::process::windows_child_path(OsStr::new("node.exe"), path).unwrap_or_else(|| path.to_owned())
}

/// `path` with every folder listed twice.
fn doubled(path: &OsStr) -> OsString {
    std::env::join_paths(std::env::split_paths(path).chain(std::env::split_paths(path))).unwrap()
}

#[test]
fn folders_listed_twice_do_not_warn() {
    let fixture = Fixture::new();
    let twice = doubled(&fixture.path_at_least(5000));
    assert!(path_chars(&twice) > CMD_PATH_LIMIT && path_chars(&trimmed(&twice)) < CMD_PATH_LIMIT);
    let log = warnings(|| drop(fixture.compose(&twice)));
    assert!(log.is_empty(), "{log}");
}

/// The long one has short folder names, which most programs don't get.
#[test]
fn a_path_that_fits_does_not_silence_a_later_long_one() {
    let fixture = Fixture::new();
    let (fits, long) = (doubled(&fixture.path_at_least(5000)), fixture.long_folders(9000));
    assert!(path_chars(&fits) > CMD_PATH_LIMIT);
    let log = warnings(|| {
        fixture.compose(&fits);
        fixture.compose(&long);
    });
    assert_eq!(log.lines().count(), 2, "{log}");
    for composer in ["ide_tools::extend_process_path", "ide_tools::Tools::with_paths"] {
        assert!(log.contains(composer), "{composer}: {log}");
    }
}

#[test]
fn overlong_paths_warn_once_per_composer() {
    const CHILD: &str = "IBL_PATH_BUDGET_WARN_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let fixture = Fixture::new();
        let path = fixture.path_at_least(9000);
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "overlong_paths_warn_once_per_composer", "--nocapture"])
            .env(CHILD, "1")
            .env("PATH", path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "warning child failed: {}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        eprintln!("{}", String::from_utf8_lossy(&output.stderr));
        return;
    }

    // Each composer has fresh process-global state; no environment mutation in test threads.
    let fixture = Fixture::new();
    let base = std::env::var_os("PATH").unwrap();
    assert!(path_chars(&base) > CMD_PATH_LIMIT);
    let short = warnings(|| assert!(path_chars(&fixture.compose(OsStr::new(""))) < CMD_PATH_LIMIT));
    assert!(short.is_empty(), "short PATH must not warn");
    let mut lengths = [0; 3];
    let log = warnings(|| {
        for _ in 0..2 {
            let startup = fixture.compose(&base);
            let lookup = ide_core::tool_path::search_path();
            lengths = [&startup, &base, &lookup].map(|path| path_chars(&trimmed(path)));
        }
    });
    let events: Vec<_> = log.lines().collect();
    assert_eq!(events.len(), 3, "expected exactly one warning per composer: {log}");
    for (composer, length) in
        ["ide_tools::extend_process_path", "ide_tools::Tools::with_paths", "ide_core::tool_path::search_path"]
            .into_iter()
            .zip(lengths)
    {
        let matching: Vec<_> = events.iter().filter(|line| line.contains(composer)).collect();
        assert_eq!(matching.len(), 1, "wrong warning count for {composer}: {log}");
        let event = matching[0];
        assert!(
            event.contains("WARN") && event.contains(&format!("length={length}")) && event.contains("limit=8191"),
            "wrong warning level or fields: {event}"
        );
    }
}
