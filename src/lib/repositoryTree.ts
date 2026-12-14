import type { ManagedSkill } from "./tauri";

export interface RepositoryFolder {
  path: string[];
  title: string;
  members: ManagedSkill[];
}

/** The URL stays in the key so forks sharing the same basename never merge. */
export function folderTitle(source: string) {
  const repository = source.split("/tree/")[0].replace(/\/$/, "").replace(/\.git$/, "");
  return repository.split("/").pop() || source;
}

/** Show the original role title without changing the Codex invocation name. */
export function roleTitle(skill: ManagedSkill) {
  if (skill.source_type !== "repository" || !skill.source_subpath?.endsWith(".md")) return skill.name;

  return skill.description?.split(" · ")[0] || skill.name;
}

/** Preserve each category between the repository root and the leaf. */
export function skillPath(skill: ManagedSkill): string[] {
  if (skill.source_type !== "repository" || !skill.source_ref) return [];

  const segments = skill.source_subpath?.split("/") ?? [];
  return [skill.source_ref, ...segments.slice(0, -1)];
}

function belongsTo(skill: ManagedSkill, path: string[]) {
  const segments = skillPath(skill);
  return path.every((segment, index) => segments[index] === segment);
}

/** Search is recursive, ordinary navigation only exposes direct children. */
export function directoryContents(members: ManagedSkill[], path: string[], isSearching: boolean) {
  const folders = new Map<string, RepositoryFolder>();
  const leaves: ManagedSkill[] = [];

  for (const skill of members) {
    if (!belongsTo(skill, path)) continue;

    const next = skillPath(skill)[path.length];
    if (!next || isSearching) {
      leaves.push(skill);
      continue;
    }

    const title = path.length ? next : folderTitle(next);
    const folder = folders.get(next) ?? { path: [...path, next], title, members: [] };
    folder.members.push(skill);
    folders.set(next, folder);
  }

  const children = [...folders.values()].sort((left, right) => left.title.localeCompare(right.title));
  return { leaves, folders: children };
}

/** Track deployed target IDs, so an individual reinstall is never removed by a stale batch. */
export function batchMembers(members: ManagedSkill[], tool: string, owned: Set<string>) {
  const enable: ManagedSkill[] = [];
  const undo: ManagedSkill[] = [];

  for (const member of members) {
    const target = member.targets.find((item) => item.tool === tool);
    if (!target) {
      enable.push(member);
    } else if (owned.has(target.id)) {
      undo.push(member);
    }
  }

  return { enable, undo };
}
