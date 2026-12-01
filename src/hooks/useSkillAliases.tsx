import { useMemo, useState } from "react";
import { Pencil } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CardAction } from "../components/CardActionMenu";
import { SkillAliasDialog } from "../components/SkillAliasDialog";

const STORAGE_PREFIX = "skills-manager.skillAlias.";

function readAliases(): Map<string, string> {
  const aliases = new Map<string, string>();
  try {
    for (const storageKey of Object.keys(localStorage)) {
      if (!storageKey.startsWith(STORAGE_PREFIX)) continue;

      const alias = localStorage.getItem(storageKey);
      if (alias) {
        aliases.set(storageKey.slice(STORAGE_PREFIX.length), alias);
      }
    }
  } catch {
    // The library must still open if the webview blocks storage.
  }

  return aliases;
}

/** Overlay local titles on the library's default names, keyed by stable skill ID. */
export function useSkillAliases(defaultDisplayNames: ReadonlyMap<string, string>) {
  const { t } = useTranslation();
  const [editingSkillId, setEditingSkillId] = useState<string | null>(null);
  const [aliases, setAliases] = useState(readAliases);

  const skillDisplayNames = useMemo(() => {
    if (aliases.size === 0) return defaultDisplayNames;

    const titles = new Map(defaultDisplayNames);
    for (const [skillId, alias] of aliases) {
      if (titles.has(skillId)) {
        titles.set(skillId, alias);
      }
    }

    return titles;
  }, [defaultDisplayNames, aliases]);

  function renameAction(skillId: string): CardAction {
    return {
      key: "rename",
      label: t("common.rename"),
      icon: <Pencil className="h-3.5 w-3.5" />,
      onSelect: () => setEditingSkillId(skillId),
    };
  }

  const defaultName = editingSkillId === null ? undefined : defaultDisplayNames.get(editingSkillId);
  const renameDialog = editingSkillId !== null && defaultName !== undefined && (
    <SkillAliasDialog
      key={editingSkillId}
      defaultName={defaultName}
      currentName={skillDisplayNames.get(editingSkillId) ?? defaultName}
      onClose={() => setEditingSkillId(null)}
      onSave={(alias) => {
        const storageKey = STORAGE_PREFIX + editingSkillId;
        if (alias && alias !== defaultName) {
          localStorage.setItem(storageKey, alias);
        } else {
          localStorage.removeItem(storageKey);
        }

        setAliases(readAliases());
        setEditingSkillId(null);
      }}
    />
  );

  return { skillDisplayNames, aliases, renameAction, renameDialog };
}
