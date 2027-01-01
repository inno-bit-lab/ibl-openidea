//! User-owned project execution decisions. Project settings never grant trust.
use crate::catalogue::TrustClass;
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};

#[derive(Clone, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TrustDecisions {
    pub projects: Vec<PathBuf>,
    pub locations: Vec<PathBuf>,
    pub restricted: Vec<PathBuf>,
    /// Files trusted on their own, for editing them without a project. They grant nothing to their folder.
    /// Optional for the UI: an older server of a remote window doesn't send it.
    #[serde(default)]
    #[specta(optional)]
    pub files: Vec<PathBuf>,
}

impl TrustDecisions {
    /// Fork: the decisions for looking up `path`, where a restriction saved under the name of the network
    /// share behind its drive counts under the drive's letter too. v0.5.0 saved every decision on a mapped
    /// drive that way: a restriction from then has to hold, a grant is asked about again. For lookups only,
    /// not to be saved or listed.
    pub(crate) fn on_drive_of(mut self, path: &Path) -> Self {
        if let Some(drive) = path.ancestors().last()
            && let Ok(share) = dunce::canonicalize(drive)
            && share != drive
        {
            let on_drive = |p: &PathBuf| p.strip_prefix(&share).ok().map(|rest| drive.join(rest));
            let lettered: Vec<PathBuf> = self.restricted.iter().filter_map(on_drive).collect();
            self.restricted.extend(lettered);
        }
        self
    }
}

pub struct TrustStore {
    file: PathBuf,
    state: Mutex<IdeResult<TrustDecisions>>,
    /// Folders trusted for this process only, by the client that started it ([`TRUSTED_ROOT_ENV`]).
    inherited: Mutex<Vec<PathBuf>>,
    remote_file: PathBuf,
    remote: Mutex<IdeResult<RemoteDecisions>>,
}

