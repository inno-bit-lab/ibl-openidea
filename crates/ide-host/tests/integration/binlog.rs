//! Where the binary log of a .NET build goes, and which files the viewer may read.

use crate::common;

use ide_core::error::ErrorKind;
use ide_host::{Host, ops};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

struct Fixture {
    _temp: tempfile::TempDir,
    base: PathBuf,
    root: PathBuf,
    /// The folder the logs of the project go to; not created yet.
    logs: PathBuf,
    host: Host,
}

async fn fixture() -> Fixture {
    fixture_with("host").await
}

/// `data`: the name of the folder that holds the host's data, and so the logs.
async fn fixture_with(data: &str) -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("app");
    std::fs::create_dir_all(&root).unwrap();
    let host = Host::new(common::host_config(&base.join(data)));
    host.set_project_trust(&root, true, false).await.unwrap();
    host.open_project("main", &root).unwrap();
    let logs = host.project("main").unwrap().build_cache_dir().join("binlogs");
    Fixture { _temp: temp, base, root, logs, host }
}

impl Fixture {
    async fn new_log(&self, file: &str) -> ide_core::IdeResult<PathBuf> {
        let path = ops::build::build_binlog_new(&self.host, "main", self.root.join(file)).await?;
        Ok(path.into_path_buf())
    }
}

/// `old0.binlog` (the newest) to `old11.binlog` in `dir`.
fn old_logs(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    let now = SystemTime::now();
    for age in 0..12u64 {
        let log = std::fs::File::create(dir.join(format!("old{age}.binlog"))).unwrap();
        log.set_modified(now - Duration::from_secs(60 * (age + 1))).unwrap();
    }
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> =
        std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_log_path_keeps_the_nine_newest_logs() {
    let f = fixture().await;
    old_logs(&f.logs);
    // Not a log of ours: it takes none of the nine places.
    std::fs::create_dir(f.logs.join("folder.binlog")).unwrap();

    let path = f.new_log("a;{b}.sln").await.unwrap();
    assert!(!path.exists());
    assert_eq!(path.parent(), Some(f.logs.as_path()));
    let name = path.file_name().unwrap().to_str().unwrap();
    assert!(name.starts_with("a__b_-") && name.ends_with(".binlog"), "{name}");
    let mut newest: Vec<_> = (0..9).map(|age| format!("old{age}.binlog")).collect();
    newest.insert(0, "folder.binlog".into());
    assert_eq!(names(&f.logs), newest);

    let err = ops::build::build_binlog_read(&f.host, "main", "build.log".into()).await.unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    let err = ops::build::build_binlog_read(&f.host, "main", "missing.binlog".into()).await.unwrap_err();
    assert_eq!(err.kind, ErrorKind::NotFound);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_builds_never_get_the_same_log_path() {
    let f = fixture().await;
    let mut paths = HashSet::new();
    for _ in 0..100 {
        let path = f.new_log("App.sln").await.unwrap();
        assert!(paths.insert(path.clone()), "{} twice", path.display());
    }
}

/// MSBuild puts random characters in place of `{}`, so the log would be somewhere else.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_log_folder_with_empty_braces_in_its_path_is_refused() {
    let f = fixture_with("a{}b").await;
    let err = f.new_log("App.sln").await.unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains(&f.logs.display().to_string()), "{}", err.message);
    assert!(!f.logs.exists(), "refused before the folder is made");

    let f = fixture_with("{a}").await;
    assert_eq!(f.new_log("App.sln").await.unwrap().parent(), Some(f.logs.as_path()));
}

/// A log holds the command lines and environment of a build, so other accounts must not read it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_owner_can_enter_the_log_folder() {
    use std::os::unix::fs::PermissionsExt;
    let mode = |dir: &Path| std::fs::metadata(dir).unwrap().permissions().mode() & 0o777;

    let f = fixture().await;
    f.new_log("App.sln").await.unwrap();
    assert_eq!(mode(&f.logs), 0o700, "a new folder");

    // One that is there already is narrowed and keeps its logs.
    let f = fixture().await;
    old_logs(&f.logs);
    std::fs::set_permissions(&f.logs, std::fs::Permissions::from_mode(0o755)).unwrap();
    f.new_log("App.sln").await.unwrap();
    assert_eq!(mode(&f.logs), 0o700, "an existing folder");
    assert_eq!(names(&f.logs).len(), 9);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_linked_log_folder_is_refused_and_nothing_behind_it_is_deleted() {
    let f = fixture().await;
    let elsewhere = f.base.join("elsewhere");
    old_logs(&elsewhere);
    std::fs::create_dir_all(f.logs.parent().unwrap()).unwrap();
    // A junction on Windows: unlike a symbolic link it needs no privilege.
    #[cfg(windows)]
    {
        // `mklink` reads `/` as a switch.
        let win = |p: &Path| p.to_string_lossy().replace('/', "\\");
        let out = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &win(&f.logs), &win(&elsewhere)])
            .output()
            .unwrap();
        assert!(out.status.success(), "mklink /J: {}", String::from_utf8_lossy(&out.stderr));
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&elsewhere, &f.logs).unwrap();

    let err = f.new_log("App.sln").await.unwrap_err();
    assert!(err.message.contains(&f.logs.display().to_string()), "{}", err.message);
    assert_eq!(names(&elsewhere).len(), 12);
}
