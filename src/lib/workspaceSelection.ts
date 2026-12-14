import type { ManagedSkill, Preset } from "./tauri";

type HasSkill = (skill: ManagedSkill, agentKey: string) => boolean;

/** Identical or fully covered presets can be unchecked while all their files remain. */
function choiceKey(agentKey: string, presetId: string) {
  return "preset.unchecked." + JSON.stringify([agentKey, presetId]);
}

/** A retained group may shrink as other presets are unchecked. Newly enabled members count again. */
function stillUnchecked(previous: string | null, deployed: ManagedSkill[]) {
  if (!previous || !deployed.length) return false;

  try {
    const retained: unknown = JSON.parse(previous);
    if (!Array.isArray(retained)) return false;

    const ids = new Set(retained);
    return deployed.every((skill) => ids.has(skill.id));
  } catch {
    return false;
  }
}

function memberKey(members: ManagedSkill[]) {
  return JSON.stringify(members.map((skill) => skill.id).sort());
}

/** Resolve actual coverage separately for each agent, including in the overview. */
export function workspaceSelection(
  presets: Preset[],
  skills: ManagedSkill[],
  agentKeys: string[],
  hasSkill: HasSkill,
  isPinned: (skillId: string, agentKey: string) => boolean,
) {
  const members = new Map<string, ManagedSkill[]>();
  for (const preset of presets) {
    members.set(preset.id, []);
  }

  for (const skill of skills) {
    for (const presetId of skill.preset_ids) {
      members.get(presetId)?.push(skill);
    }
  }

  const active = new Set<string>();
  const unchecked = new Set<string>();
  for (const [presetId, group] of members) {
    if (!group.length) continue;

    for (const agentKey of agentKeys) {
      const key = choiceKey(agentKey, presetId);
      const previous = localStorage.getItem(key);
      const deployed = group.filter((skill) => hasSkill(skill, agentKey));
      if (stillUnchecked(previous, deployed)) {
        unchecked.add(key);
      } else if (group.length === deployed.length) {
        active.add(key);
      }
    }
  }

  function isSelected(presetId: string, agentKey: string) {
    return active.has(choiceKey(agentKey, presetId));
  }

  function isShared(skill: ManagedSkill, agentKey: string, presetId: string) {
    return skill.preset_ids.some((other) => other !== presetId && isSelected(other, agentKey));
  }

  function isCounted(skill: ManagedSkill, agentKey: string, presetId: string) {
    return !unchecked.has(choiceKey(agentKey, presetId)) && hasSkill(skill, agentKey);
  }

  /** A click can change only the checkmark when other groups supply all members. */
  function remember(presetId: string, agentKey: string, isEnabled: boolean) {
    const group = members.get(presetId);
    if (!group?.length) return;

    const key = choiceKey(agentKey, presetId);
    if (!isEnabled) {
      const retained = group.filter((skill) =>
        hasSkill(skill, agentKey) && (isPinned(skill.id, agentKey) || isShared(skill, agentKey, presetId))
      );
      if (retained.length) {
        localStorage.setItem(key, memberKey(retained));
      } else {
        localStorage.removeItem(key);
      }
      return;
    }

    localStorage.removeItem(key);
    // Enabling a superset must not silently select its subsets.
    for (const [other, candidates] of members) {
      if (other === presetId || !candidates.length || isSelected(other, agentKey)) continue;

      const isCovered = candidates.every((skill) => skill.preset_ids.includes(presetId) || hasSkill(skill, agentKey));
      if (isCovered) {
        localStorage.setItem(choiceKey(agentKey, other), memberKey(candidates));
      }
    }
  }

  return { isCounted, isShared, remember };
}