/// This machine's decisions about remote projects, by location (see [`TrustStore::remote_decision`]).
#[derive(Clone, Default, Serialize, Deserialize)]
struct RemoteDecisions {
    trusted: Vec<String>,
    restricted: Vec<String>,
    /// Folders trusted with everything under them (Trust Folder), per target.
    #[serde(default)]
    locations: Vec<RemoteLocation>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct RemoteLocation {
    target: String,
    folder: String,
}

/// The key of a remote project's decisions: `[<target>,"<root>"]`, as `serde_json` writes the
/// `(target, root)` tuple (the format of earlier versions). `target` is the target's JSON.
pub fn remote_key(target: &str, root: &str) -> String {
    format!("[{target},{}]", serde_json::to_string(root).unwrap_or_default())
}

/// The folder Trust Folder trusts for remote project `root`: its parent (`/`-separated).
fn remote_parent(root: &str) -> Option<&str> {
    let root = root.trim_end_matches('/');
    let (parent, _) = root.rsplit_once('/')?;
    Some(if parent.is_empty() { "/" } else { parent })
}

/// Set by the desktop when it starts the server in a dev container of a folder the user trusts
/// there: the project folder in the container, trusted without asking again. Never persisted.
pub const TRUSTED_ROOT_ENV: &str = "OPENIDEA_TRUSTED_ROOT";

impl TrustStore {
    pub fn load(config: &Path, data: &Path) -> Self {
        let file = data.join("project-trust.json");
        let state = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| IdeError::invalid(e.to_string())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let projects = ide_workspace::RecentProjects::load(config)
                    .paths()
                    .into_iter()
                    .filter_map(|p| ide_core::canonicalize(p).ok())
                    .collect();
                let migrated = TrustDecisions { projects, ..Default::default() };
                persist(&file, &migrated).map(|()| migrated)
            }
            Err(e) => Err(e.into()),
        };
        let remote_file = data.join("remote-project-trust.json");
        let remote = match std::fs::read(&remote_file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| IdeError::invalid(e.to_string())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RemoteDecisions::default()),
            Err(e) => Err(e.into()),
        };
        Self { file, state: Mutex::new(state), inherited: Mutex::default(), remote_file, remote: Mutex::new(remote) }
    }

    /// The decision made on this machine for the remote project `root` of `target` (the
    /// target's JSON; `None`: none yet). Commands a remote window runs here follow it, not the
    /// server's own trust. A project under a trusted folder of the same target is trusted, unless a
    /// restricted project is nearer to it.
    pub fn remote_decision(&self, target: &str, root: &str) -> IdeResult<Option<bool>> {
        let remote = self.remote.lock().clone()?;
        let location = remote_key(target, root);
        Ok(if remote.restricted.contains(&location) {
            Some(false)
        } else if remote.trusted.contains(&location) {
            Some(true)
        } else {
            let location = |folder: &str| {
                let folder = folder.trim_end_matches('/');
                remote.locations.iter().any(|l| l.target == target && l.folder.trim_end_matches('/') == folder)
            };
            let mut folder = Some(root);
            loop {
                match folder {
                    Some(at) if remote.restricted.contains(&remote_key(target, at)) => break None,
                    Some(at) if location(at) => break Some(true),
                    Some("/") | None => break None,
                    Some(at) => folder = remote_parent(at),
                }
            }
        })
    }

    /// Records the decision for remote project `root` of `target`; `folder` also trusts its
    /// parent folder (Trust Folder).
    pub fn decide_remote(&self, target: &str, root: &str, trusted: bool, folder: bool) -> IdeResult<()> {
        let location = remote_key(target, root);
        let mut state = self.remote.lock();
        let mut next = state.clone()?;
        next.trusted.retain(|l| *l != location);
        next.restricted.retain(|l| *l != location);
        if trusted { &mut next.trusted } else { &mut next.restricted }.push(location);
        if trusted
            && folder
            && let Some(parent) = remote_parent(root)
        {
            let parent = RemoteLocation { target: target.to_owned(), folder: parent.to_owned() };
            if !next.locations.contains(&parent) {
                next.locations.push(parent);
            }
        }
        persist(&self.remote_file, &next)?;
        *state = Ok(next);
        Ok(())
    }

    /// Forgets trusted folder `folder` of `target` (Remove Trusted Location in a remote window).
    pub fn remove_remote_location(&self, target: &str, folder: &str) -> IdeResult<()> {
        let mut state = self.remote.lock();
        let mut next = state.clone()?;
        let folder = folder.trim_end_matches('/');
        next.locations.retain(|l| l.target != target || l.folder.trim_end_matches('/') != folder);
        persist(&self.remote_file, &next)?;
        *state = Ok(next);
        Ok(())
    }

    pub fn decisions(&self) -> IdeResult<TrustDecisions> {
        self.state.lock().clone()
    }

    /// Re-reads persisted `project-trust.json` from disk so trust revocations made by another
    /// OpenIDEA process (e.g. desktop revoking trust while `--scheduler` or `--daemon` runs)
    /// take effect immediately before scheduled execution.
    pub fn reload(&self) -> IdeResult<()> {
        // Held over the read: a decision made meanwhile must not be replaced by the file
        // as it was before it.
        let mut state = self.state.lock();
        let loaded = match std::fs::read(&self.file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| IdeError::invalid(e.to_string())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(TrustDecisions::default()),
            Err(e) => Err(e.into()),
        };
        let res = loaded.as_ref().map(|_| ()).map_err(Clone::clone);
        *state = loaded;
        res
    }

    /// Whether the project at `path` is trusted: by its own decision, else by the nearest folder
    /// around it that is a trusted location or a restricted project.
    pub fn trusted(&self, path: &Path) -> IdeResult<bool> {
        let root = project_folder(path)?;
        let decisions = self.decisions()?.on_drive_of(&root);
        if decisions.restricted.contains(&root) {
            return Ok(false);
        }
        if decisions.projects.contains(&root) || self.inherited.lock().contains(&root) {
            return Ok(true);
        }
        for folder in root.ancestors() {
            if decisions.restricted.iter().any(|p| p == folder) {
                return Ok(false);
            }
            if decisions.locations.iter().any(|p| p == folder) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Nearest trusted root enclosing `path` (`projects`, `inherited`, then `locations`),
    /// returning `None` if `path` or any intermediate ancestor is explicitly restricted.
    /// For a `locations` match, returns `canon` itself so workspace tool lookups stay inside
    /// `path` instead of walking into a broad trusted folder like `~/`.
    pub(crate) fn trusted_enclosing_root(&self, path: &Path) -> IdeResult<Option<PathBuf>> {
        let canon = project_folder(path)?;
        let decisions = self.decisions()?.on_drive_of(&canon);
        let inherited = self.inherited.lock();
        for ancestor in canon.ancestors() {
            if decisions.restricted.iter().any(|r| r == ancestor) {
                return Ok(None);
            }
            if decisions.projects.iter().any(|p| p == ancestor) || inherited.iter().any(|p| p == ancestor) {
                return Ok(Some(ancestor.to_path_buf()));
            }
            if decisions.locations.iter().any(|p| p == ancestor) {
                return Ok(Some(canon));
            }
        }
        Ok(None)
    }

    /// Whether the window of `root` may run things, which decides for all of its projects. Trusting
    /// `root` covers the projects inside its folder, attached ones too, except one the user put in
    /// Restricted Mode. A project elsewhere has to be trusted itself.
    pub fn window_trusted(&self, root: &Path) -> IdeResult<bool> {
        if !self.trusted(root)? {
            return Ok(false);
        }
        // Fork (trust): a container workspace is trusted only with all its existing members, as
        // `member_trusted` decides on them: one elsewhere needs its own trust (upstream covers it
        // until the user restricts it), so revoking a member restricts the container's window.
        if let Some(workspace) = ide_workspace::workspace::Workspace::load(root)? {
            for member in workspace.projects.iter().filter(|p| *p != root && p.exists()) {
                if !self.member_trusted(root, member)? {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    /// Fork (trust): whether `member` is trusted in the window of the trusted workspace `root`:
    /// the rule of [`Self::window_trusted`], for the code that decides on one member. A member inside
    /// the workspace's folder is part of the tree the user trusted, unless it or a folder between the
    /// two was restricted: the nearest decision applies, as in [`Self::trusted`].
    pub(crate) fn member_trusted(&self, root: &Path, member: &Path) -> IdeResult<bool> {
        let container = ide_core::canonicalize(root)?;
        let restricted = self.decisions()?.on_drive_of(&container).restricted;
        let inside = ide_core::canonicalize(member).is_ok_and(|m| {
            m.starts_with(&container)
                && !m.ancestors().take_while(|p| *p != container).any(|p| restricted.iter().any(|r| r == p))
        });
        Ok(inside || self.trusted(member)?)
    }

    /// Trusts `path` for this process without recording a decision (see [`TRUSTED_ROOT_ENV`]).
    pub fn inherit(&self, path: &Path) -> IdeResult<()> {
        let root = ide_core::canonicalize(path)?;
        let mut inherited = self.inherited.lock();
        if !inherited.contains(&root) {
            inherited.push(root);
        }
        Ok(())
    }

    pub fn decide(&self, path: &Path, trusted: bool, folder: bool) -> IdeResult<()> {
        let root = match ide_core::canonicalize(path) {
            Ok(root) => root,
            Err(_) if !trusted && path.is_absolute() => path.to_path_buf(),
            Err(error) => return Err(error.into()),
        };
        // Fork: the folder's name on the network share, where a drive maps one (see `on_drive_of`). A grant
        // lifts the restriction under that name too. A restriction is saved under both: an old entry in
        // Recent Projects still opens the project under the share's name.
        let share = dunce::canonicalize(&root).unwrap_or_else(|_| root.clone());
        let mut state = self.state.lock();
        let mut next = state.clone()?;
        next.projects.retain(|p| p != &root && p != &share);
        next.restricted.retain(|p| p != &root && p != &share);
        if trusted {
            next.projects.push(root.clone());
            if folder && let Some(parent) = root.parent() {
                let parent = parent.to_path_buf();
                if !next.locations.contains(&parent) {
                    next.locations.push(parent);
                }
            }
        } else {
            next.restricted.push(root.clone());
            if share != root {
                next.restricted.push(share);
            }
        }
        persist(&self.file, &next)?;
        *state = Ok(next);
        Ok(())
    }

    /// Whether loose file `path` may use language servers and external formatters: trusted itself, or
    /// in a trusted project or location. The folder nearest to the file decides, so a restricted
    /// project inside a trusted location isn't covered.
    pub fn file_trusted(&self, path: &Path) -> bool {
        let (Ok(files), Ok(decisions)) = (trust_identity(path), self.decisions()) else { return false };
        files.iter().all(|file| covers_file(&decisions, file))
    }

    /// Records or removes the trust in loose file `path`; `folder` trusts its folder instead, as a
    /// trusted location.
    pub fn decide_file(&self, path: &Path, trusted: bool, folder: bool) -> IdeResult<()> {
        let files = match trust_identity(path) {
            Ok(files) => files,
            // A file that is gone is still listed, and can be taken off the list.
            Err(_) if !trusted => vec![path.to_path_buf()],
            Err(error) => return Err(error),
        };
        let mut state = self.state.lock();
        let mut next = state.clone()?;
        if !trusted {
            next.files.retain(|f| f != path && !files.contains(f));
        } else {
            if !files[0].is_file() {
                return Err(IdeError::invalid(format!("{} is not a file", path.display())));
            }
            if folder && let Some(parent) = path.parent() {
                let folders = trust_identity(parent)?;
                // Fork: under the share's name too, as in `decide`.
                let share = dunce::canonicalize(parent)?;
                next.restricted.retain(|p| !folders.contains(p) && p != &share);
                for folder in folders {
                    if !next.locations.contains(&folder) {
                        next.locations.push(folder);
                    }
                }
            }
            for file in files {
                if !covers_file(&next, &file) {
                    next.files.push(file);
                }
            }
        }
        persist(&self.file, &next)?;
        *state = Ok(next);
        Ok(())
    }

    pub fn add_location(&self, path: &Path) -> IdeResult<()> {
        let root = ide_core::canonicalize(path)?;
        if !root.is_dir() {
            return Err(IdeError::invalid("trusted location must be an existing directory"));
        }
        let mut state = self.state.lock();
        let mut next = state.clone()?;
        if !next.locations.contains(&root) {
            next.locations.push(root);
            persist(&self.file, &next)?;
            *state = Ok(next);
        }
        Ok(())
    }

    pub fn remove_location(&self, path: &Path) -> IdeResult<()> {
        let mut state = self.state.lock();
        let mut next = state.clone()?;
        next.locations.retain(|p| p != path);
        persist(&self.file, &next)?;
        *state = Ok(next);
        Ok(())
    }
}

/// What has to be trusted to trust `path`: where it really is and, when a symlink leads there, the
/// path as it is open too, because tools look for their configuration in the folders of that path.
/// Links in the root folder (macOS's `/tmp`, `/var`) are the system's and don't count.
fn trust_identity(path: &Path) -> IdeResult<Vec<PathBuf>> {
    use std::path::Component;
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return Err(IdeError::invalid("not a full path"));
    }
    // Fork: spelled as the decisions on projects are, or a restriction on a mapped network drive is missed.
    let real = ide_core::canonicalize(path)?;
    let mut opened = PathBuf::new();
    let mut linked = false;
    for part in path.components() {
        opened.push(part);
        if !std::fs::symlink_metadata(&opened)?.is_symlink() {
            continue;
        }
        // On Windows any user may add to the root folder.
        if cfg!(unix) && opened.parent().is_some_and(|dir| dir.parent().is_none()) {
            opened = ide_core::canonicalize(&opened)?;
        } else {
            linked = true;
        }
    }
    Ok(if linked { vec![opened, real] } else { vec![real] })
}

fn covers_file(decisions: &TrustDecisions, file: &Path) -> bool {
    if decisions.files.iter().any(|f| f == file) {
        return true;
    }
    let decisions = decisions.clone().on_drive_of(file);
    for folder in file.ancestors().skip(1) {
        let decided = |folders: &[PathBuf]| folders.iter().any(|p| p == folder);
        if decided(&decisions.restricted) {
            return false;
        }
        if decided(&decisions.projects) || decided(&decisions.locations) {
            return true;
        }
    }
    false
}

/// `path` without symlinks. The error for a missing folder names it.
fn project_folder(path: &Path) -> IdeResult<PathBuf> {
    ide_core::canonicalize(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            IdeError::not_found(format!("Project folder does not exist: {}", path.display()))
        }
        _ => e.into(),
    })
}

fn persist<T: Serialize>(file: &Path, state: &T) -> IdeResult<()> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| IdeError::internal(e.to_string()))?;
    ide_vfs::write_atomic(file, &bytes)?;
    Ok(())
}

