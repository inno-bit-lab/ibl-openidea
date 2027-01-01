//! Fork commands under the upstream project-trust policy.
use ide_core::NullSink;
use ide_core::error::ErrorKind;
use ide_host::catalogue::TrustClass;
use ide_host::rpc::Dispatcher;
use ide_host::{Host, HostConfig, ops};
use ide_workspace::settings::SettingsScope;
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn host(base: &Path) -> Arc<Host> {
    Arc::new(Host::new(HostConfig {
        config_dir: base.join("config"),
        data_dir: base.join("data"),
        local_data_dir: base.join("data"),
        languages: Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
        syntax: Arc::default(),
        sink_for: Box::new(|_| Arc::new(NullSink)),
        owner: |w| w,
        runtime: tokio::runtime::Handle::current(),
        project_environment: false,
    }))
}

/// Programs started by the IDE, not shell commands or hooks started by Git.
fn witness(dir: &Path, name: &str, marker: &Path) -> PathBuf {
    #[cfg(windows)]
    let (path, script) =
        (dir.join(format!("{name}.cmd")), format!("@echo off\r\n>\"{}\" echo executed\r\n", marker.display()));
    #[cfg(unix)]
    let (path, script) = (dir.join(name), format!("#!/bin/sh\nprintf executed > '{}'\n", marker.display()));
    std::fs::write(&path, script).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    path
}

fn agent_profile(host: &Host, dir: &Path, marker: &Path) {
    let command = witness(dir, "agent-witness", marker);
    let agents = host.config_dir.join("agents");
    std::fs::create_dir_all(&agents).unwrap();
    std::fs::write(agents.join("witness.toml"), format!("name = 'Witness'\ncommand = {command:?}\n")).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fork_commands_are_classified() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir(&root).unwrap();
    let host = host(tmp.path());
    host.open_project("main", &root).unwrap();
    let d = Dispatcher::standard();
    // Show Ignored Files is upstream's `vcs_ignored_files` since stage 2.
    for cmd in ["agent_providers", "agent_set_args", "vcs_ignored_files"] {
        let class = d.trust(cmd);
        assert_eq!(class, Some(TrustClass::Always), "missing classification: {cmd}");
        host.authorize("main", class.unwrap()).unwrap();
        host.authorize("missing-window", class.unwrap()).unwrap();
    }
    let complete = d.trust("agent_complete").expect("agent_complete is declared");
    assert_ne!(complete, TrustClass::Always);
    let restricted = host.authorize("main", complete).unwrap_err();
    assert_eq!(restricted.kind, ErrorKind::Unavailable);
    assert!(restricted.message.contains("Restricted Mode"));
    assert_eq!(host.authorize("missing-window", complete).unwrap_err().kind, ErrorKind::NotFound);
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_catalog_lists_and_saves_without_a_project_or_trust() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let host = host(&base);
    let marker = base.join("agent.marker");
    agent_profile(&host, &base, &marker);
    host.open_project("main", &root).unwrap();
    let mut lists = Vec::new();
    for window in ["missing-window", "main"] {
        // Direct set_args is already allowed on the source baseline: a guard.
        let saved =
            ops::agent::agent_set_args(&host, window, "witness".into(), vec!["--fixture".into()]).await.unwrap();
        assert_eq!(saved.iter().find(|p| p.id == "witness").unwrap().extra_args, ["--fixture"]);
        lists.push(ops::agent::agent_providers(&host, window).await);
    }
    let catalog_spawned = marker.exists();
    host.set_project_trust(&root, true, false).await.unwrap();
    ops::agent::agent_probe(&host, "main", "witness".into(), true).await.unwrap();
    let control_spawned = marker.exists();
    host.shutdown().await;
    assert!(control_spawned, "trusted probe must execute the same witness");
    assert!(!catalog_spawned, "profile listing/argument writes must not spawn");
    for list in lists {
        assert!(list.unwrap().iter().any(|p| p.id == "witness"));
    }
}

