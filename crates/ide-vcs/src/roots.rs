//! The repositories of a project (IDEA's VCS roots): the one containing the project
//! root plus those nested below it (separate clones side by side, submodules).

use crate::{Backend, FileStatus, Repo};
use ide_core::IdeResult;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// How deep below the project root nested repositories are looked for.
const MAX_DEPTH: usize = 4;

/// Folders never searched for nested repositories (dependencies, build output).
const SKIPPED: &[&str] = &["node_modules", "target", "build", "dist", "out", "vendor", "venv", "__pycache__"];

/// The repositories of a project, sorted by root; lookups pick the innermost one.
#[derive(Clone, Default)]
pub struct Repos {
    repos: Vec<Arc<Repo>>,
    primary: Option<usize>,
}

impl Repos {
    /// Discovers repositories in independent project folders of a workspace.
    pub fn discover_roots(roots: &[PathBuf], skip: &dyn Fn(&Path) -> bool) -> IdeResult<Self> {
        let mut repos = Vec::new();
        for root in roots {
            for repo in Self::discover(root, skip)?.repos {
                if !repos.iter().any(|r: &Arc<Repo>| r.root() == repo.root()) {
                    repos.push(repo);
                }
            }
        }
        repos.sort_by(|a, b| a.root().cmp(b.root()));
        let primary = (!repos.is_empty()).then_some(0);
        Ok(Self { repos, primary })
    }

