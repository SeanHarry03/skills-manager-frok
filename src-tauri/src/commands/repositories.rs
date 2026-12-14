//! A collection is persisted through the existing backup-aware source metadata.
//! Every leaf remains a normal deployment, preset and alias target.
use super::{agency, skills};
use crate::core::{
    central_repo, content_hash,
    error::AppError,
    git_fetcher, installer, path_guard,
    repo_lock::RepoLock,
    skill_metadata,
    skill_store::{SkillRecord, SkillStore},
    sync_metadata,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::State;

const REPOSITORY: &str = "repository";

#[derive(Serialize, Debug)]
pub struct Change {
    path: String,
    status: &'static str,
}

struct Entry {
    key: String,
    selection_key: String,
    source: PathBuf,
    relative: PathBuf,
    name: String,
    is_role: bool,
}

fn entries(checkout: &Path, url: &str, scope: Option<&str>) -> Result<Vec<Entry>, AppError> {
    let root = skills::resolve_skill_dir(checkout, scope, None)?;
    if agency::is_agency(url) {
        return agency::discover(&root, checkout)?
            .into_iter()
            .map(|role| {
                let source = checkout.join(&role.rel_path);
                let relative = PathBuf::from(&role.rel_path).with_extension("");
                let name = leaf_name(&relative)?;
                Ok(Entry {
                    selection_key: role.rel_path.clone(),
                    key: role.rel_path,
                    source,
                    relative,
                    name,
                    is_role: true,
                })
            })
            .collect();
    }

    let mut result = Vec::new();
    for source in skills::collect_git_skill_dirs(&root) {
        if !path_guard::is_path_safe(checkout, &source) {
            return Err(AppError::invalid_input("Skill escapes checkout"));
        }
        let metadata = skill_metadata::parse_skill_md(&source);
        let selection_key = skills::skill_rel_key(&root, &source);
        let fallback = if source == checkout {
            leaf_name(Path::new(
                url.trim_end_matches('/').trim_end_matches(".git"),
            ))?
        } else {
            leaf_name(&source)?
        };
        let mut key = selection_key.clone();
        let name = metadata
            .name
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(fallback);
        if source == root {
            key = skill_metadata::sanitize_skill_name(&name)
                .ok_or_else(|| AppError::invalid_input("Missing skill name"))?;
        }
        let relative = PathBuf::from(&key);
        result.push(Entry {
            key,
            selection_key,
            source,
            relative,
            name,
            is_role: false,
        });
    }
    Ok(result)
}

fn leaf_name(path: &Path) -> Result<String, AppError> {
    path.file_name()
        .and_then(|part| part.to_str())
        .filter(|name| skill_metadata::is_portable_dir_name(name))
        .map(str::to_owned)
        .ok_or_else(|| AppError::invalid_input("Invalid skill directory"))
}

fn repository_folder(url: &str) -> String {
    let name = url
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .rsplit('/')
        .next()
        .unwrap_or("git");
    let label = skill_metadata::sanitize_skill_name(name).unwrap_or_else(|| "git".into());
    let hash = hex::encode(Sha256::digest(url.as_bytes()));
    format!(
        "{}-{}",
        label.chars().take(48).collect::<String>(),
        &hash[..10]
    )
}

// Reject traversal, link ancestors and accidental nesting inside another installed skill.
fn destination(root: &Path, relative: &Path) -> Result<PathBuf, AppError> {
    if relative
        .components()
        .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return Err(AppError::invalid_input("Expected a relative skill path"));
    }
    let mut path = root.to_owned();
    for component in relative.iter() {
        let name = component.to_str().unwrap_or_default();
        if !skill_metadata::is_portable_dir_name(name)
            || name.starts_with('.')
            || skill_metadata::is_valid_skill_dir(&path)
        {
            return Err(AppError::invalid_input(format!(
                "Invalid library path: {}",
                relative.display()
            )));
        }
        path.push(component);
        if path.is_symlink() {
            return Err(AppError::invalid_input("Unexpected link in library"));
        }
    }

    if !path_guard::is_path_safe(root, &path) || path == root {
        return Err(AppError::invalid_input("Path escapes library"));
    }
    Ok(path)
}