type McpServers = std::collections::BTreeMap<String, ide_core::settings::AgentMcpServer>;

/// Workspace MCP servers (a project's `agents.mcpServers`) the user turned on in Settings, by a
/// fingerprint of the project and the server's definition. Agents start a workspace server only
/// while its definition is one the user turned on, so a server added or changed in the project's
/// file stays off until then.
pub struct McpServerApprovals {
    file: PathBuf,
    approved: Mutex<std::collections::BTreeSet<String>>,
}

impl McpServerApprovals {
    pub fn load(data: &Path) -> Self {
        let file = data.join("mcp-server-approvals.json");
        let approved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { file, approved: Mutex::new(approved) }
    }

    fn fingerprint(root: &Path, name: &str, server: &ide_core::settings::AgentMcpServer) -> String {
        // Turning a server off and on again doesn't change what it runs.
        let server = ide_core::settings::AgentMcpServer { enabled: true, ..server.clone() };
        let bytes = serde_json::to_vec(&(root, name, server)).expect("MCP server serializes");
        blake3::hash(&bytes).to_hex().to_string()
    }

    pub fn approved(&self, root: &Path, name: &str, server: &ide_core::settings::AgentMcpServer) -> bool {
        self.approved.lock().contains(&Self::fingerprint(root, name, server))
    }

    pub fn approve(&self, root: &Path, name: &str, server: &ide_core::settings::AgentMcpServer) -> IdeResult<()> {
        let fingerprint = Self::fingerprint(root, name, server);
        let mut approved = self.approved.lock();
        if approved.contains(&fingerprint) {
            return Ok(());
        }
        let mut next = approved.clone();
        next.insert(fingerprint);
        if let Some(parent) = self.file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec_pretty(&next).map_err(|e| IdeError::internal(e.to_string()))?;
        ide_vfs::write_atomic(&self.file, &bytes)?;
        *approved = next;
        Ok(())
    }

    /// `workspace` with the servers the user hasn't turned on switched off.
    pub fn apply(&self, root: &Path, mut workspace: McpServers) -> McpServers {
        for (name, server) in &mut workspace {
            server.enabled &= self.approved(root, name, server);
        }
        workspace
    }
}

/// Agent plugin capability approvals ([`ide_agent::plugins::capability_approval_key`]) the user
/// granted on this machine. Kept out of settings: enablement lives in each harness's own
/// configuration, and approving what a plugin runs is a per-machine decision.
pub struct PluginCapabilityApprovals {
    file: PathBuf,
    approved: Mutex<std::collections::BTreeSet<String>>,
}

impl PluginCapabilityApprovals {
    pub fn load(data: &Path) -> Self {
        let file = data.join("agent-plugin-approvals.json");
        let approved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { file, approved: Mutex::new(approved) }
    }

    pub fn snapshot(&self) -> std::collections::BTreeSet<String> {
        self.approved.lock().clone()
    }

    pub fn approve(&self, key: String) -> IdeResult<()> {
        let mut approved = self.approved.lock();
        if approved.contains(&key) {
            return Ok(());
        }
        let mut next = approved.clone();
        next.insert(key);
        persist(&self.file, &next)?;
        *approved = next;
        Ok(())
    }
}

impl crate::Host {
    pub async fn set_project_trust(&self, path: &Path, trusted: bool, folder: bool) -> IdeResult<()> {
        self.trust.decide(path, trusted, folder)?;
        self.refresh_project_trust().await
    }

    /// Trusts loose file `path` (with `folder`, its whole folder) or takes the trust back. Its open
    /// editors follow at once.
    pub async fn set_file_trust(&self, path: &Path, trusted: bool, folder: bool) -> IdeResult<()> {
        self.trust.decide_file(path, trusted, folder)?;
        self.refresh_project_trust().await
    }

    /// Applies the trust decisions to the open projects, and to the files of LightEdit windows.
    pub async fn refresh_project_trust(&self) -> IdeResult<()> {
        // A background project that is being opened read the trust before this decision and
        // is not among the projects yet: once its open is over, the loop below corrects it.
        Self::in_place(|| self.mcp_background.wait_for_open());
        // Fork (trust): agent managers kept for automations are in no window (see
        // `AutomationService::apply_trust_to_headless_agents`).
        self.automations.apply_trust_to_headless_agents(self);
        // Fork (trust): a revocation waits for debug sessions to stop, and a loose file's language server
        // must not run on in the revoked folder meanwhile, so the servers of files no longer trusted
        // leave alongside. The others start at the end, when the project's environment is loading.
        tokio::join!(self.refresh_projects(), self.refresh_loose_files(false));
        self.refresh_loose_files(true).await;
        // Trust decides which projects are served without a window. The step waits for a
        // background open under way and reads files: not on an async worker.
        Self::in_place(|| self.apply_background_policy());
        Ok(())
    }

    /// Without `start`, only takes away the servers of files that are no longer trusted.
    async fn refresh_loose_files(&self, start: bool) {
        for light in self.projects().into_iter().filter(|p| p.light) {
            if start {
                light.lsp.reconfigure().await;
            } else {
                light.lsp.detach_shadowed_fallbacks().await;
            }
            light.sink.emit(ide_core::IdeEvent::FileTrustChanged);
        }
    }

