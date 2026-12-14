//! Per-agent pins. Legacy exclusive selections are retired without touching skill files.
use super::{
    error::AppError,
    repo_lock::RepoLock,
    scenario_service::ownership_key,
    skill_store::{SkillStore, SkillTargetRecord},
    sync_engine::{self, TargetState},
    tool_adapters,
};
use anyhow::{ensure, Context, Result};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::State;
type Ids = BTreeSet<String>;

#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
struct Policy {
    pins: Ids,
}

#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
pub struct Status {
    #[serde(flatten)]
    policy: Policy,
    installed: Ids,
    records: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Action {
    Pins,
    Restore,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Request {
    tool: String,
    action: Action,
    pins: Option<Ids>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct Plan {
    request: Request,
    before: Status,
    next: Policy,
    add: Ids,
    keep: Ids,
    root: PathBuf,
}

/// Preserve the deployed set when the startup preset starts applying again.
/// Only absent members of that preset need their existing startup toggle turned off.
pub fn retire_legacy_selections(store: &SkillStore, active: &str) -> Result<(), AppError> {
    let tools = {
        let conn = store.conn.lock().unwrap();
        let mut query = conn.prepare("SELECT tool FROM exclusive_preset_state").map_err(AppError::db)?;
        let rows = query.query_map([], |row| row.get::<_, String>(0)).map_err(AppError::db)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(AppError::db)?
    };
    if tools.is_empty() {
        return Ok(());
    }

    let members = store.get_skill_ids_for_scenario(active).map_err(AppError::db)?;
    let targets = store.get_all_targets().map_err(AppError::db)?;
    for tool in tools {
        let pins = policy(store, &tool).map_err(AppError::db)?.pins;
        let missing: Vec<_> = members.iter().filter(|id| {
            !pins.contains(*id) && !targets.iter().any(|row| row.tool == tool && &row.skill_id == *id)
        }).cloned().collect();

        super::scenario_service::set_active_preset_tool_toggles(
            store, &missing, std::slice::from_ref(&tool), false,
        )?;
        store.conn.lock().unwrap().execute(
            "DELETE FROM exclusive_preset_state WHERE tool=?", [&tool],
        ).map_err(AppError::db)?;
    }
    Ok(())
}

fn policy(store: &SkillStore, tool: &str) -> Result<Policy> {
    let conn = store.conn.lock().unwrap();
    let mut state = Policy::default();
    let mut query = conn.prepare("SELECT skill_id FROM pinned_skills WHERE tool=?")?;
    state.pins = query
        .query_map([tool], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(state)
}

pub fn protected(store: &SkillStore, tool: &str, id: &str) -> bool {
    policy(store, tool)
        .map(|p| p.pins.contains(id))
        .unwrap_or(true)
}

pub fn check_remove(store: &SkillStore, tool: &str, id: &str) -> Result<(), AppError> {
    if protected(store, tool, id) {
        return Err(AppError::invalid_input(format!(
            "{tool} · 该技能已设为常驻，请先取消常驻"
        )));
    }
    Ok(())
}

pub fn require_unpinned(store: &SkillStore, id: &str) -> Result<()> {
    let count: i64 = store.conn.lock().unwrap().query_row(
        "SELECT COUNT(*) FROM pinned_skills WHERE skill_id=?",
        [id],
        |r| r.get(0),
    )?;
    ensure!(count == 0, "请先取消该技能在所有 Agent 的常驻设置");
    Ok(())
}

fn status(store: &SkillStore, tool: &str) -> Result<Status> {
    let mut result = Status {
        policy: policy(store, tool)?,
        ..Default::default()
    };
    for target in store
        .get_all_targets()?
        .into_iter()
        .filter(|t| t.tool == tool)
    {
        if Path::new(&target.target_path).join("SKILL.md").is_file() {
            result.installed.insert(target.skill_id.clone());
        }
        result
            .records
            .insert(target.skill_id.clone(), serde_json::to_string(&target)?);
    }
    Ok(result)
}

/// Include ignored and hidden files. A content stamp alone cannot prove an editable copy is disposable.
fn identical(source: &Path, target: &Path) -> Result<bool> {
    let mut expected = 0;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() && entry.file_name() == ".git" {
            continue;
        }
        expected += 1;
        let dest = target.join(entry.file_name());
        let actual = dest.symlink_metadata()?;
        if kind.is_dir() && actual.is_dir() && !actual.file_type().is_symlink() {
            if !identical(&entry.path(), &dest)? {
                return Ok(false);
            }
        } else if !kind.is_file()
            || !actual.is_file()
            || std::fs::read(entry.path())? != std::fs::read(dest)?
        {
            return Ok(false);
        }
    }
    Ok(expected
        == std::fs::read_dir(target)?
            .collect::<std::io::Result<Vec<_>>>()?
            .len())
}

fn verify_owned(source: &Path, path: &Path, row: &SkillTargetRecord) -> Result<TargetState> {
    sync_engine::ensure_dst_not_inside_src(source, path)?;
    let kind = sync_engine::classify_target(path, Some(source))?;
    let matches = match (row.mode.as_str(), kind) {
        ("symlink", TargetState::LinkToSource) => true,
        ("copy", TargetState::RealDir) => identical(source, path)?,
        _ => false,
    };
    ensure!(matches, "部署已修改或归属不符，已保留 {}", path.display());
    Ok(kind)
}

fn resolve_root(store: &SkillStore, tool: &str) -> Result<PathBuf> {
    let tools = tool_adapters::enabled_installed_adapters(store);
    let root = tools
        .iter()
        .find(|a| a.key == tool)
        .context("目标 Agent 未启用或未安装")?
        .skills_dir();
    let canonical = |p: PathBuf| p.canonicalize().unwrap_or(p);
    let resolved = canonical(root.clone());
    for other in tools.iter().filter(|a| a.key != tool) {
        ensure!(
            canonical(other.skills_dir()) != resolved,
            "{} 与 {} 共用技能目录，无法单独管理常驻技能",
            tool,
            other.key
        );
    }
    Ok(root)
}

struct Change {
    id: String,
    source: PathBuf,
    target: PathBuf,
    previous: Option<SkillTargetRecord>,
    hash: Option<String>,
}

fn inspect(store: &SkillStore, plan: &Plan, id: &str) -> Result<Change> {
    let skill = store.get_skill_by_id(id)?.context("技能已不在库中")?;
    let source = PathBuf::from(skill.central_path);
    ensure!(
        source.join("SKILL.md").is_file(),
        "源技能无效 {}",
        source.display()
    );
    let tool = &plan.request.tool;
    let all = store.get_all_targets()?;
    let row = all
        .iter()
        .find(|t| t.tool == *tool && t.skill_id == id)
        .cloned();
    let target = row
        .as_ref()
        .map(|t| PathBuf::from(&t.target_path))
        .unwrap_or_else(|| {
            plan.root
                .join(sync_engine::target_dir_name(&source, &skill.name))
        });
    ensure!(
        target.parent() == Some(plan.root.as_path())
            && target
                .file_name()
                .is_some_and(|name| !name.to_string_lossy().starts_with('.')),
        "部署路径不在安全范围内 {}",
        target.display()
    );

    let mut memo = HashMap::new();
    let key = ownership_key(&target, &mut memo);
    ensure!(
        !all.iter().any(|t| (t.tool != *tool || t.skill_id != id)
            && ownership_key(Path::new(&t.target_path), &mut memo) == key),
        "其他部署正在使用 {}",
        target.display()
    );
    ensure!(
        sync_engine::classify_target(&target, Some(&source))? == TargetState::Absent,
        "已有外部文件或损坏的部署，已保留 {}",
        target.display()
    );
    sync_engine::ensure_dst_not_inside_src(&source, &target)?;
    Ok(Change {
        id: id.into(),
        source,
        target,
        previous: row,
        hash: skill.content_hash,
    })
}

fn plan(store: &SkillStore, request: Request) -> Result<Plan> {
    let root = resolve_root(store, &request.tool)?;
    let before = status(store, &request.tool)?;
    let pins = match request.action {
        Action::Pins => request.pins.clone().context("缺少常驻技能列表")?,
        Action::Restore => before.policy.pins.clone(),
    };
    let next = Policy { pins };
    let add = next.pins.difference(&before.installed).cloned().collect();
    // Unpinning releases protection, but never uninstalls an existing deployment.
    let keep = before.installed.clone();
    let result = Plan {
        request,
        before,
        next,
        add,
        keep,
        root,
    };
    let mut paths = BTreeSet::new();
    for id in &result.add {
        let change = inspect(store, &result, id)?;
        ensure!(paths.insert(change.target), "存在同名部署，无法安全启用");
    }
    Ok(result)
}

fn install(
    store: &SkillStore,
    tool: &str,
    change: &Change,
) -> Result<SkillTargetRecord> {
    let configured = store.get_setting("sync_mode")?;
    let mode = sync_engine::sync_mode_for_tool(tool, configured.as_deref());
    let actual = sync_engine::sync_skill(
        &change.source,
        &change.target,
        mode,
        sync_engine::ReplacePolicy::NoClobber,
    )?;
    let row = SkillTargetRecord {
        id: uuid::Uuid::new_v4().to_string(),
        skill_id: change.id.clone(),
        tool: tool.into(),
        target_path: change.target.to_string_lossy().into(),
        mode: actual.as_str().into(),
        status: "ok".into(),
        synced_at: Some(chrono::Utc::now().timestamp_millis()),
        last_error: None,
        source_hash: change.hash.clone(),
    };
    if let Err(error) = store.insert_target(&row) {
        let kind = verify_owned(&change.source, &change.target, &row)?;
        sync_engine::remove_classified_target(&change.target, kind)?;
        return Err(error);
    }
    Ok(row)
}

fn revert(store: &SkillStore, tool: &str, change: Change, row: SkillTargetRecord) -> Result<()> {
    let kind = verify_owned(&change.source, &change.target, &row)?;
    sync_engine::remove_classified_target(&change.target, kind)?;
    store.delete_target(&change.id, tool)?;
    if let Some(previous) = change.previous {
        store.insert_target(&previous)?;
    }
    Ok(())
}

fn save(store: &SkillStore, plan: &Plan) -> Result<()> {
    let mut conn = store.conn.lock().unwrap();
    let tx = conn.transaction()?;
    let tool = &plan.request.tool;
    let timestamp = chrono::Utc::now().timestamp_millis();
    for id in plan.before.policy.pins.difference(&plan.next.pins) {
        tx.execute(
            "DELETE FROM pinned_skills WHERE tool=? AND skill_id=?",
            params![tool, id],
        )?;
    }
    for id in plan.next.pins.difference(&plan.before.policy.pins) {
        tx.execute(
            "INSERT INTO pinned_skills VALUES(?,?,?)",
            params![tool, id, timestamp],
        )?;
    }

    tx.commit()?;
    Ok(())
}

fn execute(store: &SkillStore, plan: &Plan, completed: &mut Vec<(Change, SkillTargetRecord)>) -> Result<()> {
    let tool = &plan.request.tool;
    for id in &plan.add {
        let change = inspect(store, plan, id)?;
        let row = install(store, tool, &change)?;
        completed.push((change, row));
    }

    let after = status(store, tool)?;
    ensure!(
        after.installed == plan.keep.union(&plan.add).cloned().collect(),
        "部署状态已变化，请重新预览"
    );
    save(store, plan)
}

fn apply(store: &SkillStore, preview: &Plan) -> Result<()> {
    let tool = &preview.request.tool;
    ensure!(
        plan(store, preview.request.clone())? == *preview,
        "预览已过期，请重新确认"
    );
    let mut completed = Vec::new();
    if let Err(error) = execute(store, preview, &mut completed) {
        let mut problems = Vec::new();
        for (change, row) in completed.into_iter().rev() {
            if let Err(reason) = revert(store, tool, change, row) {
                problems.push(reason.to_string());
            }
        }
        if !problems.is_empty() {
            anyhow::bail!("{error} · 未完全恢复 {}", problems.join(", "));
        }
        return Err(error);
    }
    Ok(())
}

/// Startup is additive. A stray file or a missing preset must never cause automatic deletion.
pub fn restore(store: &SkillStore, tool: &str) -> Result<()> {
    let state = policy(store, tool)?;
    if state.pins.is_empty() {
        return Ok(());
    }
    let _lock = RepoLock::acquire_foreground("restore deployment policy")?;
    let request = Request {
        tool: tool.into(),
        action: Action::Restore,
        pins: None,
    };
    let preview = plan(store, request)?;
    if !preview.add.is_empty() {
        apply(store, &preview)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn deployment_status(
    store: State<'_, Arc<SkillStore>>,
    tool: String,
) -> Result<Status, AppError> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || status(&store, &tool).map_err(AppError::db))
        .await?
}

#[tauri::command]
pub async fn plan_deployment(
    store: State<'_, Arc<SkillStore>>,
    request: Request,
) -> Result<Plan, AppError> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        plan(&store, request).map_err(|e| AppError::invalid_input(format!("{e:#}")))
    })
    .await?
}

