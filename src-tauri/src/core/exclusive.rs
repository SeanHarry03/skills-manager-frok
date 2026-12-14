//! Local global-workspace policy. Never serialize this state into Git metadata.
use super::{
    error::AppError,
    repo_lock::RepoLock,
    scenario_service::ownership_key,
    skill_store::{SkillStore, SkillTargetRecord},
    sync_engine::{self, TargetState},
    tool_adapters,
};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, OptionalExtension};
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
    exclusive: bool,
    preset: Option<String>,
    // Freeze the last applied selection. Editing a preset never deploys it.
    members: Ids,
    pins: Ids,
}

#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
pub struct Status {
    #[serde(flatten)]
    policy: Policy,
    installed: Ids,
    records: BTreeMap<String, String>,
    undo: bool,
    interrupted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Action {
    Switch,
    Pins,
    Exit,
    Undo,
    Restore,
    Temporary,
    Append,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Request {
    tool: String,
    action: Action,
    #[serde(default)]
    preset: Option<String>,
    #[serde(default)]
    pins: Option<Ids>,
    #[serde(default)]
    extra: Ids,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct Plan {
    request: Request,
    before: Status,
    next: Policy,
    add: Ids,
    remove: Ids,
    keep: Ids,
    root: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct Snapshot {
    before: Status,
    after: Status,
}

fn policy(store: &SkillStore, tool: &str) -> Result<Policy> {
    let conn = store.conn.lock().unwrap();
    let row: Option<(Option<String>, String)> = conn
        .query_row(
            "SELECT preset_id,members FROM exclusive_preset_state WHERE tool=?",
            [tool],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let mut state = Policy::default();
    if let Some((preset, members)) = row {
        state.exclusive = true;
        state.preset = preset;
        state.members = serde_json::from_str(&members)?;
    }

    let mut query = conn.prepare("SELECT skill_id FROM pinned_skills WHERE tool=?")?;
    state.pins = query
        .query_map([tool], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(state)
}

pub fn is_exclusive(store: &SkillStore, tool: &str) -> bool {
    store
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM exclusive_preset_state WHERE tool=?)",
            [tool],
            |r| r.get(0),
        )
        .unwrap_or(true)
}

pub fn protected(store: &SkillStore, tool: &str, id: &str) -> bool {
    policy(store, tool)
        .map(|p| p.pins.contains(id) || p.members.contains(id))
        .unwrap_or(true)
}

pub fn check_remove(store: &SkillStore, tool: &str, id: &str) -> Result<(), AppError> {
    if protected(store, tool, id) {
        return Err(AppError::invalid_input(format!(
            "{tool} · 常驻或独占技能受保护，请先取消常驻或切换预设"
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

pub fn check_preset_delete(store: &SkillStore, id: &str) -> Result<()> {
    let agents: Option<String> = store.conn.lock().unwrap().query_row(
        "SELECT group_concat(tool, ', ') FROM exclusive_preset_state WHERE preset_id=?",
        [id],
        |row| row.get(0),
    )?;

    if let Some(agents) = agents {
        anyhow::bail!(
            "此预设正在独占使用（{agents}）。请在对应 Agent 的全局工作区切换预设、仅保留常驻或退出独占，然后再删除。"
        );
    }
    Ok(())
}

fn snapshot(store: &SkillStore, tool: &str) -> Result<Option<(String, String)>> {
    Ok(store
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT status,snapshot FROM preset_switch_snapshots WHERE tool=?",
            [tool],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

fn status(store: &SkillStore, tool: &str) -> Result<Status> {
    let mut result = Status {
        policy: policy(store, tool)?,
        ..Default::default()
    };
    if let Some((phase, _)) = snapshot(store, tool)? {
        result.undo = phase == "done";
        result.interrupted = phase == "pending";
    }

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

fn members(store: &SkillStore, tool: &str, preset: &Option<String>) -> Result<Ids> {
    let mut ids = Ids::new();
    if let Some(preset) = preset {
        super::scenario_service::ensure_scenario_exists(store, preset)
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        for id in store.get_skill_ids_for_scenario(preset)? {
            let toggles = store.get_scenario_skill_tool_toggles(preset, &id)?;
            if !toggles.iter().any(|t| t.tool == tool && !t.enabled) {
                ids.insert(id);
            }
        }
    }
    Ok(ids)
}

fn desired(store: &SkillStore, request: &Request, before: &Status) -> Result<(Policy, Ids)> {
    let mut next = before.policy.clone();
    let mut goal = before.installed.clone();
    let tool = &request.tool;
    if let Some(pins) = &request.pins {
        ensure!(
            matches!(request.action, Action::Switch | Action::Pins),
            "Invalid pin request"
        );
        if next.exclusive {
            for id in next.pins.difference(pins) {
                if !next.members.contains(id) {
                    goal.remove(id);
                }
            }
        }
        next.pins = pins.clone();
    }

    match request.action {
        Action::Switch => {
            next.exclusive = true;
            next.preset = request.preset.clone();
            next.members = members(store, tool, &next.preset)?;
            goal = next.members.clone();
        }
        Action::Append => {
            ensure!(
                next.exclusive && request.preset.is_some() && request.preset == next.preset,
                "预设已变化，请重新选择"
            );
            next.members.extend(request.extra.clone());
            goal.extend(request.extra.clone());
        }
        Action::Exit => {
            next.exclusive = false;
            next.members.clear();
            next.preset = None;
        }
        Action::Undo => {
            let (phase, raw) = snapshot(store, tool)?.context("没有可撤销的切换")?;
            let previous: Snapshot = serde_json::from_str(&raw)?;
            ensure!(
                phase == "done"
                    && previous.after.policy == before.policy
                    && previous.after.records == before.records
                    && previous.after.installed == before.installed,
                "切换后技能或常驻配置已变动，无法安全撤销"
            );
            if let Some(id) = &previous.before.policy.preset {
                ensure!(
                    store.get_all_scenarios()?.iter().any(|p| &p.id == id),
                    "原预设已删除"
                );
            }
            return Ok((previous.before.policy, previous.before.installed));
        }
        Action::Restore => goal.extend(next.members.clone()),
        Action::Temporary => goal.extend(request.extra.clone()),
        Action::Pins => {}
    }
    goal.extend(next.pins.clone());
    Ok((next, goal))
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
            "{} 与 {} 共用技能目录，无法独立切换",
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

fn inspect(store: &SkillStore, plan: &Plan, id: &str, adding: bool) -> Result<Change> {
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
    if adding {
        ensure!(
            sync_engine::classify_target(&target, Some(&source))? == TargetState::Absent,
            "已有外部文件或损坏的部署，已保留 {}",
            target.display()
        );
        sync_engine::ensure_dst_not_inside_src(&source, &target)?;
    } else {
        verify_owned(&source, &target, row.as_ref().context("部署记录缺失")?)?;
    }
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
    let (next, goal) = desired(store, &request, &before)?;
    let add = goal.difference(&before.installed).cloned().collect();
    let remove = before.installed.difference(&goal).cloned().collect();
    let keep = goal.intersection(&before.installed).cloned().collect();
    let result = Plan {
        request,
        before,
        next,
        add,
        remove,
        keep,
        root,
    };
    let mut paths = BTreeSet::new();
    for id in &result.add {
        let change = inspect(store, &result, id, true)?;
        ensure!(paths.insert(change.target), "存在同名部署，无法安全切换");
    }
    for id in &result.remove {
        inspect(store, &result, id, false)?;
    }
    Ok(result)
}

fn install(
    store: &SkillStore,
    tool: &str,
    change: &Change,
    old: Option<&SkillTargetRecord>,
) -> Result<SkillTargetRecord> {
    let configured = store.get_setting("sync_mode")?;
    let mode = sync_engine::sync_mode_for_tool(
        tool,
        old.map(|r| r.mode.as_str()).or(configured.as_deref()),
    );
    let actual = sync_engine::sync_skill(
        &change.source,
        &change.target,
        mode,
        sync_engine::ReplacePolicy::NoClobber,
    )?;
    let row = SkillTargetRecord {
        id: old
            .map(|r| r.id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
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

enum Performed {
    Added(Change, SkillTargetRecord),
    Removed(Change),
}

fn revert(store: &SkillStore, tool: &str, operation: Performed) -> Result<()> {
    match operation {
        Performed::Added(change, row) => {
            let kind = verify_owned(&change.source, &change.target, &row)?;
            sync_engine::remove_classified_target(&change.target, kind)?;
            store.delete_target(&change.id, tool)?;
            if let Some(previous) = change.previous {
                store.insert_target(&previous)?;
            }
        }
        Performed::Removed(change) => {
            install(store, tool, &change, change.previous.as_ref())?;
        }
    }
    Ok(())
}

fn save(store: &SkillStore, plan: &Plan, after: Status) -> Result<()> {
    let mut conn = store.conn.lock().unwrap();
    let tx = conn.transaction()?;
    let tool = &plan.request.tool;
    let timestamp = chrono::Utc::now().timestamp_millis();
    if plan.request.action == Action::Append {
        let preset = plan.next.preset.as_ref().context("未选择预设")?;
        for id in &plan.request.extra {
            tx.execute(
                "INSERT OR IGNORE INTO scenario_skills(scenario_id,skill_id,added_at) VALUES(?,?,?)",
                params![preset,id,timestamp],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO scenario_skill_tools(scenario_id,skill_id,tool,enabled,updated_at)
                 VALUES(?,?,?,1,?)", params![preset,id,tool,timestamp],
            )?;
        }
    }

    tx.execute("DELETE FROM exclusive_preset_state WHERE tool=?", [tool])?;
    if plan.next.exclusive {
        tx.execute(
            "INSERT INTO exclusive_preset_state VALUES(?,?,?,?)",
            params![
                tool,
                plan.next.preset,
                serde_json::to_string(&plan.next.members)?,
                timestamp
            ],
        )?;
    }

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

    match plan.request.action {
        Action::Switch | Action::Exit => {
            let snapshot = Snapshot {
                before: plan.before.clone(),
                after,
            };
            tx.execute(
                "INSERT OR REPLACE INTO preset_switch_snapshots VALUES(?,?,'done',?)",
                params![tool, serde_json::to_string(&snapshot)?, timestamp],
            )?;
        }
        Action::Undo | Action::Pins | Action::Temporary | Action::Append => {
            tx.execute("DELETE FROM preset_switch_snapshots WHERE tool=?", [tool])?;
        }
        Action::Restore => {}
    }
    tx.commit()?;
    Ok(())
}

fn execute(store: &SkillStore, plan: &Plan, completed: &mut Vec<Performed>) -> Result<()> {
    let tool = &plan.request.tool;
    for id in &plan.add {
        let change = inspect(store, plan, id, true)?;
        let row = install(store, tool, &change, None)?;
        completed.push(Performed::Added(change, row));
    }
    for id in &plan.remove {
        let change = inspect(store, plan, id, false)?;
        let kind = verify_owned(
            &change.source,
            &change.target,
            change.previous.as_ref().context("部署记录缺失")?,
        )?;
        sync_engine::remove_classified_target(&change.target, kind)?;
        completed.push(Performed::Removed(change));
        store.delete_target(id, tool)?;
    }

    let mut after = status(store, tool)?;
    ensure!(
        after.installed == plan.keep.union(&plan.add).cloned().collect(),
        "部署状态已变化，请重新预览"
    );
    after.policy = plan.next.clone();
    save(store, plan, after)
}

fn apply(store: &SkillStore, preview: &Plan) -> Result<()> {
    let tool = &preview.request.tool;
    ensure!(
        plan(store, preview.request.clone())? == *preview,
        "预览已过期，请重新确认"
    );
    let previous = snapshot(store, tool)?;
    let journal = matches!(
        preview.request.action,
        Action::Switch | Action::Exit | Action::Undo
    );
    if journal {
        store.conn.lock().unwrap().execute(
            "INSERT OR REPLACE INTO preset_switch_snapshots VALUES(?,?,'pending',?)",
            params![
                tool,
                serde_json::to_string(preview)?,
                chrono::Utc::now().timestamp_millis()
            ],
        )?;
    }

    let mut completed = Vec::new();
    if let Err(error) = execute(store, preview, &mut completed) {
        let mut problems = Vec::new();
        for operation in completed.into_iter().rev() {
            if let Err(reason) = revert(store, tool, operation) {
                problems.push(reason.to_string());
            }
        }
        if !problems.is_empty() {
            anyhow::bail!("{error} · 未完全恢复 {}", problems.join(", "));
        }
        if journal {
            let conn = store.conn.lock().unwrap();
            if let Some((phase, saved)) = previous {
                conn.execute(
                    "UPDATE preset_switch_snapshots SET status=?,snapshot=? WHERE tool=?",
                    params![phase, saved, tool],
                )?;
            } else {
                conn.execute("DELETE FROM preset_switch_snapshots WHERE tool=?", [tool])?;
            }
        }
        return Err(error);
    }
    Ok(())
}

/// Startup is additive. A stray file or a missing preset must never cause automatic deletion.
pub fn restore(store: &SkillStore, tool: &str) -> Result<()> {
    let state = policy(store, tool)?;
    if !state.exclusive && state.pins.is_empty() {
        return Ok(());
    }
    let _lock = RepoLock::acquire_foreground("restore deployment policy")?;
    let request = Request {
        tool: tool.into(),
        action: Action::Restore,
        preset: None,
        pins: None,
        extra: Ids::new(),
    };
    let preview = plan(store, request)?;
    ensure!(!preview.before.interrupted, "上次切换中断，请核对部署");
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
            RepoLock::acquire_foreground("switch skill deployment").map_err(AppError::db)?;
        apply(&store, &preview).map_err(|e| AppError::invalid_input(format!("{e:#}")))?;
        if preview.request.action == Action::Append {
            super::sync_metadata::write_all_from_db_unlocked(&store).map_err(AppError::db)?;
        }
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
    use crate::core::scenario_service;
    use std::fs;

    #[test]
    fn failed_commit_reverts_both_files_and_policy() {
        let (_tmp, store, root) = setup();
        run(&store, request(&store, "a"));
        let preview = plan(&store, request(&store, "b")).unwrap();
        store
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER fail_commit BEFORE INSERT ON exclusive_preset_state
             BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END;",
            )
            .unwrap();

        assert!(apply(&store, &preview).is_err());
        assert!(root.join("a/SKILL.md").is_file());
        assert!(!root.join("b").exists());
        let restored = status(&store, TOOL).unwrap();
        assert_eq!(restored.policy, preview.before.policy);
        assert_eq!(restored.installed, preview.before.installed);
        assert!(!restored.interrupted);
    }

    #[test]
    fn preview_append_is_read_only_and_commit_adds_membership() {
        let (_tmp, store, root) = setup();
        run(&store, request(&store, "a"));
        let mut addition = request(&store, "a");
        addition.action = Action::Append;
        addition.extra.insert("extra".into());
        let preview = plan(&store, addition).unwrap();

        assert!(!root.join("extra").exists());
        assert!(!store
            .get_skill_ids_for_scenario("a")
            .unwrap()
            .contains(&"extra".to_string()));
        apply(&store, &preview).unwrap();
        assert!(store
            .get_skill_ids_for_scenario("a")
            .unwrap()
            .contains(&"extra".to_string()));
        assert!(root.join("extra/SKILL.md").exists());
        assert!(protected(&store, TOOL, "extra"));
    }

    #[test]
    fn pin_is_independent_and_unpin_keeps_preset_member() {
        let (_tmp, store, root) = setup();
        let mut pins = request(&store, "");
        pins.action = Action::Pins;
        pins.pins = Some(Ids::from(["a".into(), "base".into()]));
        run(&store, pins.clone());
        assert!(!is_exclusive(&store, TOOL));
        assert!(require_unpinned(&store, "base").is_err());
        run(&store, request(&store, "a"));
        pins.pins = Some(Ids::new());
        run(&store, pins);
        assert!(root.join("a").exists());
        assert!(!root.join("base").exists());
    }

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

    fn request(store: &SkillStore, name: &str) -> Request {
        let preset = store
            .get_all_scenarios()
            .unwrap()
            .into_iter()
            .find(|p| p.name == name)
            .map(|p| p.id);
        Request {
            tool: TOOL.into(),
            action: Action::Switch,
            preset,
            pins: None,
            extra: Ids::new(),
        }
    }
    fn run(store: &SkillStore, req: Request) -> Plan {
        let preview = plan(store, req).unwrap();
        apply(store, &preview).unwrap();
        preview
    }

    #[test]
    fn overlap_pins_temporary_undo_and_exit() {
        let (_tmp, store, root) = setup();
        let mut first = request(&store, "a");
        first.pins = Some(Ids::from(["base".into(), "shared".into()]));
        run(&store, first);
        let mut manual = request(&store, "");
        manual.action = Action::Temporary;
        manual.extra.insert("extra".into());
        run(&store, manual);
        let shared_id = status(&store, TOOL).unwrap().records["shared"].clone();

        let next = run(&store, request(&store, "b"));
        assert_eq!(next.add, Ids::from(["b".into()]));
        assert_eq!(next.remove, Ids::from(["a".into(), "extra".into()]));
        assert_eq!(status(&store, TOOL).unwrap().records["shared"], shared_id);
        assert!(check_remove(&store, TOOL, "base").is_err());
        assert!(check_remove(&store, TOOL, "b").is_err());
        assert!(check_preset_delete(&store, next.next.preset.as_ref().unwrap()).is_err());

        let mut undo = request(&store, "");
        undo.action = Action::Undo;
        run(&store, undo);
        assert!(root.join("a").exists() && root.join("extra").exists());
        assert!(!root.join("b").exists());
        let pinned = run(&store, request(&store, ""));
        assert_eq!(pinned.keep.len(), 2);
        let mut exit = request(&store, "");
        exit.action = Action::Exit;
        assert!(run(&store, exit).remove.is_empty());
        assert!(!is_exclusive(&store, TOOL));
    }

    #[test]
    fn foreign_and_modified_copies_block_removal() {
        let (_tmp, store, root) = setup();
        fs::create_dir(root.join("a")).unwrap();
        fs::write(root.join("a/user.txt"), "keep").unwrap();
        assert!(plan(&store, request(&store, "a")).is_err());
        run(&store, request(&store, "b"));
        fs::write(root.join("b/.hidden"), "keep").unwrap();
        assert!(plan(&store, request(&store, "empty")).is_err());
        assert!(root.join("a/user.txt").exists() && root.join("b/.hidden").exists());
    }

    #[test]
    fn stale_preview_and_undo_are_rejected() {
        let (_tmp, store, root) = setup();
        let stale = plan(&store, request(&store, "a")).unwrap();
        run(&store, request(&store, "b"));
        assert!(apply(&store, &stale).is_err());
        fs::rename(root.join("b"), root.join("moved")).unwrap();
        let mut undo = request(&store, "");
        undo.action = Action::Undo;
        assert!(plan(&store, undo).is_err());
    }

    #[test]
    fn shared_directory_is_not_exclusive() {
        let (_tmp, store, root) = setup();
        configure_custom_tools(&store, &[(TOOL, &root), ("other", &root)]);
        assert!(plan(&store, request(&store, "a")).is_err());
    }

    #[test]
    fn independent_tools_and_disabled_member() {
        let (tmp, store, root) = setup();
        let other = tmp.path().join("other");
        fs::create_dir(&other).unwrap();
        configure_custom_tools(&store, &[(TOOL, &root), ("other", &other)]);
        let mut first = request(&store, "a");
        first.tool = "other".into();
        run(&store, first);
        let second = request(&store, "b");
        store
            .set_scenario_skill_tool_enabled(second.preset.as_ref().unwrap(), "shared", TOOL, false)
            .unwrap();
        run(&store, second);
        assert!(!root.join("shared").exists());
        assert!(other.join("a").exists() && other.join("shared").exists());
        assert!(root.join("b").exists());
    }

    #[test]
    fn legacy_sync_does_not_repopulate_exclusive_agent() {
        let (_tmp, store, root) = setup();
        let old = request(&store, "a").preset.unwrap();
        store.set_active_scenario(&old).unwrap();
        run(&store, request(&store, "b"));
        scenario_service::sync_scenario_skills(&store, &old).unwrap();
        assert!(!root.join("a").exists());
        assert!(root.join("b").exists());
    }
}