fn record(destination: &Path, name: String, staged: &Path) -> Result<SkillRecord, AppError> {
    let timestamp = chrono::Utc::now().timestamp_millis();
    Ok(SkillRecord {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        description: skill_metadata::parse_skill_md(staged).description,
        source_type: "import".into(),
        source_ref: None,
        source_ref_resolved: None,
        source_subpath: None,
        source_branch: None,
        source_revision: None,
        remote_revision: None,
        central_path: destination.to_string_lossy().into_owned(),
        content_hash: Some(content_hash::hash_directory(staged).map_err(AppError::io)?),
        enabled: true,
        created_at: timestamp,
        updated_at: timestamp,
        status: "ok".into(),
        update_status: "unknown".into(),
        last_checked_at: None,
        last_check_error: None,
    })
}

struct Pending {
    staged: PathBuf,
    before: Option<SkillRecord>,
    after: SkillRecord,
}

fn install_one(store: &SkillStore, item: &Pending, backup: &Path) -> Result<(), AppError> {
    let target = Path::new(&item.after.central_path);
    if let Some(previous) = &item.before {
        let actual = content_hash::hash_directory(target).map_err(AppError::io)?;
        if previous.content_hash.as_ref() != Some(&actual) {
            return Err(AppError::invalid_input(format!(
                "Local conflict: {}",
                previous.name
            )));
        }
        fs::rename(target, backup).map_err(AppError::io)?;
    } else if target.try_exists().map_err(AppError::io)? {
        return Err(AppError::invalid_input(format!(
            "Already exists: {}",
            target.display()
        )));
    }

    fs::create_dir_all(target.parent().unwrap()).map_err(AppError::io)?;
    fs::rename(&item.staged, target).map_err(AppError::io)?;
    store.upsert_skill(&item.after).map_err(AppError::db)?;
    if item.before.is_some() {
        skills::resync_copy_targets(store, &item.after.id)?;
    }
    Ok(())
}

fn rollback_one(store: &SkillStore, item: &Pending, backup: &Path) -> Result<(), AppError> {
    let target = Path::new(&item.after.central_path);
    if !item.staged.exists() {
        fs::rename(target, &item.staged).map_err(AppError::io)?;
    }
    if let Some(previous) = &item.before {
        if backup.exists() {
            fs::rename(backup, target).map_err(AppError::io)?;
            store.upsert_skill(previous).map_err(AppError::db)?;
            skills::resync_copy_targets(store, &previous.id)?;
        }
    } else {
        store.delete_skill(&item.after.id).map_err(AppError::db)?;
    }
    Ok(())
}

fn publish(
    store: &SkillStore,
    staging: tempfile::TempDir,
    pending: &[Pending],
) -> Result<(), AppError> {
    if pending.is_empty() {
        return Ok(());
    }

    let mut attempted = 0;
    let backup = |index: usize| staging.path().join(format!("backup-{index}"));
    let outcome = (|| {
        for (index, item) in pending.iter().enumerate() {
            attempted += 1;
            install_one(store, item, &backup(index))?;
        }
        sync_metadata::write_all_from_db_unlocked(store).map_err(AppError::db)?;
        let imported = pending
            .iter()
            .map(|item| &item.after)
            .filter(|skill| skill.source_type == REPOSITORY);
        store.save_repository_hashes(imported).map_err(AppError::db)
    })();
    if let Err(error) = outcome {
        let mut failures = Vec::new();
        for index in (0..attempted).rev() {
            if let Err(failure) = rollback_one(store, &pending[index], &backup(index)) {
                failures.push(failure.to_string());
            }
        }
        if let Err(failure) = sync_metadata::write_all_from_db_unlocked(store) {
            failures.push(failure.to_string());
        }
        if !failures.is_empty() {
            let retained = staging.keep();
            return Err(AppError::io(format!(
                "{error}; recovery files: {} ({})",
                retained.display(),
                failures.join(", ")
            )));
        }
        return Err(error);
    }
    Ok(())
}