    async fn refresh_projects(&self) {
        for project in self.projects().into_iter().filter(|p| !p.light) {
            crate::pause::point(&project.root, "refresh:apply").await;
            // Fork (trust races): the decision is applied under the project's trust gate, so a
            // close or a later decision cannot interleave with it; the slow tail runs after.
            let (mut changed, revocation, trusted, roots, grant) = {
                let mut gate = project.trust_gate.lock();
                if gate.closed {
                    continue;
                }
                let trusted = self.trust.window_trusted(&project.root).unwrap_or(false);
                let roots = project.content_roots();
                let previous = project.trusted.swap(trusted, std::sync::atomic::Ordering::SeqCst);
                if previous == trusted {
                    (false, None, trusted, roots, None)
                } else if trusted {
                    // The grant finishes below: execution opens after the project environment.
                    gate.changes += 1;
                    (true, None, trusted, roots, Some(gate.changes))
                } else {
                    gate.changes += 1;
                    // Fork: `DEVELOPER_DIR` (the repository can name it, and `/usr/bin/git`
                    // follows it) is cleared before the gate opens, not at the end of the tail
                    // (a settings read). The Android SDK is cleared in the tail, as upstream.
                    crate::xcode_env::apply(&project);
                    if let Some(plugins) = self.plugin_host() {
                        plugins.withdraw_project_run_targets(&project.root);
                    }
                    project.lsp.set_execution_allowed(false);
                    let r = project.agents.revoke();
                    project.repos();
                    self.environment.project_closed();
                    self.environment.direnv_closed(&project.root);
                    crate::github_auth::clear_project_env(&project);
                    (true, Some(r), trusted, roots, None)
                }
            };
            if let Some(change) = grant {
                // Upstream: before anything runs `git` (a `/usr/bin` shim that follows
                // `DEVELOPER_DIR`), so set before execution is allowed. Fork: outside the trust
                // gate, as `android_env::apply` may walk the project for Gradle builds and read
                // them, and a close on the UI thread waits for the gate. A close or a later
                // decision in the meantime wins: they take the gate, and `apply` reads the trust
                // afresh under its own per-folder lock (a revocation's tail clears it again).
                Self::in_place(|| {
                    crate::xcode_env::apply(&project);
                    crate::android_env::apply(&project);
                });
                crate::pause::point(&project.root, "refresh:grant-environment").await;
                let gate = project.trust_gate.lock();
                if gate.closed || gate.changes != change {
                    // Closed, or revoked (and maybe granted again) since: that decision's own
                    // refresh does the rest.
                    changed = false;
                } else {
                    project.repos();
                    if let Some(cmd) = self.environment.project_opened(&project.root, &project.sink) {
                        self.environment.spawn_post_start(cmd, project.root.clone(), project.sink.clone());
                    }
                    self.environment.direnv_opened(&project.root, &project.sink);
                    {
                        let p = project.clone();
                        self.runtime.spawn_blocking(move || {
                            crate::github_auth::apply_to_project(&p);
                        });
                    }
                    project.lsp.set_execution_allowed(true);
                    project.agents.set_execution_allowed(true);
                }
            }
            // Notify workspace windows when a member's trust changes, even if the window's own
            // `window_trusted` boolean did not flip.
            let mut member_trust_changed = false;
            if let Ok(Some(workspace)) = Self::in_place(|| ide_workspace::workspace::Workspace::load(&project.root)) {
                let mut known = project.member_trust.write();
                let current_members: std::collections::BTreeSet<PathBuf> =
                    workspace.projects.into_iter().filter(|m| m != &project.root).collect();
                known.retain(|k, _| current_members.contains(k));
                for member in current_members {
                    let member_trusted = self.trust.trusted(&member).unwrap_or(false);
                    if known.insert(member.clone(), member_trusted) != Some(member_trusted) {
                        member_trust_changed = true;
                        project.sink.emit(ide_core::IdeEvent::ProjectTrustChanged {
                            root: member.into(),
                            trusted: member_trusted,
                        });
                    }
                }
            }
            if !changed {
                // Upstream: reconfigure running LSP servers when an attached member or external content
                // root's trust may have flipped so servers switch between project and bundled SDKs.
                // Fork: not after a grant that lost to a close or a later decision (see above).
                if grant.is_none() && (member_trust_changed || roots.iter().any(|r| r != &project.root)) {
                    project.lsp.reconfigure().await;
                }
                continue;
            }
            // Fork (trust races): the revoked agents and the project's processes stop first, as in
            // v0.3.2; upstream's content-root refresh below (Maven POM reads) comes after.
            if let Some(r) = revocation {
                crate::pause::point(&project.root, "refresh:after-gate").await;
                r.finish();
                // Fork: the project's own plugins unload on every revocation path (phone, server,
                // Settings), not only on the desktop's trust commands.
                if let Some(plugins) = self.plugin_host() {
                    Self::in_place(|| plugins.restrict_project(&project.root));
                }
                project.flutter.stop();
                project.devtools.stop();
                project.widget_preview.stop();
                project.android_preview.stop();
                self.processes.kill_project(&project.root);
                project.notebooks.restrict().await;
                let windows: Vec<_> = self
                    .projects
                    .read()
                    .iter()
                    .filter(|(_, current)| std::sync::Arc::ptr_eq(current, &project))
                    .map(|(window, _)| window.clone())
                    .collect();
                crate::pause::point(&project.root, "refresh:before-cancel").await;
                for window in windows {
                    self.mcp_requests.withdraw(&window);
                    let requests = self.project_requests.write().remove(&window).unwrap_or_default();
                    for request in requests {
                        self.cancel_request(request);
                    }
                    self.debugger.stop_key(&window).await;
                }
                // Again: a render that waited for the stopped one may have started a new worker
                // before its request was cancelled. Not once trust is back: a worker started since is
                // allowed, and a later revocation stops it itself.
                if !project.is_trusted() {
                    project.android_preview.stop();
                }
            }
            // Maven reactor modules outside the project are content roots of a trusted project only.
            if project.content_roots() != roots {
                project.refresh_index_scope();
                let p = project.clone();
                tokio::task::spawn_blocking(move || p.refresh_repositories());
                project.sink.emit(ide_core::IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
            } else if !project.vcs_providers.is_empty() {
                // Non-Git working copies are found in a trusted project only: they show up (or go) now.
                let p = project.clone();
                tokio::task::spawn_blocking(move || p.refresh_backends());
            }
            if let Some(bridge) = &project.kotlin_bridge {
                bridge.schedule();
            }
            if let Some(phpstan) = &project.phpstan {
                phpstan.interrupt();
            }
            if let Some(swiftlint) = &project.swiftlint {
                let docs = project.documents.open_documents();
                swiftlint.trust_changed(trusted, docs.into_iter().filter_map(|d| project.documents.snapshot(d).ok()));
            }
            if let Some(watch) = &project.tsc_watch {
                watch.apply(&self.runtime);
            }
            if !trusted {
                // Upstream: cleared before anything runs `git` again (set under the gate on a grant).
                crate::xcode_env::apply(&project);
                crate::android_env::apply(&project);
            }
            // Restricted Mode decides which mailmaps the Log and the Git metadata watch follow.
            let repos = project.repos();
            if let Some(watch) = &project.git_metadata {
                watch.set_repos(repos.all(), &project.root);
            }
            for repo in repos.all() {
                project.sink.emit(ide_core::IdeEvent::MailmapChanged { root: repo.root().to_path_buf().into() });
            }
            if trusted {
                project.lsp.prewarm_java_configuration();
            }
            project.lsp.reconfigure().await;
            crate::ops::sdk::container_python::ensure(self, &project);
            project.sink.emit(ide_core::IdeEvent::ProjectTrustChanged { root: project.root.clone().into(), trusted });
        }
    }
}

// Fork command classification (2026-10-31-sync-v0.3.1-mt6-trust.md, section 3.2). Since upstream
// v0.1.48 (#3598) the Restricted Mode tables that lived here (`restricted_command_allowed`) are
// gone: every command declares its trust class on its implementation (`#[command(trust = …)]`).
// The fork's commands declare theirs in `ops/agent.rs`; `fork_classification` below pins them:
// - `agent_providers`: `always` (deliberately overrides upstream's `trusted`: it reads the
//   user's agent profile only, and answers on the Welcome screen);
// - `agent_set_args`: `always` (writes the user's profile, never the project);
// - `agent_complete`: `trusted` (runs an agent).
// Show Ignored Files uses upstream's `vcs_ignored_files` (`always`) since stage 2; the fork's
// `vcs_ignored` is gone (owner, 2026-12-14).
#[cfg(test)]
mod fork_classification {
    use crate::catalogue::TrustClass;