#[tauri::command]
pub async fn commit_deployment(
    app: tauri::AppHandle,
    store: State<'_, Arc<SkillStore>>,
    preview: Plan,
) -> Result<(), AppError> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _lock =
            RepoLock::acquire_foreground("update pinned skills").map_err(AppError::db)?;
        apply(&store, &preview).map_err(|e| AppError::invalid_input(format!("{e:#}")))?;
        Ok::<(), AppError>(())
    })
    .await??;
    let _ = crate::refresh_tray_menu(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::sync::tests::{
        configure_custom_tools, configure_single_custom_tool, sample_skill, write_skill_dir,
    };
    use std::fs;

    const TOOL: &str = "test_agent";
    fn setup() -> (tempfile::TempDir, SkillStore, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let store = SkillStore::new(&tmp.path().join("library.db")).unwrap();
        let root = tmp.path().join("target");
        fs::create_dir_all(&root).unwrap();
        configure_single_custom_tool(&store, &root);
        for id in ["a", "b", "shared", "base", "extra"] {
            let dir = write_skill_dir(tmp.path(), id, id);
            store.insert_skill(&sample_skill(id, id, &dir)).unwrap();
        }
        for id in ["a", "b", "empty"] {
            store
                .insert_scenario(&crate::core::skill_store::ScenarioRecord {
                    id: id.into(),
                    name: id.into(),
                    description: None,
                    icon: None,
                    sort_order: 0,
                    created_at: 0,
                    updated_at: 0,
                })
                .unwrap();
        }
        let presets = store.get_all_scenarios().unwrap();
        for preset in presets {
            if preset.name == "empty" {
                continue;
            }
            for id in [&preset.name, "shared"] {
                store.add_skill_to_scenario(&preset.id, id).unwrap();
            }
        }
        (tmp, store, root)
    }

    fn request(ids: &[&str]) -> Request {
        Request {
            tool: TOOL.into(),
            action: Action::Pins,
            pins: Some(ids.iter().map(|id| id.to_string()).collect()),
        }
    }

    fn run(store: &SkillStore, req: Request) {
        let preview = plan(store, req).unwrap();
        apply(store, &preview).unwrap();
    }

    #[test]
    fn old_selections_do_not_protect_members_or_reenable_switches() {
        let (_tmp, store, root) = setup();
        run(&store, request(&["base"]));
        store.conn.lock().unwrap().execute_batch(
            r#"INSERT INTO exclusive_preset_state VALUES('test_agent','a','["a"]',1);
            INSERT INTO preset_switch_snapshots VALUES('test_agent','{}','done',1);"#,
        ).unwrap();

        assert!(check_remove(&store, TOOL, "a").is_ok());
        assert!(check_remove(&store, TOOL, "base").is_err());
        assert!(serde_json::from_str::<Request>(r#"{"tool":"test_agent","action":"switch"}"#).is_err());
        assert!(serde_json::from_str::<Request>(r#"{"tool":"test_agent","action":"undo"}"#).is_err());
        assert!(!root.join("a").exists());
    }

    #[test]
    fn failed_commit_reverts_only_new_installations() {
        let (_tmp, store, root) = setup();
        run(&store, request(&["a"]));
        let preview = plan(&store, request(&["b"])).unwrap();
        store.conn.lock().unwrap().execute_batch(
            "CREATE TRIGGER fail_commit BEFORE INSERT ON pinned_skills
             BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END;",
        ).unwrap();

        assert!(apply(&store, &preview).is_err());
        assert!(root.join("a/SKILL.md").is_file());
        assert!(!root.join("b").exists());
        assert_eq!(status(&store, TOOL).unwrap(), preview.before);
    }

    #[test]
    fn pin_preview_is_read_only_and_unpin_keeps_files() {
        let (_tmp, store, root) = setup();
        let preview = plan(&store, request(&["a","base"])).unwrap();
        assert!(!root.join("a").exists());
        apply(&store, &preview).unwrap();
        assert!(require_unpinned(&store, "base").is_err());
        run(&store, request(&[]));
        assert!(root.join("a").exists() && root.join("base").exists());
        assert!(require_unpinned(&store, "base").is_ok());
    }

    #[test]
    fn foreign_and_modified_copies_survive() {
        let (_tmp, store, root) = setup();
        fs::create_dir(root.join("a")).unwrap();
        fs::write(root.join("a/user.txt"), "keep").unwrap();
        assert!(plan(&store, request(&["a"])).is_err());
        run(&store, request(&["b"]));
        fs::write(root.join("b/.hidden"), "keep").unwrap();
        run(&store, request(&[]));
        assert!(root.join("a/user.txt").exists() && root.join("b/.hidden").exists());
    }

    #[test]
    fn stale_preview_is_rejected() {
        let (_tmp, store, _root) = setup();
        let stale = plan(&store, request(&["a"])).unwrap();
        run(&store, request(&["b"]));
        assert!(apply(&store, &stale).is_err());
    }

    #[test]
    fn shared_directory_is_rejected() {
        let (_tmp, store, root) = setup();
        configure_custom_tools(&store, &[(TOOL, &root), ("other", &root)]);
        assert!(plan(&store, request(&["a"])).is_err());
    }

    #[test]
    fn pins_are_independent_per_agent() {
        let (tmp, store, root) = setup();
        let other = tmp.path().join("other");
        fs::create_dir(&other).unwrap();
        configure_custom_tools(&store, &[(TOOL, &root), ("other", &other)]);
        let mut first = request(&["a", "shared"]);
        first.tool = "other".into();
        run(&store, first);
        run(&store, request(&["b"]));
        assert!(!root.join("shared").exists());
        assert!(other.join("a").exists() && other.join("shared").exists());
        assert!(root.join("b").exists());
    }
}