fn staged_dir(root: &Path) -> Result<tempfile::TempDir, AppError> {
    fs::create_dir_all(root).map_err(AppError::io)?;
    tempfile::Builder::new()
        .prefix(".repository-")
        .tempdir_in(root)
        .map_err(AppError::io)
}

/// No policy parameter on a routine refresh: keep the user's explicit choice.
/// Only the generated policy of an existing managed role can opt back in.
fn materialize(
    entry: &Entry,
    staged: &Path,
    target: &Path,
    allow_implicit: Option<bool>,
) -> Result<(), AppError> {
    if !entry.is_role {
        installer::install_skill_dir_to_destination(&entry.source, &entry.name, staged)
            .map_err(AppError::io)?;
        return Ok(());
    }

    agency::convert(&entry.source, staged, &entry.name)?;
    const OPT_IN: &str = "policy:\n  allow_implicit_invocation: true\n";
    let enabled = allow_implicit.unwrap_or_else(|| {
        let policy = target.join("agents/openai.yaml");
        path_guard::is_path_safe(target, &policy)
            && fs::read_to_string(policy).is_ok_and(|value| value.replace("\r\n", "\n") == OPT_IN)
    });
    if enabled {
        fs::write(staged.join("agents/openai.yaml"), OPT_IN).map_err(AppError::io)?;
    }
    Ok(())
}

fn change_status(
    store: &SkillStore,
    target: &Path,
    previous: Option<&SkillRecord>,
    after: &mut SkillRecord,
    baselines: &HashMap<String, String>,
) -> Result<&'static str, AppError> {
    let Some(old) = previous else {
        let occupied = target.try_exists().map_err(AppError::io)?
            || store
                .get_skill_by_central_path(&after.central_path)
                .map_err(AppError::db)?
                .is_some();
        return Ok(if occupied { "conflict" } else { "added" });
    };

    after.id = old.id.clone();
    after.created_at = old.created_at;
    after.enabled = old.enabled;
    let current = content_hash::hash_directory(target).ok();

    if Path::new(&old.central_path) != target || current.is_none() || current != old.content_hash {
        return Ok("conflict");
    }
    if current == after.content_hash {
        return Ok("unchanged");
    }
    if baselines.get(&old.id) != current.as_ref() {
        return Ok("conflict");
    }
    Ok("updated")
}

fn process(
    store: &SkillStore,
    checkout: &Path,
    url: &str,
    selection: Option<&[String]>,
    standalone: bool,
    apply: bool,
    allow_implicit: Option<bool>,
) -> Result<Vec<Change>, AppError> {
    git_fetcher::validate_git_url(url).map_err(AppError::git)?;
    let parsed = git_fetcher::parse_git_source_resolved(url, store.proxy_url().as_deref());
    let revision = git_fetcher::get_head_revision(checkout).map_err(AppError::git)?;
    let candidates = entries(checkout, &parsed.clone_url, parsed.subpath.as_deref())?;
    // Canonicalize equivalent GitHub root locators without merging explicit branches or subpaths.
    let url = if parsed.branch.is_none() && parsed.subpath.is_none() {
        parsed
            .clone_url
            .trim_end_matches('/')
            .trim_end_matches(".git")
    } else {
        url
    };
    let _lock = RepoLock::acquire_foreground("repository import").map_err(AppError::db)?;
    let library = central_repo::skills_dir();
    let staging = staged_dir(&library)?;
    let folder = repository_folder(url);
    let mut pending = Vec::new();
    let mut changes = Vec::new();
    let mut seen = HashSet::new();
    let mut existing = HashMap::new();
    let mut restored = Vec::new();
    let baselines = store.repository_hashes().map_err(AppError::db)?;

    for skill in store.get_all_skills().map_err(AppError::db)? {
        if !standalone
            && skill.source_type == REPOSITORY
            && skill.source_ref.as_deref() == Some(url)
        {
            existing.insert(skill.source_subpath.clone().unwrap_or_default(), skill);
        }
    }

    for (index, entry) in candidates.into_iter().enumerate() {
        let previous = existing.remove(&entry.key);
        if selection.is_some_and(|keys| !keys.contains(&entry.selection_key)) {
            continue;
        }
        let relative = if standalone {
            PathBuf::from(leaf_name(&entry.relative)?)
        } else {
            Path::new(&folder).join(&entry.relative)
        };
        let target = destination(&library, &relative)?;
        if !seen.insert(sync_metadata::path_key(&target.to_string_lossy())) {
            return Err(AppError::invalid_input(format!(
                "Duplicate skill path: {}",
                entry.key
            )));
        }

        let staged = staging.path().join(format!("skill-{index}"));
        let policy = if previous.is_none() {
            Some(allow_implicit.unwrap_or(false))
        } else {
            allow_implicit
        };
        materialize(&entry, &staged, &target, policy)?;

        let mut after = record(&target, entry.name, &staged)?;
        if !standalone {
            after.source_type = REPOSITORY.into();
            after.source_ref = Some(url.to_owned());
            after.source_ref_resolved = Some(parsed.clone_url.clone());
            after.source_subpath = Some(entry.key.clone());
            after.source_branch = parsed.branch.clone();
            after.source_revision = Some(revision.clone());
            after.remote_revision = Some(revision.clone());
            after.update_status = "up_to_date".into();
        }

        let status = change_status(store, &target, previous.as_ref(), &mut after, &baselines)?;
        if status == "unchanged" && !baselines.contains_key(&after.id) {
            restored.push(after.clone());
        }

        changes.push(Change {
            path: entry.key,
            status,
        });
        if matches!(status, "added" | "updated") {
            pending.push(Pending {
                staged,
                before: previous,
                after,
            });
        }
    }
    for path in existing.into_keys() {
        changes.push(Change {
            path,
            status: "removed",
        });
    }
    if apply {
        if !restored.is_empty() {
            store
                .save_repository_hashes(restored.iter())
                .map_err(AppError::db)?;
        }
        publish(store, staging, &pending)?;
    }
    Ok(changes)
}