/// Settings › Toolchains checks the toolchain it shows in Restricted Mode too, and the check runs
/// its environment file: only the user's own settings may name one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restricted_projects_toolchain_is_not_checked() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(root.join(".openidea")).unwrap();
    let (project_marker, user_marker) = (base.join("project.marker"), base.join("user.marker"));
    let script = witness(&root, "project-env", &project_marker);
    std::fs::write(
        root.join(".openidea/settings.toml"),
        format!("[[toolchains]]\nname = 'Project'\nenvironmentFile = {script:?}\n"),
    )
    .unwrap();
    let host = host(&base);
    assert!(!host.open_project("main", &root).unwrap().is_trusted());
    // The page shows the effective settings until the user's own ones are read.
    for toolchain in ops::project::settings_get(&host, "main").await.toolchains {
        ops::build::toolchain_check(&host, toolchain).await.unwrap();
    }
    let project_ran = project_marker.exists();
    let script = witness(&base, "user-env", &user_marker);
    let own = serde_json::json!([{ "name": "Cross", "environmentFile": script }]).to_string();
    ops::project::settings_set(&host, "main", SettingsScope::Global, "toolchains".into(), own).await.unwrap();
    for toolchain in ops::project::settings_get(&host, "main").await.toolchains {
        ops::build::toolchain_check(&host, toolchain).await.unwrap();
    }
    let user_ran = user_marker.exists();
    host.shutdown().await;
    assert!(!project_ran, "the restricted project's environment file ran");
    assert!(user_ran, "the user's own toolchain must still be checked");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restricted_complete_is_refused_before_spawning() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let host = host(&base);
    let marker = base.join("agent.marker");
    agent_profile(&host, &base, &marker);
    host.open_project("main", &root).unwrap();
    let restricted = ops::agent::agent_complete(&host, "main", "witness".into(), "Suggest".into(), vec![]).await;
    let restricted_spawned = marker.exists();
    if restricted_spawned {
        std::fs::remove_file(&marker).unwrap();
    }
    let missing = ops::agent::agent_complete(&host, "missing-window", "witness".into(), "Suggest".into(), vec![]).await;
    let missing_spawned = marker.exists();
    host.set_project_trust(&root, true, false).await.unwrap();
    let _ = ops::agent::agent_complete(&host, "main", "witness".into(), "Suggest".into(), vec![]).await;
    let control_spawned = marker.exists();
    host.shutdown().await;
    assert!(control_spawned, "trusted completion must execute the same witness (not an ACP acceptance test)");
    let error = restricted.unwrap_err();
    assert_eq!(error.kind, ErrorKind::Unavailable);
    assert!(error.message.contains("Restricted Mode"), "{error}");
    assert!(!restricted_spawned);
    assert_eq!(missing.unwrap_err().kind, ErrorKind::NotFound);
    assert!(!missing_spawned);
}