    #[test]
    fn fork_commands_keep_their_restricted_mode_classification() {
        let d = crate::rpc::Dispatcher::standard();
        assert_eq!(d.trust("vcs_ignored"), None, "the fork's Show Ignored Files command is removed");
        for cmd in ["agent_providers", "agent_set_args", "vcs_ignored_files"] {
            assert_eq!(d.trust(cmd), Some(TrustClass::Always), "{cmd}");
        }
        assert_eq!(d.trust("agent_complete"), Some(TrustClass::Trusted));
    }
}

impl crate::Host {
    /// Whether `window` may run a command of class `trust`.
    pub fn authorize(&self, window: &str, trust: TrustClass) -> IdeResult<()> {
        if trust == TrustClass::Always {
            return Ok(());
        }
        match self.project(window) {
            Ok(project) if project.light && trust == TrustClass::OutsideProject => Ok(()),
            Ok(project) => project.require_trust(),
            Err(_) if matches!(trust, TrustClass::OutsideRestricted | TrustClass::OutsideProject) => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// [`Self::authorize`] for a call with `args`: a window editing loose files is never trusted, so
    /// there the document of a [`TrustClass::TrustedFile`] command decides.
    pub fn authorize_call(&self, window: &str, trust: TrustClass, args: &serde_json::Value) -> IdeResult<()> {
        if trust == TrustClass::TrustedFile
            && let Ok(project) = self.project(window)
            && project.light
            && let Some(doc) = args.get("doc").and_then(|doc| ide_core::DocId::deserialize(doc).ok())
        {
            return project.require_file_trust(&project.documents.identity(doc)?.0);
        }
        self.authorize(window, trust)
    }
}

#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TrustStatus {
    pub root: ide_core::IpcPath,
    pub trusted: bool,
    pub decided: bool,
}
impl TrustStore {
    pub fn status(&self, path: &Path) -> IdeResult<TrustStatus> {
        let root = project_folder(path)?;
        let trusted = self.trusted(&root)?;
        let state = self.decisions()?.on_drive_of(&root);
        Ok(TrustStatus { decided: trusted || state.restricted.contains(&root), root: root.into(), trusted })
    }
}

#[cfg(test)]
mod races {
    use super::*;
    use crate::{Host, HostConfig};
    use ide_core::NullSink;
    use std::sync::Arc;

    fn test_host(base: &Path) -> Arc<Host> {
        host_with(base, Box::new(|_| Arc::new(NullSink)))
    }

    fn host_with(base: &Path, sink_for: crate::SinkFactory) -> Arc<Host> {
        Arc::new(Host::new(HostConfig {
            config_dir: base.join("config"),
            data_dir: base.join("data"),
            local_data_dir: base.join("data"),
            languages: Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
            syntax: Arc::default(),
            sink_for,
            owner: |w| w,
            runtime: tokio::runtime::Handle::current(),
            project_environment: false,
        }))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn grant_racing_close_leaves_the_closed_project_without_admission() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        let project = host.open_project("main", &root).unwrap();
        assert!(!project.is_trusted());
        assert!(project.agents.admit().is_err());

        // Intercept grant at refresh:apply
        let arm = crate::pause::arm(&root, "refresh:apply");
        let host_clone = host.clone();
        let root_clone = root.clone();
        let grant_task = tokio::spawn(async move { host_clone.set_project_trust(&root_clone, true, false).await });
        arm.wait_reached().await;

        // Close project while grant is paused before gate
        host.close_project("main");
        assert!(project.trust_gate.lock().closed);

        // Release grant: must observe closed gate and skip re-opening admission
        arm.release();
        grant_task.await.unwrap().unwrap();

        assert!(project.trust_gate.lock().closed);
        assert!(project.agents.admit().is_err(), "closed project must NOT have admission granted");
        host.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn grant_racing_revoke_ends_in_the_last_decision() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        let project = host.open_project("main", &root).unwrap();

        // 1. Grant G starts and pauses at refresh:apply
        let arm = crate::pause::arm(&root, "refresh:apply");
        let host_g = host.clone();
        let root_g = root.clone();
        let grant_task = tokio::spawn(async move { host_g.set_project_trust(&root_g, true, false).await });
        arm.wait_reached().await;

        // 2. While G is paused, Revoke R is submitted and sets decision to false
        let host_r = host.clone();
        let root_r = root.clone();
        let revoke_task = tokio::spawn(async move { host_r.set_project_trust(&root_r, false, false).await });

        // 3. Release G
        arm.release();
        grant_task.await.unwrap().unwrap();
        revoke_task.await.unwrap().unwrap();

        // The final state must match the last decision (false / restricted)
        assert!(!project.is_trusted(), "project must end in revoked state");
        assert!(project.agents.admit().is_err(), "admission must be restricted");
        host.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stale_revoke_tail_keeps_a_later_grant() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        let project = host.open_project("main", &root).unwrap();

        // Initially trusted
        host.set_project_trust(&root, true, false).await.unwrap();
        assert!(project.is_trusted());
        assert!(project.agents.admit().is_ok());

        // 1. Revoke R starts, completes critical section under gate, pauses at refresh:after-gate
        let arm = crate::pause::arm(&root, "refresh:after-gate");
        let host_r = host.clone();
        let root_r = root.clone();
        let revoke_task = tokio::spawn(async move { host_r.set_project_trust(&root_r, false, false).await });
        arm.wait_reached().await;

        // 2. While R's tail is held, Grant G runs and completes
        host.set_project_trust(&root, true, false).await.unwrap();
        assert!(project.is_trusted());
        let g_epoch = project.agents.admit().unwrap();
        assert!(!g_epoch.is_cancelled(), "Grant G epoch must be alive");

        // 3. Now release R's after-gate tail
        arm.release();
        revoke_task.await.unwrap().unwrap();

        // 4. Assert: stale R tail finishing must NOT cancel G's admission
        assert!(project.is_trusted(), "project must remain trusted");
        assert!(!g_epoch.is_cancelled(), "Grant G epoch must NOT be cancelled by stale R finish");
        assert!(project.agents.admit().is_ok(), "admission must remain valid");
        host.shutdown().await;
    }

    /// A revocation stops the captured agents and the project's processes before upstream's
    /// slow content-root refresh (Maven POM reads), not after it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn revocation_kills_before_the_content_root_refresh() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("aggregator");
        let service = base.join("service-a");
        std::fs::create_dir_all(root.join("core")).unwrap();
        std::fs::create_dir_all(&service).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            "<project><artifactId>aggregator</artifactId><packaging>pom</packaging>\
             <modules><module>core</module><module>../service-a</module></modules></project>",
        )
        .unwrap();
        std::fs::write(root.join("core/pom.xml"), "<project><artifactId>core</artifactId></project>").unwrap();
        std::fs::write(service.join("pom.xml"), "<project><artifactId>service-a</artifactId></project>").unwrap();
        let host = test_host(&base);
        let project = host.open_project("main", &root).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();
        // The reactor module beside the project is a content root of the trusted project only.
        assert_eq!(project.lsp.jdtls_import_roots(), vec![service.clone()]);