#[tauri::command]
pub async fn import_repository(
    store: State<'_, Arc<SkillStore>>,
    repo_url: String,
    temp_dir: String,
    selected: Option<Vec<String>>,
    standalone: bool,
    apply: bool,
    allow_implicit: Option<bool>,
) -> Result<Vec<Change>, AppError> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let checkout = skills::validate_clone_temp_path(&temp_dir)?;
        process(
            &store,
            &checkout,
            &repo_url,
            selected.as_deref(),
            standalone,
            apply,
            allow_implicit,
        )
    })
    .await?
}

/// Only remove now-empty containers below the library root. Never follow links.
pub(super) fn prune_empty_parents(leaf: &Path) {
    let root = central_repo::skills_dir();
    for parent in leaf.ancestors().skip(1) {
        if parent == root || !parent.starts_with(&root) || parent.is_symlink() {
            break;
        }
        if !path_guard::is_path_safe(&root, parent) || fs::remove_dir(parent).is_err() {
            break;
        }
    }
}

fn independent_copy(store: &SkillStore, skill_id: &str) -> Result<String, AppError> {
    let _lock = RepoLock::acquire_foreground("independent copy").map_err(AppError::db)?;
    let skill = store
        .get_skill_by_id(skill_id)
        .map_err(AppError::db)?
        .ok_or_else(|| AppError::not_found("Skill not found"))?;
    let source = skills::library_dir(&skill.central_path)?;
    let library = central_repo::skills_dir();
    let staging = staged_dir(&library)?;
    let staged = staging.path().join("copy");
    let stem = leaf_name(&source)?;
    let mut name = format!("{stem}-copy");
    let mut number = 1;
    while library.join(&name).try_exists().map_err(AppError::io)? {
        number += 1;
        name = format!("{stem}-copy-{number}");
    }

    let target = destination(&library, Path::new(&name))?;
    installer::install_skill_dir_to_destination(&source, &name, &staged).map_err(AppError::io)?;
    let document = if staged.join("SKILL.md").is_file() {
        staged.join("SKILL.md")
    } else {
        staged.join("skill.md")
    };
    let text = fs::read_to_string(&document)
        .map_err(AppError::io)?
        .replace("\r\n", "\n");
    if let Some((header, body)) = text
        .trim_start_matches('\u{feff}')
        .strip_prefix("---\n")
        .and_then(|text| text.split_once("\n---\n"))
    {
        let mut metadata: serde_yaml::Mapping =
            serde_yaml::from_str(header).map_err(AppError::io)?;
        metadata.insert("name".into(), name.clone().into());
        let yaml = serde_yaml::to_string(&metadata).map_err(AppError::io)?;
        fs::write(document, format!("---\n{yaml}---\n{body}")).map_err(AppError::io)?;
    }

    let after = record(&target, name.clone(), &staged)?;
    publish(
        store,
        staging,
        &[Pending {
            staged,
            before: None,
            after,
        }],
    )?;
    Ok(name)
}