fn git(root: &Path, args: &[&str]) {
    let out = std::process::Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

const GIT_CHANNELS: &[&str] = &["filter", "textconv", "extdiff", "fsmonitor", "hook"];

fn malicious_repo(root: &Path, name: &str) {
    std::fs::create_dir_all(root).unwrap();
    git(root, &["init", "-q"]);
    for (key, value) in [
        ("user.name", "Trust Witness"),
        ("user.email", "trust@example.com"),
        ("commit.gpgsign", "false"),
        ("core.autocrlf", "false"),
        ("core.hooksPath", ".git/hooks"),
    ] {
        git(root, &["config", key, value]);
    }
    std::fs::write(root.join(".gitattributes"), "*.txt filter=evil diff=evil\n").unwrap();
    std::fs::write(root.join(".gitignore"), "ignored.log\n*.marker\nnested/\n").unwrap();
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-q", "-m", "initial"]);
    for (key, channel) in [
        ("filter.evil.clean", "filter"),
        ("diff.evil.textconv", "textconv"),
        ("diff.external", "extdiff"),
        ("core.fsmonitor", "fsmonitor"),
    ] {
        git(root, &["config", key, &format!("touch {channel}-{name}.marker; cat")]);
    }
    let hook = root.join(".git/hooks/pre-commit");
    // Git's shell runs configuration commands and this extensionless hook on every OS.
    std::fs::write(&hook, format!("#!/bin/sh\ntouch hook-{name}.marker\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::write(root.join("a.txt"), "restricted change\n").unwrap();
    std::fs::write(root.join("ignored.log"), "ignored\n").unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restricted_ignored_and_status_in_a_multi_repo_project() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("workspace");
    let a = root.join("a");
    let b = root.join("b");
    let c = a.join("nested");
    malicious_repo(&a, "a");
    malicious_repo(&b, "b");
    let host = host(&base);
    let project = host.open_project("main", &root).unwrap();
    malicious_repo(&c, "c");
    project.refresh_repositories();
    assert_eq!(project.repos().all().len(), 3, "the newly discovered nested repo must participate");
    let status = ops::vcs::vcs_status(&host, "main").await.unwrap();
    let ignored = ops::vcs::vcs_ignored_files(&host, "main").await.unwrap();
    for (repo, name) in [(&a, "a"), (&b, "b"), (&c, "c")] {
        assert!(status.iter().any(|f| f.path.0 == repo.join("a.txt")), "changed file in {name}");
        assert!(ignored.iter().any(|f| f.path.0 == repo.join("ignored.log")), "ignored file in {name}");
        let denied = ops::vcs::vcs_stage(&host, "main", vec![repo.join("a.txt")]).await.unwrap_err();
        assert!(denied.message.contains("Restricted Mode"));
        for channel in GIT_CHANNELS {
            assert!(!repo.join(format!("{channel}-{name}.marker")).exists(), "restricted {channel} in {name}");
        }
    }
    host.set_project_trust(&root, true, false).await.unwrap();
    for (repo, name) in [(&a, "a"), (&b, "b"), (&c, "c")] {
        for (channel, args) in [
            ("filter", vec!["-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv"]),
            ("textconv", vec!["-c", "core.fsmonitor=false", "diff", "--no-ext-diff"]),
            ("extdiff", vec!["-c", "core.fsmonitor=false", "diff"]),
            ("fsmonitor", vec!["status"]),
        ] {
            let marker = repo.join(format!("{channel}-{name}.marker"));
            if marker.exists() {
                std::fs::remove_file(&marker).unwrap();
            }
            std::fs::write(repo.join("a.txt"), format!("positive control {channel} {name}\n")).unwrap();
            let output = std::process::Command::new("git").current_dir(repo).args(&args).output().unwrap();
            // The external-diff witness receives Git's seven arguments: `cat` also
            // receives object IDs/modes and exits nonzero after writing its marker.
            assert!(output.status.success() || channel == "extdiff", "{}", String::from_utf8_lossy(&output.stderr));
            assert!(marker.exists(), "positive control {channel} in {name}");
        }
        std::fs::write(repo.join("a.txt"), format!("positive hook control {name}\n")).unwrap();
        ops::vcs::vcs_stage(&host, "main", vec![repo.join("a.txt")]).await.unwrap();
        project.with_repo_of(&repo.join("a.txt"), |r| r.commit("trusted", false, false)).unwrap();
        assert!(repo.join(format!("hook-{name}.marker")).exists(), "positive hook control in {name}");
    }
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn revoke_refuses_new_completions_in_the_agent_layer() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let host = host(&base);
    let marker = base.join("agent.marker");
    agent_profile(&host, &base, &marker);
    let project = host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let _ = project.agents.complete("witness", "control", &[], std::time::Duration::from_secs(5)).await;
    assert!(marker.exists(), "trusted control must execute this witness");
    std::fs::remove_file(&marker).unwrap();
    host.set_project_trust(&root, false, false).await.unwrap();
    let result = project.agents.complete("witness", "after revoke", &[], std::time::Duration::from_secs(5)).await;
    let spawned = marker.exists();
    host.shutdown().await;
    assert!(!spawned, "revoked manager must not reach the witness");
    assert_eq!(result.unwrap_err().message, "Project is in Restricted Mode. Trust the project to enable execution.");
}

/// A provider that answers HTTP 429 gets a direct request again, but not once the trust is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn revoke_ends_a_direct_request_to_a_providers_model() {
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    ide_ssh::secrets::testing::use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let host = host(&base);
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (received, mut requests) = tokio::sync::mpsc::unbounded_channel();
    // Opened by the revocation: no answer before it.
    let revoked = Arc::new(tokio::sync::Semaphore::new(0));
    let server = tokio::spawn({
        let revoked = revoked.clone();
        async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                // The JSON body comes last.
                while !request.ends_with(b"}") && socket.read_buf(&mut request).await.is_ok_and(|n| n > 0) {}
                let _ = received.send(String::from_utf8_lossy(&request).into_owned());
                drop(revoked.acquire().await);
                let answer = b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = socket.write_all(answer).await;
            }
        }
    });
    let mut services = ops::agent::agent_model_services(&host, "main").await.unwrap();
    let service = serde_json::json!({
        "id": "local", "name": "Local", "preset": "", "baseUrl": url, "protocol": "chatCompletions",
        "models": [{ "id": "m1", "protocol": "chatCompletions", "enabled": true }],
        "openaiPath": "", "anthropicPath": "", "geminiPath": "",
        "timeoutSeconds": 30, "apiKey": null, "hasKey": false,
    });
    services.services.push(serde_json::from_value(service).unwrap());
    ops::agent::agent_set_model_services(&host, "main", services).await.unwrap();

    let asking = tokio::spawn({
        let host = host.clone();
        async move {
            let (service, model, protocol) = ("local".into(), "m1".into(), ide_ai::AiProtocol::ChatCompletions);
            ops::agent::agent_complete_prompt(&host, "main", service, model, protocol, "the project's diff".into())
                .await
        }
    });
    let first = tokio::time::timeout(Duration::from_secs(10), requests.recv()).await.unwrap().unwrap();
    host.set_project_trust(&root, false, false).await.unwrap();
    revoked.add_permits(1);
    let answer = tokio::time::timeout(Duration::from_secs(10), asking).await.expect("the request goes on").unwrap();
    // The next attempt would come a second after the 429.
    let second = tokio::time::timeout(Duration::from_millis(1500), requests.recv()).await;
    host.shutdown().await;
    server.abort();
    assert!(first.contains("the project's diff"), "{first}");
    assert!(second.is_err(), "the prompt went out again after the revocation");
    assert_eq!(answer.unwrap_err().message, "Project is in Restricted Mode. Trust the project to enable execution.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closed_project_refuses_completions_through_a_retained_arc() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let host = host(&base);
    let marker = base.join("agent.marker");
    agent_profile(&host, &base, &marker);
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let project = host.project("main").unwrap();
    let _ = project.agents.complete("witness", "control", &[], std::time::Duration::from_secs(5)).await;
    assert!(marker.exists(), "trusted control must execute this witness");
    std::fs::remove_file(&marker).unwrap();
    host.close_project("main");
    let result = project.agents.complete("witness", "after close", &[], std::time::Duration::from_secs(5)).await;
    let spawned = marker.exists();
    host.shutdown().await;
    assert!(!spawned, "a retained project must not spawn after close");
    assert_eq!(result.unwrap_err().message, "Project is in Restricted Mode. Trust the project to enable execution.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closed_project_stays_closed_after_a_late_grant() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let host = host(&base);
    let marker = base.join("agent.marker");
    agent_profile(&host, &base, &marker);

    let project = host.open_project("main", &root).unwrap();
    let hold = ide_host::pause::arm(&root, "refresh:apply");

    let h = host.clone();
    let r = root.clone();
    let grant = tokio::spawn(async move { h.set_project_trust(&r, true, false).await });

    hold.wait_reached().await;
    host.close_project("main");
    hold.release();
    grant.await.unwrap().unwrap();

    let result = project.agents.complete("witness", "after late grant", &[], std::time::Duration::from_secs(5)).await;
    let spawned = marker.exists();
    host.shutdown().await;
    assert!(!spawned, "late grant must not reopen admission after close");
    assert_eq!(result.unwrap_err().message, "Project is in Restricted Mode. Trust the project to enable execution.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_shutdown_is_terminal_for_retained_projects() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let host = host(&base);
    let marker = base.join("agent.marker");
    agent_profile(&host, &base, &marker);

    let project = host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    host.shutdown().await;

    assert!(project.trust_gate.lock().closed);
    assert_eq!(
        project.agents.admit().unwrap_err().message,
        "Project is in Restricted Mode. Trust the project to enable execution."
    );
    let result = host.set_project_trust(&root, true, false).await;
    assert!(result.is_ok());
    assert!(project.trust_gate.lock().closed);
    assert_eq!(
        project.agents.admit().unwrap_err().message,
        "Project is in Restricted Mode. Trust the project to enable execution."
    );
}

/// `agent_commands` is allowed in Restricted Mode, and without a task it looks up the agent's
/// models: that lookup starts the agent in the project, so it waits for trust (and never runs
/// in LightEdit, in the loose file's folder).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restricted_and_light_edit_commands_start_no_model_discovery() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("project");
    let loose = base.join("downloads");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&loose).unwrap();
    std::fs::write(loose.join("notes.txt"), "loose file\n").unwrap();
    let host = host(&base);
    let marker = base.join("agent.marker");
    agent_profile(&host, &base, &marker);
    host.open_project("main", &root).unwrap();
    host.open_light("light", &loose.join("notes.txt")).unwrap();
    ops::agent::agent_commands(&host, "main", "witness".into(), None).await.unwrap();
    ops::agent::agent_commands(&host, "light", "witness".into(), None).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let restricted_spawned = marker.exists();
    host.set_project_trust(&root, true, false).await.unwrap();
    ops::agent::agent_commands(&host, "main", "witness".into(), None).await.unwrap();
    let control_spawned = marker.exists();
    host.shutdown().await;
    assert!(control_spawned, "the trusted lookup must execute the same witness");
    assert!(!restricted_spawned, "Restricted Mode or LightEdit started the agent for model discovery");
}