        let arm = crate::pause::arm(&root, "refresh:after-gate");
        let revoke = tokio::spawn({
            let (host, root) = (host.clone(), root.clone());
            async move { host.set_project_trust(&root, false, false).await }
        });
        arm.wait_reached().await;
        // The kill comes right after this point: nothing of the refresh may have run yet.
        let refreshed_first = project.lsp.jdtls_import_roots().is_empty();
        arm.release();
        revoke.await.unwrap().unwrap();
        assert!(!refreshed_first, "the content-root refresh ran before the revoked agents were stopped");
        // Upstream's refresh still runs, after the kill.
        assert!(project.lsp.jdtls_import_roots().is_empty());
        assert!(project.content_roots().is_empty());
        host.shutdown().await;
    }

    /// The loose-file windows hear of a revocation before it waits for anything of the project, and
    /// once more when it is over.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn revocation_reaches_loose_files_before_its_first_wait() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("notes.txt"), "notes").unwrap();
        let heard = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = heard.clone();
        let host = host_with(
            &base,
            Box::new(move |window| {
                let (counter, light) = (counter.clone(), window == "light");
                Arc::new(move |event| {
                    if light && matches!(event, ide_core::IdeEvent::FileTrustChanged) {
                        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    }
                })
            }),
        );
        host.open_project("main", &root).unwrap();
        host.open_light("light", &root.join("notes.txt")).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();
        heard.store(0, std::sync::atomic::Ordering::SeqCst);

        let arm = crate::pause::arm(&root, "refresh:after-gate");
        let revoke = tokio::spawn({
            let (host, root) = (host.clone(), root.clone());
            async move { host.set_project_trust(&root, false, false).await }
        });
        arm.wait_reached().await;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while heard.load(std::sync::atomic::Ordering::SeqCst) == 0 && std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let before = heard.load(std::sync::atomic::Ordering::SeqCst);
        arm.release();
        revoke.await.unwrap().unwrap();
        let after = heard.load(std::sync::atomic::Ordering::SeqCst);
        host.shutdown().await;
        assert_eq!((before, after), (1, 2), "told during the revocation, told by its end");
    }

    /// Renders with a stand-in for the JVM that answers the two requests of a render, then waits for the
    /// next. Returns whether its worker runs.
    async fn render_preview(project: &crate::Project, base: &Path) -> bool {
        let (java, script) = if cfg!(windows) {
            let answer = "set /p line=\r\necho {\"id\":-1,\"ok\":true}\r\n";
            (base.join("java.cmd"), format!("@echo off\r\n{answer}{answer}set /p line=\r\n"))
        } else {
            let answer = "read -r line\necho '{\"id\":-1,\"ok\":true}'\n";
            (base.join("java"), format!("#!/bin/sh\n{answer}{answer}read -r line\n"))
        };
        std::fs::write(&java, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&java, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let spec = ide_android_preview::worker::WorkerLaunchSpec {
            java,
            helper_jar: base.join("helper.jar"),
            engine_dir: base.join("engine"),
            res_dirs: vec![],
            aar_res_dirs: vec![],
            asset_dirs: vec![],
            classpath: vec![],
            classpath_fingerprint: String::new(),
            application_id: String::new(),
        };
        let worker = project.android_preview.clone();
        let (layout, png) = (base.join("layout.xml"), base.join("out.png"));
        let config = ide_android_preview::worker::RenderConfig::default();
        let rendered = tokio::task::spawn_blocking(move || {
            worker.render_xml(&spec, &layout, &png, &config, false, &ide_core::CancellationToken::new())
        })
        .await
        .unwrap();
        // Both answers came, but nothing drew the image.
        assert_eq!(rendered.unwrap_err().kind, ide_core::error::ErrorKind::NotFound);
        project.android_preview.is_running()
    }

    /// A render that waited for the one the revocation stopped can start a preview worker of its
    /// own before its request is cancelled: that worker is stopped too.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn revocation_stops_a_preview_worker_started_after_the_first_stop() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        let project = host.open_project("main", &root).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();

        // 1. The revocation has stopped the worker and has not cancelled the requests yet
        let arm = crate::pause::arm(&root, "refresh:before-cancel");
        let revoke = tokio::spawn({
            let (host, root) = (host.clone(), root.clone());
            async move { host.set_project_trust(&root, false, false).await }
        });
        arm.wait_reached().await;

        // 2. The waiting render starts a worker, finishes and leaves it ready for the next one
        let started = render_preview(&project, &base).await;

        // 3. The revocation goes on
        arm.release();
        revoke.await.unwrap().unwrap();
        let left_running = project.android_preview.is_running();
        host.shutdown().await;
        assert!(started, "the late render must have started a worker");
        assert!(!left_running, "a preview worker of the revoked project is still running");
    }

    /// Trust given back while a revocation is still ending: its last stop leaves the preview worker
    /// started since then alone. The next revocation stops it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stale_revoke_tail_keeps_the_preview_worker_of_a_later_grant() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        let project = host.open_project("main", &root).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();

        let arm = crate::pause::arm(&root, "refresh:before-cancel");
        let revoke = tokio::spawn({
            let (host, root) = (host.clone(), root.clone());
            async move { host.set_project_trust(&root, false, false).await }
        });
        arm.wait_reached().await;
        host.set_project_trust(&root, true, false).await.unwrap();
        let started = render_preview(&project, &base).await;

        arm.release();
        revoke.await.unwrap().unwrap();
        let kept = project.is_trusted() && project.android_preview.is_running();

        host.set_project_trust(&root, false, false).await.unwrap();
        let left_running = project.is_trusted() || project.android_preview.is_running();
        host.shutdown().await;
        assert!(started, "the render after the grant must have started a worker");
        assert!(kept, "the old revocation stopped the worker of the trusted project");
        assert!(!left_running, "a preview worker of the revoked project is still running");
    }

    /// A grant sets the project environment (Gradle build reads) outside the trust gate: a close
    /// meanwhile doesn't wait for it, and the grant then opens no execution in the closed project.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn close_during_a_grants_environment_setup_does_not_wait_and_wins() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        let project = host.open_project("main", &root).unwrap();
        let arm = crate::pause::arm(&root, "refresh:grant-environment");
        let (host_g, root_g) = (host.clone(), root.clone());
        let grant = tokio::spawn(async move { host_g.set_project_trust(&root_g, true, false).await });
        arm.wait_reached().await;
        // The gate is free while the environment is set up.
        assert!(project.trust_gate.try_lock().is_some(), "the grant must not hold the trust gate here");
        assert!(project.agents.admit().is_err(), "execution opens only after the environment");
        host.close_project("main");
        arm.release();
        grant.await.unwrap().unwrap();
        assert!(project.agents.admit().is_err(), "a closed project must not get admission");
        host.shutdown().await;
    }

    /// A revocation between a grant's environment setup and its end wins.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn revocation_during_a_grants_environment_setup_wins() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        let project = host.open_project("main", &root).unwrap();
        let arm = crate::pause::arm(&root, "refresh:grant-environment");
        let (host_g, root_g) = (host.clone(), root.clone());
        let grant = tokio::spawn(async move { host_g.set_project_trust(&root_g, true, false).await });
        arm.wait_reached().await;
        host.set_project_trust(&root, false, false).await.unwrap();
        arm.release();
        grant.await.unwrap().unwrap();
        assert!(!project.is_trusted());
        assert!(project.agents.admit().is_err(), "the stale grant must not reopen admission");
        // A later grant still opens it.
        host.set_project_trust(&root, true, false).await.unwrap();
        assert!(project.agents.admit().is_ok());
        host.shutdown().await;
    }

    /// A window closing while an automation runs keeps its agents headlessly (upstream): the
    /// project's trust gate is closed then, yet a later revocation must still stop them, and a
    /// grant reopen them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn revocation_reaches_agents_kept_for_automations() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        host.set_project_trust(&root, true, false).await.unwrap();
        let project = host.open_project("main", &root).unwrap();
        let agents = project.agents.clone();
        assert!(agents.admit().is_ok());
        // As `begin_close` when `retain_on_window_close` keeps the manager.
        project.trust_gate.lock().closed = true;
        host.automations.keep_headless(&host, &root, &agents);
        assert!(agents.admit().is_ok(), "a trusted project's kept agents keep running");

        host.set_project_trust(&root, false, false).await.unwrap();
        assert!(agents.admit().is_err(), "the revocation must reach the agents kept for automations");
        host.set_project_trust(&root, true, false).await.unwrap();
        assert!(agents.admit().is_ok(), "a grant reopens them");
        host.shutdown().await;
    }

    /// A revocation decided while the window closes, after its gate closed and before its agents
    /// are kept, is applied when they are kept.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn agents_kept_after_a_missed_revocation_start_restricted() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        host.set_project_trust(&root, true, false).await.unwrap();
        let project = host.open_project("main", &root).unwrap();
        let agents = project.agents.clone();
        project.trust_gate.lock().closed = true;
        host.set_project_trust(&root, false, false).await.unwrap();
        assert!(agents.admit().is_ok(), "the closed gate skipped the revocation");
        host.automations.keep_headless(&host, &root, &agents);
        assert!(agents.admit().is_err(), "keeping them must apply the revocation");
        host.shutdown().await;
    }

    /// A `--scheduler` worker has no window and learns decisions from the trust file: its tick
    /// applies them to the headless managers before anything else.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_scheduler_tick_applies_revocations_it_did_not_decide() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        host.set_project_trust(&root, true, false).await.unwrap();
        let agents = host.automations.resolve_project_agents(&host, &root).unwrap();
        assert!(agents.admit().is_ok());
        // Decided elsewhere: no `refresh_project_trust` in this process.
        host.trust.decide(&root, false, false).unwrap();
        assert!(agents.admit().is_ok());
        host.automations.clone().tick_once(&host).await;
        assert!(agents.admit().is_err(), "the tick must apply the revocation");
        host.shutdown().await;
    }

    /// Fork (trust): a container workspace is trusted only with every member, and New Workspace
    /// takes trusted projects only, as Attach does.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn container_workspaces_need_every_member_trusted() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let (a, b, ws) = (base.join("a"), base.join("b"), base.join("ws"));
        for dir in [&a, &b, &ws] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let host = test_host(&base);
        host.set_project_trust(&a, true, false).await.unwrap();
        let refused = crate::ops::project::workspace_create(
            &host,
            base.join("new"),
            "New".into(),
            vec![a.clone(), b.clone()],
            None,
        )
        .await;
        assert!(refused.is_err(), "an untrusted member must be refused");
        ide_workspace::workspace::Workspace::save(&ws, "Ws", vec![a.clone(), b.clone()], true).unwrap();
        host.set_project_trust(&ws, true, false).await.unwrap();
        assert!(!host.trust.window_trusted(&ws).unwrap(), "a container with an untrusted member is restricted");
        host.set_project_trust(&b, true, false).await.unwrap();
        assert!(host.trust.window_trusted(&ws).unwrap());
        crate::ops::project::workspace_create(&host, base.join("new"), "New".into(), vec![a, b], None).await.unwrap();

        // Members inside the container's folder come with the container's trust, unless one was
        // restricted on its own.
        let (outer, inner) = (base.join("outer"), base.join("outer/inner"));
        std::fs::create_dir_all(&inner).unwrap();
        ide_workspace::workspace::Workspace::save(&outer, "Outer", vec![inner.clone()], true).unwrap();
        assert!(!host.trust.window_trusted(&outer).unwrap(), "an untrusted container stays restricted");
        host.set_project_trust(&outer, true, false).await.unwrap();
        assert!(host.trust.window_trusted(&outer).unwrap(), "a member inside the trusted container is covered");
        host.set_project_trust(&inner, false, false).await.unwrap();
        assert!(!host.trust.window_trusted(&outer).unwrap(), "a member restricted on its own restricts the window");

        // Restricting a folder between the two takes the container's cover away; the member's own
        // trust still wins, as upstream's #13596 has it for a folder in a restricted project.
        let (tree, app, api) = (base.join("tree"), base.join("tree/app"), base.join("tree/app/api"));
        std::fs::create_dir_all(&api).unwrap();
        ide_workspace::workspace::Workspace::save(&tree, "Tree", vec![api.clone()], true).unwrap();
        host.set_project_trust(&tree, true, false).await.unwrap();
        assert!(host.trust.window_trusted(&tree).unwrap());
        host.set_project_trust(&app, false, false).await.unwrap();
        assert!(!host.trust.window_trusted(&tree).unwrap(), "the restricted folder covers the member");
        host.set_project_trust(&api, true, false).await.unwrap();
        assert!(host.trust.window_trusted(&tree).unwrap());
        host.shutdown().await;
    }

    /// The managers automations build for a project with no window follow its trust.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn headless_automation_agents_follow_the_project_trust() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let host = test_host(&base);
        let agents = host.automations.resolve_project_agents(&host, &root).unwrap();
        assert!(agents.admit().is_err(), "an untrusted project's headless agents must not start admitted");
        host.set_project_trust(&root, true, false).await.unwrap();
        assert!(agents.admit().is_ok());
        let again = host.automations.resolve_project_agents(&host, &root).unwrap();
        assert!(Arc::ptr_eq(&agents, &again));
        host.set_project_trust(&root, false, false).await.unwrap();
        assert!(agents.admit().is_err(), "the revocation must reach headless agents");
        host.shutdown().await;
    }
}