#[tauri::command]
pub async fn copy_independent_skill(
    store: State<'_, Arc<SkillStore>>,
    skill_id: String,
) -> Result<String, AppError> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || independent_copy(&store, &skill_id)).await?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            central_repo::set_test_base_dir_override(None);
        }
    }

    #[test]
    fn folder_import_copy_update_and_conflicts() {
        let _lock = central_repo::test_base_dir_lock();
        let temp = tempfile::tempdir().unwrap();
        central_repo::set_test_base_dir_override(Some(temp.path().to_owned()));
        let _reset = Reset;
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        let checkout = temp.path().join("checkout");
        let repository = git2::Repository::init(&checkout).unwrap();
        let author = git2::Signature::now("Test", "test@example.org").unwrap();
        let empty = repository.treebuilder(None).unwrap().write().unwrap();
        let tree = repository.find_tree(empty).unwrap();
        repository
            .commit(Some("HEAD"), &author, &author, "fixture", &tree, &[])
            .unwrap();
        let url = "https://github.com/jnMetaCode/agency-agents-zh";
        let dir = checkout.join("game-development/unity");
        fs::create_dir_all(&dir).unwrap();
        let upstream = dir.join("economy.md");
        let write = |body: &str| {
            fs::write(
                &upstream,
                format!("---\nname: 经济\ndescription: test\n---\n{body}"),
            )
            .unwrap()
        };
        let import = |apply| process(&store, &checkout, url, None, false, apply, None).unwrap();
        write("original");
        assert_eq!(import(false)[0].status, "added");
        assert!(store.get_all_skills().unwrap().is_empty());
        assert_eq!(import(true)[0].status, "added");
        assert_eq!(import(true)[0].status, "unchanged");

        let skill = store.get_all_skills().unwrap().pop().unwrap();
        assert!(store.get_all_targets().unwrap().is_empty());
        assert!(Path::new(&skill.central_path).ends_with("game-development/unity/economy"));
        let name = independent_copy(&store, &skill.id).unwrap();
        assert_eq!(name, "economy-copy");
        let copy = central_repo::skills_dir().join(name);
        assert_eq!(
            skill_metadata::parse_skill_md(&copy).name.as_deref(),
            Some("economy-copy")
        );

        process(&store, &checkout, url, None, false, true, Some(true)).unwrap();
        write("updated");
        assert_eq!(import(true)[0].status, "updated");
        let policy = Path::new(&skill.central_path).join("agents/openai.yaml");
        assert!(fs::read_to_string(policy)
            .unwrap()
            .contains("allow_implicit_invocation: true"));
        let installed = Path::new(&skill.central_path).join("SKILL.md");
        assert!(fs::read_to_string(&installed).unwrap().ends_with("updated"));
        assert!(fs::read_to_string(copy.join("SKILL.md"))
            .unwrap()
            .ends_with("original"));
        fs::write(&installed, "local edit").unwrap();
        sync_metadata::reindex_from_metadata(&store).unwrap();
        write("another update");
        assert_eq!(import(true)[0].status, "conflict");
        assert_eq!(fs::read_to_string(&installed).unwrap(), "local edit");
        fs::remove_file(upstream).unwrap();
        assert_eq!(import(true)[0].status, "removed");
        assert_eq!(store.get_all_skills().unwrap().len(), 2);

        let result = skills::delete_managed_skills_by_ids(&store, &[skill.id]).unwrap();
        assert_eq!(result.deleted, 1);
        assert!(copy.join("SKILL.md").is_file());
        assert!(!central_repo::skills_dir()
            .join(repository_folder(url))
            .exists());
    }

    #[test]
    fn nested_standard_skills_preserve_paths_and_selection() {
        let checkout = tempfile::tempdir().unwrap();
        for area in ["engineering", "design"] {
            let path = checkout.path().join("skills").join(area).join("review");
            fs::create_dir_all(&path).unwrap();
            fs::write(
                path.join("SKILL.md"),
                "---\nname: review\ndescription: Review\n---\n",
            )
            .unwrap();
        }

        let items = entries(checkout.path(), "https://github.com/org/toolkit", None).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].key, "design/review");
        assert_eq!(items[1].key, "engineering/review");
    }

    #[test]
    fn failed_batch_restores_previous_files_and_records() {
        let _lock = central_repo::test_base_dir_lock();
        let temp = tempfile::tempdir().unwrap();
        central_repo::set_test_base_dir_override(Some(temp.path().to_owned()));
        let _reset = Reset;
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        let root = central_repo::skills_dir();
        let staging = staged_dir(&root).unwrap();
        let mut pending = Vec::new();

        for name in ["one", "two"] {
            let staged = staging.path().join(name);
            fs::create_dir_all(&staged).unwrap();
            fs::write(staged.join("SKILL.md"), "new").unwrap();
            let after = record(&root.join(name), name.to_string(), &staged).unwrap();
            pending.push(Pending {
                staged,
                before: None,
                after,
            });
        }
        fs::create_dir(root.join("two")).unwrap();
        fs::write(root.join("two/keep"), "existing").unwrap();
        assert!(publish(&store, staging, &pending).is_err());
        assert!(!root.join("one").exists());
        assert_eq!(
            fs::read_to_string(root.join("two/keep")).unwrap(),
            "existing"
        );
        assert!(store.get_all_skills().unwrap().is_empty());
    }

    #[test]
    #[ignore = "downloads the public upstream repository into an isolated test directory"]
    fn upstream_agency_library() {
        let _lock = central_repo::test_base_dir_lock();
        let temp = tempfile::tempdir().unwrap();
        central_repo::set_test_base_dir_override(Some(temp.path().to_owned()));
        let _reset = Reset;
        let store = SkillStore::new(&temp.path().join("test.db")).unwrap();
        let url = "https://github.com/jnMetaCode/agency-agents-zh";
        let checkout = temp.path().join("upstream");
        let status = std::process::Command::new("git")
            .args(["clone", "--depth=1", "--branch", "main", url])
            .arg(&checkout)
            .status()
            .unwrap();
        assert!(status.success());
        let imported = process(&store, &checkout, url, None, false, true, None).unwrap();
        assert!(imported.iter().all(|change| change.status == "added"));
        assert!(imported
            .iter()
            .any(|change| change.path == "game-development/economy-designer.md"));
        let departments: HashSet<_> = imported
            .iter()
            .map(|item| item.path.split('/').next().unwrap())
            .collect();
        sync_metadata::reindex_from_metadata(&store).unwrap();
        let skills = store.get_all_skills().unwrap();
        assert_eq!(skills.len(), imported.len());
        assert!(store.get_all_targets().unwrap().is_empty());
        for skill in &skills {
            let path = Path::new(&skill.central_path);
            let metadata = skill_metadata::parse_skill_md(path);
            assert!(metadata.name.is_some() && metadata.description.is_some());
            assert!(fs::read_to_string(path.join("agents/openai.yaml"))
                .unwrap()
                .contains("allow_implicit_invocation: false"));
        }
        println!(
            "{} roles, {} departments, {} targets, commit {}",
            skills.len(),
            departments.len(),
            store.get_all_targets().unwrap().len(),
            git_fetcher::get_head_revision(&checkout).unwrap()
        );
    }

    #[test]
    fn traversal_and_colliding_repositories() {
        let temp = tempfile::tempdir().unwrap();
        assert!(destination(temp.path(), Path::new("../escape")).is_err());
        assert_ne!(repository_folder("org/a"), repository_folder("other/a"));
    }
}