    /// The repository containing `project_root` and every repository whose worktree
    /// root lies below it (up to [`MAX_DEPTH`] levels; hidden and dependency folders and
    /// folders `skip` rejects are not searched).
    pub fn discover(project_root: &Path, skip: &dyn Fn(&Path) -> bool) -> IdeResult<Self> {
        let mut repos: Vec<Repo> = Vec::new();
        let mut stack: Vec<(PathBuf, usize)> = vec![(project_root.to_path_buf(), 0)];
        while let Some((dir, depth)) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                let name = entry.file_name();
                let name = name.to_string_lossy();
                let path = entry.path();
                if name.starts_with('.') || SKIPPED.contains(&name.as_ref()) || skip(&path) {
                    continue;
                }
                if path.join(".git").exists()
                    && let Ok(Some(r)) = Repo::discover(&path)
                    && r.root() == path
                    && !repos.iter().any(|x| x.root() == r.root())
                {
                    repos.push(r);
                }
                if depth + 1 < MAX_DEPTH {
                    stack.push((path, depth + 1));
                }
            }
        }
        // The repository containing `project_root` counts when it is the project root's own,
        // or when nothing is nested (a folder of a monorepo). A folder of repositories that
        // sits inside an outer repository is a workspace of its own: the outer one is left out.
        if (project_root.join(".git").exists() || repos.is_empty())
            && let Some(r) = Repo::discover(project_root)?
            && (r.root() == project_root || repos.is_empty())
            && !repos.iter().any(|x| x.root() == r.root())
        {
            repos.push(r);
        }
        Ok(Self::new(repos, project_root))
    }

    /// Only the repository containing `project_root` (the quick lookup on project open);
    /// none for a folder of repositories, whose repositories [`Repos::discover`] finds.
    pub fn enclosing(project_root: &Path) -> IdeResult<Self> {
        if !project_root.join(".git").exists() && has_direct_child_repo(project_root) {
            return Ok(Self::default());
        }
        Ok(Self::new(Repo::discover(project_root)?.into_iter().collect(), project_root))
    }

    /// Worktree roots, sorted.
    pub fn roots(&self) -> Vec<PathBuf> {
        self.repos.iter().map(|r| r.root().to_path_buf()).collect()
    }

    fn new(mut repos: Vec<Repo>, project_root: &Path) -> Self {
        repos.sort_by(|a, b| a.root().cmp(b.root()));
        let repos: Vec<Arc<Repo>> = repos.into_iter().map(Arc::new).collect();
        let roots: Vec<&Path> = repos.iter().map(|r| r.root()).collect();
        let primary = innermost(&roots, project_root, false).or((!repos.is_empty()).then_some(0));
        Self { repos, primary }
    }

    pub fn is_empty(&self) -> bool {
        self.repos.is_empty()
    }

    pub fn all(&self) -> &[Arc<Repo>] {
        &self.repos
    }

    /// The repository of the project root, else the first one.
    pub fn primary(&self) -> Option<&Arc<Repo>> {
        self.primary.map(|i| &self.repos[i])
    }

    /// The innermost repository containing `path` (a file or folder). A nested repository's
    /// root is an entry of the enclosing repository (a submodule or untracked folder there), so
    /// it belongs to that one; to the repository itself only when nothing encloses it.
    pub fn for_path(&self, path: &Path) -> Option<&Arc<Repo>> {
        let roots: Vec<&Path> = self.repos.iter().map(|r| r.root()).collect();
        let found = innermost(&roots, path, true).or_else(|| {
            // Another spelling of the same location (symlinks, /var vs /private/var).
            let canon = dunce::canonicalize(path).ok()?;
            let roots: Vec<PathBuf> =
                roots.iter().map(|r| dunce::canonicalize(r).unwrap_or_else(|_| r.to_path_buf())).collect();
            innermost(&roots.iter().map(PathBuf::as_path).collect::<Vec<_>>(), &canon, true)
        });
        found.map(|i| &self.repos[i])
    }

    /// The repository whose worktree root is `root` (the repository a repository-scoped
    /// command was given).
    pub fn at_root(&self, root: &Path) -> Option<&Arc<Repo>> {
        self.repos.iter().find(|r| r.root() == root).or_else(|| {
            let canon = dunce::canonicalize(root).ok()?;
            self.repos.iter().find(|r| dunce::canonicalize(r.root()).is_ok_and(|r| r == canon))
        })
    }

    /// `paths` grouped by the repository each belongs to (paths outside every repository are dropped).
    pub fn group(&self, paths: &[PathBuf]) -> Vec<(Arc<Repo>, Vec<PathBuf>)> {
        let mut out: Vec<(Arc<Repo>, Vec<PathBuf>)> = Vec::new();
        for p in paths {
            let Some(repo) = self.for_path(p) else { continue };
            match out.iter_mut().find(|(r, _)| Arc::ptr_eq(r, repo)) {
                Some((_, list)) => list.push(p.clone()),
                None => out.push((repo.clone(), vec![p.clone()])),
            }
        }
        out
    }

    /// Changes of every repository. A nested repository reports its own files, so the
    /// enclosing one's "untracked folder" entry for it is dropped. A repository that cannot
    /// be read (e.g. deleted since the last scan) is left out; fails only when all fail.
    ///
    /// The reads go through [`Backend`], the Changes-view surface — repositories of a
    /// future second backend slot in here once `Repos` learns to hold them.
    pub fn status(&self) -> IdeResult<Vec<FileStatus>> {
        self.status_with_ignored(false)
    }

    /// Like [`Repos::status`], with `include_ignored` also listing git-ignored files (Commit view ›
    /// Show Ignored Files). A nested repository's root is dropped from the enclosing one's entries
    /// whether untracked or ignored there; the ignored files inside the nested repository come
    /// from its own status.
    pub fn status_with_ignored(&self, include_ignored: bool) -> IdeResult<Vec<FileStatus>> {
        let groups: Vec<(Arc<Repo>, Vec<PathBuf>)> = self.repos.iter().map(|repo| (repo.clone(), Vec::new())).collect();
        self.read_status(groups, false, include_ignored)
    }

    /// [`status`](Self::status) for `paths` only: each path goes to its innermost repository,
    /// so a repository without one is not read at all and a nested repository keeps its own
    /// files (the enclosing one's "untracked folder" entry for them is dropped).
    pub fn status_paths(&self, paths: &[PathBuf]) -> IdeResult<Vec<FileStatus>> {
        self.read_status(self.group(paths), true, false)
    }

    /// Reads one status per repository: the whole working tree, or `scoped` the paths it was
    /// given, with `include_ignored` also git-ignored files (whole tree only). A nested
    /// repository reports its own files, so the enclosing one's "untracked folder" entry for
    /// it is dropped. A repository that cannot be read is left out; fails only when all fail.
    fn read_status(
        &self,
        groups: Vec<(Arc<Repo>, Vec<PathBuf>)>,
        scoped: bool,
        include_ignored: bool,
    ) -> IdeResult<Vec<FileStatus>> {
        let mut out = Vec::new();
        let mut first_error = None;
        let mut read = 0;
        for (repo, mine) in groups {
            let nested: Vec<&Path> = self
                .repos
                .iter()
                .map(|r| r.root())
                .filter(|r| *r != repo.root() && r.starts_with(repo.root()))
                .collect();
            let backend = repo.as_ref() as &dyn Backend;
            let read_one = if include_ignored {
                repo.status_with_ignored(true)
            } else if scoped {
                backend.status_paths(&mine)
            } else {
                backend.status()
            };
            let status = match read_one {
                Ok(status) => {
                    read += 1;
                    status
                }
                Err(e) => {
                    tracing::warn!("git status of {}: {e}", repo.root().display());
                    first_error.get_or_insert(e);
                    continue;
                }
            };
            out.extend(status.into_iter().filter(|f| {
                let nested_root = matches!(f.unstaged, Some(crate::ChangeKind::Untracked | crate::ChangeKind::Ignored))
                    && nested.iter().any(|n| f.path.0 == *n);
                !nested_root
            }));
        }
        match first_error {
            Some(e) if read == 0 => Err(e),
            _ => Ok(out),
        }
    }
}