#[cfg(test)]
pub(crate) mod tests {

    #[test]
    fn remote_project_decisions_are_kept_on_this_machine() {
        let tmp = tempfile::tempdir().unwrap();
        let load = || super::TrustStore::load(&tmp.path().join("config"), &tmp.path().join("data"));
        let store = load();
        let target = r#"{"kind":"ssh","config":"box"}"#;
        assert_eq!(store.remote_decision(target, "/srv/app").unwrap(), None);
        store.decide_remote(target, "/srv/app", true, false).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/app").unwrap(), Some(true));
        assert_eq!(store.remote_decision(target, "/srv/other").unwrap(), None);
        store.decide_remote(target, "/srv/app", false, false).unwrap();
        assert_eq!(load().remote_decision(target, "/srv/app").unwrap(), Some(false));
    }

    #[test]
    fn trusting_a_remote_folder_trusts_the_projects_under_it_on_that_target() {
        let tmp = tempfile::tempdir().unwrap();
        let load = || super::TrustStore::load(&tmp.path().join("config"), &tmp.path().join("data"));
        let store = load();
        let target = r#"{"kind":"ssh","config":"box"}"#;
        let other = r#"{"kind":"ssh","config":"other"}"#;
        store.decide_remote(target, "/srv/work/app", true, true).unwrap();
        let store = load();
        assert_eq!(store.remote_decision(target, "/srv/work/api").unwrap(), Some(true));
        assert_eq!(store.remote_decision(target, "/srv/work/a/b").unwrap(), Some(true));
        assert_eq!(store.remote_decision(target, "/srv/workshop").unwrap(), None);
        assert_eq!(store.remote_decision(other, "/srv/work/api").unwrap(), None);
        // An explicit Don't Trust of a project under it still wins.
        store.decide_remote(target, "/srv/work/api", false, false).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/work/api").unwrap(), Some(false));
        store.remove_remote_location(target, "/srv/work/").unwrap();
        assert_eq!(load().remote_decision(target, "/srv/work/lib").unwrap(), None);
        assert_eq!(load().remote_decision(target, "/srv/work/app").unwrap(), Some(true));
        store.decide_remote(target, "/app", true, true).unwrap();
        assert_eq!(store.remote_decision(target, "/anything").unwrap(), Some(true));
    }

