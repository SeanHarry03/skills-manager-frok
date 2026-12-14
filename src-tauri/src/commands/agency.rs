//! Agency roles are data. Never execute scripts from the checkout.
use super::skills::GitSkillPreview;
use crate::core::{error::AppError, skill_metadata::is_portable_dir_name};
use std::{fs, path::Path};
use walkdir::WalkDir;

const DEPARTMENTS: &str = "academic company design engineering finance game-development gis healthcare hr legal marketing paid-media sales product project-management research security supply-chain testing support spatial-computing specialized";

pub fn is_agency(url: &str) -> bool {
    url.trim_end_matches('/')
        .trim_end_matches(".git")
        .rsplit(['/', ':'])
        .next()
        .is_some_and(|name| name.eq_ignore_ascii_case("agency-agents-zh"))
}

struct Role<'a> {
    title: String,
    summary: String,
    body: &'a str,
}

fn parse_role(text: &str) -> Option<Role<'_>> {
    let (header, body) = text
        .trim_start_matches('\u{feff}')
        .strip_prefix("---\n")?
        .split_once("\n---\n")?;
    let field = |key: &str| {
        header
            .lines()
            .find_map(|line| line.strip_prefix(key))
            .map(|value| value.trim().trim_matches(['\'', '"']).to_owned())
            .filter(|value| !value.is_empty())
    };

    Some(Role {
        title: field("name:")?,
        summary: field("description:")?,
        body,
    })
}

pub fn discover(root: &Path, checkout: &Path) -> Result<Vec<GitSkillPreview>, AppError> {
    let mut roles = Vec::new();
    for entry in WalkDir::new(root)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0 || !entry.file_name().to_string_lossy().starts_with('.')
        })
    {
        let entry = entry.map_err(AppError::io)?;
        let path = entry.path();
        if !entry.file_type().is_file() || path.extension().map_or(true, |ext| ext != "md") {
            continue;
        }

        let relative = path.strip_prefix(checkout).map_err(AppError::io)?;
        let Some(department) = relative.iter().next().and_then(|part| part.to_str()) else {
            continue;
        };
        if !DEPARTMENTS
            .split_whitespace()
            .any(|name| name == department)
        {
            continue;
        }

        let text = fs::read_to_string(path)
            .map_err(AppError::io)?
            .replace("\r\n", "\n");
        if let Some(role) = parse_role(&text) {
            roles.push(GitSkillPreview {
                rel_path: relative.to_string_lossy().replace('\\', "/"),
                name: role.title,
                description: Some(role.summary),
            });
        }
    }
    Ok(roles)
}

pub fn convert(file: &Path, destination: &Path, slug: &str) -> Result<(), AppError> {
    if !is_portable_dir_name(slug) {
        return Err(AppError::invalid_input("Invalid role name"));
    }

    let text = fs::read_to_string(file)
        .map_err(AppError::io)?
        .replace("\r\n", "\n");
    let role = parse_role(&text).ok_or_else(|| AppError::invalid_input("Invalid role"))?;
    let description = format!("{} · {}", role.title, role.summary);
    let yaml_string = serde_json::to_string(&description).map_err(AppError::io)?;
    let document = format!(
        "---\nname: {slug}\ndescription: {yaml_string}\n---\n{}",
        role.body
    );

    fs::create_dir_all(destination.join("agents")).map_err(AppError::io)?;
    fs::write(destination.join("SKILL.md"), document).map_err(AppError::io)?;
    fs::write(
        destination.join("agents/openai.yaml"),
        "policy:\n  allow_implicit_invocation: false\n",
    )
    .map_err(AppError::io)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_roles_only_and_explicit_invocation() {
        let checkout = tempfile::tempdir().unwrap();
        let root = checkout.path();
        let folder = root.join("game-development/unity");
        fs::create_dir_all(&folder).unwrap();
        let body = "---\r\nname: 游戏策划\r\ndescription: 支付: 设计\r\n---\r\n正文";
        fs::write(root.join("README.md"), body).unwrap();
        fs::write(folder.join("notes.md"), "no metadata").unwrap();
        fs::write(folder.join("economy.md"), body).unwrap();

        let roles = discover(root, root).unwrap();
        assert_eq!(roles.len(), 1);
        assert_eq!(roles[0].rel_path, "game-development/unity/economy.md");
        let output = root.join("out");
        convert(&folder.join("economy.md"), &output, "economy").unwrap();
        let metadata = crate::core::skill_metadata::parse_skill_md(&output);
        assert_eq!(metadata.name.as_deref(), Some("economy"));
        assert_eq!(
            metadata.description.as_deref(),
            Some("游戏策划 · 支付: 设计")
        );
        assert!(fs::read_to_string(output.join("agents/openai.yaml"))
            .unwrap()
            .contains("allow_implicit_invocation: false"));
    }
}
