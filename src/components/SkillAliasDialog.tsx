import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { getErrorMessage } from "../lib/error";

interface SkillAliasDialogProps {
  defaultName: string;
  currentName: string;
  onClose: () => void;
  onSave: (alias: string) => void;
}

/** Edit a local library title. An empty value restores its current default. */
export function SkillAliasDialog({ defaultName, currentName, onClose, onSave }: SkillAliasDialogProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draftName, setDraftName] = useState(currentName);
  const [saveError, setSaveError] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    dialog?.querySelector("input")?.select();

    return () => dialog?.close();
  }, []);

  function saveAlias(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    try {
      onSave(draftName.trim());
    } catch (error) {
      setSaveError(getErrorMessage(error, t("common.requestFailed")));
    }
  }

  return (
    <dialog
      ref={dialogRef}
      onCancel={onClose}
      aria-labelledby="skill-alias-title"
      className="m-auto w-full max-w-[400px] rounded-xl border border-border bg-surface p-5 text-primary backdrop:bg-black/60"
    >
      <form onSubmit={saveAlias}>
        <h2 id="skill-alias-title" className="mb-4 text-[14px] font-semibold">{t("common.rename")}</h2>
        <label className="block text-[13px] text-secondary">
          {t("mySkills.aliasHint", { name: defaultName })}
          <input
            autoFocus
            value={draftName}
            placeholder={defaultName}
            onChange={(event) => setDraftName(event.target.value)}
            className="mt-2 w-full rounded-lg border border-border-subtle bg-background px-3 py-2"
          />
        </label>
        {saveError && <p role="alert" className="mt-2 text-[13px] text-red-600 dark:text-red-400">{saveError}</p>}
        <div className="mt-4 flex justify-end gap-2 text-[13px]">
          <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 text-secondary hover:bg-surface-hover">
            {t("common.cancel")}
          </button>
          <button type="submit" className="rounded-lg bg-accent-dark px-3 py-1.5 text-white hover:bg-accent">
            {t("common.save")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