    /// A free drive letter for `dir` through the loopback share of its disk, as a mapped network drive.
    /// `None` where that share can't be opened: Windows gives it to administrators only. Dropping it
    /// frees the letter, also when the test fails.
    #[cfg(windows)]
    pub(crate) struct MappedDrive(pub(crate) String);

    #[cfg(windows)]
    impl MappedDrive {
        pub(crate) fn new(dir: &std::path::Path) -> Option<Self> {
            // `C:\dir` is `\\localhost\C$\dir`.
            let share = format!(r"\\localhost\{}", dir.to_str()?.replacen(':', "$", 1));
            if !std::path::Path::new(&share).is_dir() {
                return None;
            }
            // Two tests at once must not take the same letter.
            let lock = std::fs::File::create(std::env::temp_dir().join("openidea-host-subst.lock")).unwrap();
            lock.lock().unwrap();
            let free = |drive: &String| !std::path::Path::new(&format!(r"{drive}\")).exists();
            let mut letters = ('G'..='Z').map(|letter| format!("{letter}:"));
            letters.find(|drive| free(drive) && Self::subst(&[drive, &share])).map(Self)
        }

        fn subst(args: &[&str]) -> bool {
            std::process::Command::new("subst").args(args).output().is_ok_and(|out| out.status.success())
        }
    }

    #[cfg(windows)]
    impl Drop for MappedDrive {
        fn drop(&mut self) {
            Self::subst(&[&self.0, "/D"]);
        }
    }

    /// Projects on a mapped network drive are restricted under its letter. A loose file there has to be
    /// looked up under the letter too, or a trusted folder around the project covers it.
    #[cfg(windows)]
    #[test]
    fn a_loose_file_on_a_mapped_drive_follows_the_restriction_of_its_project() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(base.join("work/app")).unwrap();
        std::fs::write(base.join("work/a.sql"), "").unwrap();
        std::fs::write(base.join("work/app/b.py"), "").unwrap();
        let Some(drive) = MappedDrive::new(&base) else {
            eprintln!("skipping: the loopback share of {} can't be opened", base.display());
            return;
        };
        let work = std::path::PathBuf::from(format!(r"{}\work", drive.0));
        assert_ne!(dunce::canonicalize(&work).unwrap(), ide_core::canonicalize(&work).unwrap(), "not a mapped drive");

        let store = super::TrustStore::load(&base.join("config"), &base.join("data"));
        store.decide_file(&work.join("a.sql"), true, true).unwrap();
        store.decide(&work.join("app"), false, false).unwrap();
        assert!(store.file_trusted(&work.join("a.sql")));
        assert!(!store.file_trusted(&work.join("app").join("b.py")), "in a restricted project");
    }

    /// v0.5.0 saved the decisions on a mapped drive under the share's name. A restriction from then holds
    /// for the project, the workspace it is in and its loose files, until the user trusts it. A new one
    /// holds under both names.
    #[cfg(windows)]
    #[test]
    fn a_restriction_saved_under_the_share_name_holds_until_a_grant() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(base.join("work/app")).unwrap();
        std::fs::write(base.join("work/app/b.py"), "").unwrap();
        let Some(drive) = MappedDrive::new(&base) else {
            eprintln!("skipping: the loopback share of {} can't be opened", base.display());
            return;
        };
        let work = std::path::PathBuf::from(format!(r"{}\work", drive.0));
        let (app, file) = (work.join("app"), work.join("app").join("b.py"));
        ide_workspace::workspace::Workspace::save(&work, "Work", vec![app.clone()], true).unwrap();

        let old = dunce::canonicalize(&app).unwrap();
        assert_ne!(old, ide_core::canonicalize(&app).unwrap(), "not a mapped drive");
        let load = || super::TrustStore::load(&base.join("config"), &base.join("data"));
        let from_v0_5_0 = || {
            let saved = super::TrustDecisions {
                restricted: vec![old.clone()],
                locations: vec![work.clone(), old.parent().unwrap().to_path_buf()],
                ..Default::default()
            };
            super::persist(&base.join("data/project-trust.json"), &saved).unwrap();
            load()
        };
        // The project, the window of the workspace it is a member of, the loose file.
        let trusted = |store: &super::TrustStore| {
            (store.trusted(&app).unwrap(), store.window_trusted(&work).unwrap(), store.file_trusted(&file))
        };

        let store = from_v0_5_0();
        assert!(store.trusted(&work).unwrap());
        assert_eq!(trusted(&store), (false, false, false), "restricted by v0.5.0");
        assert!(store.status(&app).unwrap().decided);
        assert_eq!(store.trusted_enclosing_root(&app).unwrap(), None);
        assert_eq!(store.decisions().unwrap().restricted, std::slice::from_ref(&old), "listed as it was saved");

        store.decide(&app, true, false).unwrap();
        let store = load();
        assert_eq!(trusted(&store), (true, true, true), "trusted again");
        assert!(store.trusted(&old).unwrap(), "by the folder v0.5.0 trusted");
        assert!(store.decisions().unwrap().restricted.is_empty());
        store.decide(&app, false, false).unwrap();
        let store = load();
        assert_eq!(trusted(&store), (false, false, false));
        assert!(!store.trusted(&old).unwrap(), "opened under the share's name");
        let both = [app.clone(), old.clone()];
        assert_eq!(store.decisions().unwrap().restricted, both);

        let store = from_v0_5_0();
        store.decide(&app, false, false).unwrap();
        assert_eq!(store.decisions().unwrap().restricted, both, "each name once");

        // A loose file can be trusted on its own, or with its folder.
        let store = from_v0_5_0();
        store.decide_file(&file, true, false).unwrap();
        assert_eq!(trusted(&store), (false, false, true));
        store.decide_file(&file, true, true).unwrap();
        assert_eq!(trusted(&store), (true, true, true));
        assert!(store.decisions().unwrap().restricted.is_empty());
    }

    #[test]
    fn a_folder_inside_a_restricted_project_is_not_covered_by_a_location_around_it() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let store = super::TrustStore::load(&base.join("config"), &base.join("data"));
        let (work, app) = (base.join("work"), base.join("work/app"));
        let api = app.join("services/api");
        std::fs::create_dir_all(&api).unwrap();
        store.decide(&work.join("app"), true, true).unwrap();
        assert!(store.trusted(&api).unwrap());
        store.decide(&app, false, false).unwrap();
        let status = store.status(&api).unwrap();
        assert!(!status.trusted && !status.decided, "asks for a decision of its own");
        store.decide(&api, true, false).unwrap();
        assert!(store.trusted(&api).unwrap());
        assert!(!store.trusted(&app).unwrap());

        let target = r#"{"kind":"ssh","config":"box"}"#;
        store.decide_remote(target, "/srv/work/app", true, true).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/work/app/api").unwrap(), Some(true));
        store.decide_remote(target, "/srv/work/app", false, false).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/work/app/api").unwrap(), None);
        assert_eq!(store.remote_decision(target, "/srv/work/lib/").unwrap(), Some(true));
        store.decide_remote(target, "/srv/work/app/api", true, false).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/work/app/api").unwrap(), Some(true));
    }
}