/// `project_root` has a repository among its own (searched) child folders.
fn has_direct_child_repo(project_root: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(project_root) else { return false };
    entries.flatten().any(|entry| {
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            return false;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        !name.starts_with('.') && !SKIPPED.contains(&name.as_ref()) && entry.path().join(".git").exists()
    })
}

/// Index of the innermost of `roots` containing `path`. With `strict`, a root equal to
/// `path` counts only when no other root contains it.
fn innermost(roots: &[&Path], path: &Path, strict: bool) -> Option<usize> {
    let best = |strict: bool| {
        roots
            .iter()
            .enumerate()
            .filter(|(_, r)| path.starts_with(r) && !(strict && **r == path))
            .max_by_key(|(_, r)| r.as_os_str().len())
            .map(|(i, _)| i)
    };
    best(strict).or_else(|| best(false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git_init(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        let ok = Command::new("git").args(["init", "-q"]).current_dir(dir).status().is_ok_and(|s| s.success());
        assert!(ok, "git init in {}", dir.display());
    }

    #[test]
    fn finds_nested_repositories_and_routes_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        git_init(&root.join("services/api"));
        git_init(&root.join("web"));
        git_init(&root.join("node_modules/dep"));
        git_init(&root.join(".cache/repo"));
        std::fs::write(root.join("services/api/main.rs"), "fn main() {}").unwrap();
        std::fs::write(root.join("README.md"), "x").unwrap();

        let repos = Repos::discover(&root, &|_| false).unwrap();
        let roots: Vec<&Path> = repos.all().iter().map(|r| r.root()).collect();
        assert_eq!(roots, [root.as_path(), &root.join("services/api"), &root.join("web")]);
        assert_eq!(repos.primary().unwrap().root(), root);
        assert_eq!(repos.for_path(&root.join("services/api/main.rs")).unwrap().root(), root.join("services/api"));
        assert_eq!(repos.for_path(&root.join("services/other.txt")).unwrap().root(), root);
        // A nested root is the enclosing repository's entry (submodule / untracked folder).
        assert_eq!(repos.for_path(&root.join("services/api")).unwrap().root(), root);
        assert_eq!(repos.for_path(&root).unwrap().root(), root);
        assert_eq!(repos.at_root(&root.join("services/api")).unwrap().root(), root.join("services/api"));
        assert!(repos.at_root(&root.join("services")).is_none());

        let status = repos.status().unwrap();
        let paths: Vec<String> =
            status.iter().map(|f| f.path.0.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/")).collect();
        assert!(paths.contains(&"README.md".to_owned()), "{paths:?}");
        assert!(paths.contains(&"services/api/main.rs".to_owned()), "{paths:?}");
        assert!(
            !paths.iter().any(|p| p.trim_end_matches('/') == "web"),
            "nested root is not an untracked folder: {paths:?}"
        );

        let groups = repos.group(&[root.join("README.md"), root.join("services/api/main.rs"), root.join("web/x")]);
        assert_eq!(groups.len(), 3);
        assert_eq!(groups[1].1, [root.join("services/api/main.rs")]);

        let skipped = Repos::discover(&root, &|p| p.ends_with("services")).unwrap();
        assert_eq!(skipped.all().len(), 2);
    }

    #[test]
    fn side_by_side_repositories_without_an_enclosing_one() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        git_init(&root.join("a"));
        git_init(&root.join("b"));
        let repos = Repos::discover(&root, &|_| false).unwrap();
        assert_eq!(repos.all().len(), 2);
        assert_eq!(repos.primary().unwrap().root(), root.join("a"), "the first when none contains the project root");
        assert!(repos.for_path(&root.join("c.txt")).is_none());
    }

    #[test]
    fn multi_repo_folder_inside_outer_repository_ignores_ancestor_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let outer = dunce::canonicalize(tmp.path()).unwrap();
        git_init(&outer);
        let workspace = outer.join("repos");
        git_init(&workspace.join("chb"));
        git_init(&workspace.join("ecs"));

        assert!(Repos::enclosing(&workspace).unwrap().is_empty());
        let repos = Repos::discover(&workspace, &|_| false).unwrap();
        let roots: Vec<&Path> = repos.all().iter().map(|r| r.root()).collect();
        assert_eq!(roots, [&workspace.join("chb"), &workspace.join("ecs")]);
        assert_eq!(repos.primary().unwrap().root(), workspace.join("chb"));

        // A plain folder of the outer repository still belongs to it.
        std::fs::create_dir_all(outer.join("docs")).unwrap();
        let docs = Repos::discover(&outer.join("docs"), &|_| false).unwrap();
        assert_eq!(docs.all().iter().map(|r| r.root()).collect::<Vec<_>>(), [outer.as_path()]);
        assert_eq!(Repos::enclosing(&outer.join("docs")).unwrap().primary().unwrap().root(), outer);
    }

    #[test]
    fn workspace_roots_keep_the_ancestor_rule_per_root() {
        let tmp = tempfile::tempdir().unwrap();
        let outer = dunce::canonicalize(tmp.path()).unwrap();
        git_init(&outer);
        git_init(&outer.join("left/a"));
        git_init(&outer.join("right/b"));
        std::fs::create_dir_all(outer.join("docs")).unwrap();

        // Two folders of repositories: only their repositories.
        let repos = Repos::discover_roots(&[outer.join("left"), outer.join("right")], &|_| false).unwrap();
        let roots: Vec<&Path> = repos.all().iter().map(|r| r.root()).collect();
        assert_eq!(roots, [&outer.join("left/a"), &outer.join("right/b")]);

        // A plain folder of the outer repository next to them adds the outer one, once.
        let roots =
            Repos::discover_roots(&[outer.join("left"), outer.join("docs"), outer.join("docs")], &|_| false).unwrap();
        let roots: Vec<&Path> = roots.all().iter().map(|r| r.root()).collect();
        assert_eq!(roots, [outer.as_path(), &outer.join("left/a")]);
    }

    #[test]
    fn ignored_status_lists_a_nested_repository_once_and_its_ignored_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        git_init(&root.join("child"));
        // The outer repository ignores the nested one's folder and its own logs.
        std::fs::write(root.join(".gitignore"), "child/\n*.log\n").unwrap();
        std::fs::write(root.join("build.log"), "x").unwrap();
        std::fs::write(root.join("child/.gitignore"), "*.tmp\n").unwrap();
        std::fs::write(root.join("child/cache.tmp"), "x").unwrap();
        std::fs::write(root.join("child/main.rs"), "fn main() {}").unwrap();

        let repos = Repos::discover(&root, &|_| false).unwrap();
        let rel = |f: &FileStatus| f.path.0.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
        let ignored = |list: &[FileStatus]| -> Vec<String> {
            list.iter().filter(|f| f.unstaged == Some(crate::ChangeKind::Ignored)).map(rel).collect()
        };

        let with = repos.status_with_ignored(true).unwrap();
        let ignored_with = ignored(&with);
        assert!(ignored_with.contains(&"build.log".to_owned()), "{ignored_with:?}");
        assert!(ignored_with.contains(&"child/cache.tmp".to_owned()), "{ignored_with:?}");
        assert!(
            !ignored_with.iter().any(|p| p.trim_end_matches('/') == "child"),
            "the nested root is listed by its own repository, not as ignored: {ignored_with:?}"
        );
        assert!(with.iter().any(|f| rel(f) == "child/main.rs"), "the nested repository's own changes stay");

        // The plain status never reports ignored entries.
        assert!(ignored(&repos.status().unwrap()).is_empty());
    }
}
