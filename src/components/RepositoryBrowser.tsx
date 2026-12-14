import { useDeployment } from "../context/DeploymentContext";
import { useState } from "react";
import { Folder, FolderOpen, Github, RefreshCw, Settings2, Trash2, Layers } from "lucide-react";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useApp } from "../context/AppContext";
import { getErrorMessage } from "../lib/error";
import { batchMembers, type RepositoryFolder } from "../lib/repositoryTree";
import * as api from "../lib/tauri";
import { CardActionMenu, type CardAction } from "./CardActionMenu";
import { ConfirmDialog } from "./ConfirmDialog";

type Operation = "enable" | "undo" | "remove" | "preset" | "update";
type Request = { operation: Operation; folder: RepositoryFolder; checkout?: string; changes?: api.RepositoryChange[] };

interface Props {
  folders: RepositoryFolder[];
  titles: ReadonlyMap<string, string>;
  rename: (id: string) => CardAction;
  onOpen: (path: string[]) => void;
  isGrid: boolean;
}

function batchKey(path: string[], tool: string) {
  return "repository.batch." + JSON.stringify([path, tool]);
}

function readBatch(path: string[], tool: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(batchKey(path, tool)) ?? "[]"));
  } catch {
    return new Set();
  }
}

/** Remember only successful additions, leaving existing individual installations alone. */
async function runBatch(request: Request, tool: string, presetId?: string) {
  const { folder, operation } = request;
  const owned = readBatch(folder.path, tool);
  const { enable, undo } = batchMembers(folder.members, tool, owned);
  const candidates = operation === "undo" ? undo : enable;
  const members = operation === "preset" ? folder.members : candidates;
  const deployed = new Set<string>();
  const failures: string[] = [];

  for (const skill of members) {
    try {
      if (operation === "preset" && presetId) {
        if (skill.preset_ids.includes(presetId)) continue;
        await api.addSkillToPreset(skill.id, presetId);
      } else if (operation === "enable") {
        await api.syncSkillToTool(skill.id, tool);
        deployed.add(skill.id);
      } else if (operation === "undo") {
        await api.unsyncSkillFromTool(skill.id, tool);
      }
    } catch {
      failures.push(skill.name);
    }
  }

  if (operation !== "preset") {
    const current = await api.getManagedSkills();
    const targets = current.flatMap((skill) => skill.targets.filter((target) =>
      target.tool === tool && (owned.has(target.id) || deployed.has(skill.id))
    ));
    localStorage.setItem(batchKey(folder.path, tool), JSON.stringify(targets.map((item) => item.id)));
  }

  return failures;
}

function openDirectory(folder: RepositoryFolder) {
  const sample = folder.members[0];
  const count = sample.source_subpath!.split("/").length - folder.path.length;
  const parts = sample.central_path.replaceAll("\\", "/").split("/");
  const selected = parts.slice(0, -1 - count).join("/");
  return revealItemInDir(selected);
}

/** Browsing a collection never starts a deployment. Actions operate on the visible scope. */
export function RepositoryBrowser({ folders, titles, rename, onOpen, isGrid }: Props) {
  const { t } = useTranslation();
  const { tools, viewedPreset, refreshManagedSkills, refreshPresets, refreshTools } = useApp();
  const [request, setRequest] = useState<Request | null>(null);
  const [isChecking, setChecking] = useState(false);
  const deployment = useDeployment();
  const { tool: selectedTool, selectTool } = deployment;

  const available = tools.filter((item) => item.enabled && item.installed);
  const tool = available.find((item) => item.key === selectedTool) ?? available[0];
  const toolKey = tool?.key ?? "";
  const report = (error: unknown) => toast.error(getErrorMessage(error, t("common.error")));

  async function check(folder: RepositoryFolder) {
    setChecking(true);
    let checkout = "";
    try {
      const preview = await api.previewGitInstall(folder.path[0]);
      checkout = preview.temp_dir;
      const changes = await api.importRepository(folder.path[0], checkout, null, false, false);
      if (changes.every((item) => item.status === "unchanged")) {
        toast.info(t("mySkills.batchAlreadyUpToDate", { count: changes.length }));
        await api.cancelGitPreview(checkout);
        return;
      }

      setRequest({ folder, operation: "update", checkout, changes });
    } catch (error) {
      if (checkout) {
        await api.cancelGitPreview(checkout).catch(report);
      }
      report(error);
    } finally {
      setChecking(false);
    }
  }

  function close() {
    if (request?.checkout) {
      void api.cancelGitPreview(request.checkout).catch(report);
    }
    setRequest(null);
  }

  async function confirm() {
    if (!request) return;
    const { operation, folder, checkout } = request;
    try {
      if (operation === "update" && checkout) {
        const changes = await api.importRepository(folder.path[0], checkout, null, false, true);
        const imported = changes.filter((item) => ["added", "updated"].includes(item.status));
        const conflicts = changes.filter((item) => item.status === "conflict");
        if (conflicts.length) {
          toast.warning(t("repository.conflict", { count: conflicts.length }));
        }

        toast.success(t("repository.imported", { count: imported.length }));
      } else if (operation === "remove") {
        const result = await api.deleteManagedSkills(folder.members.map((item) => item.id));
        if (result.failed.length) {
          toast.error(t("repository.failed", { count: result.failed.length }));
        }
      } else {
        if (operation === "enable" && deployment.state?.exclusive) {
          const owned = readBatch(folder.path, toolKey);
          const { enable } = batchMembers(folder.members, toolKey, owned);
          const additions = enable.map((skill) => skill.id);
          const handled = await deployment.intercept(toolKey, additions, async () => {
            const current = await api.getManagedSkills();
            const targets = current.flatMap((skill) => skill.targets.filter((target) =>
              target.tool === toolKey && (owned.has(target.id) || additions.includes(skill.id))
            ));
            localStorage.setItem(batchKey(folder.path, toolKey), JSON.stringify(targets.map((item) => item.id)));
          });

          if (handled) return;
        }

        const failures = await runBatch(request, toolKey, viewedPreset?.id);
        if (failures.length) {
          toast.error(t("repository.failed", { count: failures.length }), { description: failures.join(", ") });
        } else {
          toast.success(t("repository.done"));
        }
      }
    } catch (error) {
      report(error);
    } finally {
      await Promise.all([refreshManagedSkills(), refreshPresets(), refreshTools()]);
    }
  }

  function renderFolder(folder: RepositoryFolder) {
    const id = JSON.stringify(folder.path);
    const title = titles.get(id) ?? folder.title;
    const { enable, undo } = batchMembers(folder.members, toolKey, readBatch(folder.path, toolKey));
    const deployed = folder.members.length - enable.length;
    const isRoot = folder.path.length === 1;
    const source = folder.path[0];
    const actions: CardAction[] = [
      rename(id),
      { key: "pin", label: t("deployment.pin"), icon: <span>★</span>,
        onSelect: () => deployment.togglePins(folder.members.map((skill) => skill.id), true) },
      { key: "unpin", label: t("deployment.unpin"), icon: <span>☆</span>,
        onSelect: () => deployment.togglePins(folder.members.map((skill) => skill.id), false) },
      { key: "choose", label: t("deployment.folder"), icon: <Layers size={14} />,
        onSelect: () => deployment.folder(folder.members.map((skill) => skill.id)) },
      { key: "reveal", label: t("repository.reveal"), icon: <FolderOpen size={14} />,
        onSelect: () => void openDirectory(folder).catch(report) },
    ];

    if (isRoot && /^https:\/\//i.test(source)) {
      actions.push({ key: "web", label: t("repository.web"), icon: <Github size={14} />,
        onSelect: () => void openUrl(source).catch(report) });
    }
    if (viewedPreset) {
      actions.push({ key: "preset", label: t("repository.preset"), icon: <Layers size={14} />,
        onSelect: () => setRequest({ operation: "preset", folder }) });
    }
    actions.push({ key: "remove", label: t("repository.remove"), danger: true, icon: <Trash2 size={14} />,
      onSelect: () => setRequest({ operation: "remove", folder }) });

    return (
      <section key={id} className="rounded-xl border border-border bg-surface p-3 hover:border-accent-border">
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => onOpen(folder.path)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left" title={title}>
            <Folder size={22} className="shrink-0 text-accent-light" />
            <span className="truncate text-[14px] font-semibold text-primary">{title}</span>
            <span className="app-badge">{folder.members.length}</span>
          </button>
          {isRoot && <button type="button" className="text-muted hover:text-primary" disabled={isChecking}
            aria-label={t("repository.update")} title={t("repository.update")} onClick={() => void check(folder)}>
            <RefreshCw size={14} className={isChecking ? "animate-spin" : ""} />
          </button>}
          <CardActionMenu actions={actions} label={t("mySkills.moreActions")} />
        </div>
        {isRoot && <p className="mt-2 truncate text-[12px] text-muted">{source} · {folder.members[0].source_branch || "HEAD"}</p>}
        <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px]">
          <span className="mr-auto text-muted">{tool?.display_name} {deployed}/{folder.members.length}</span>
          <button className="text-accent-light disabled:text-faint" disabled={!tool || !enable.length}
            onClick={() => setRequest({ operation: "enable", folder })}>{t("repository.enable")}</button>
          <button className="text-secondary disabled:text-faint" disabled={!undo.length}
            onClick={() => setRequest({ operation: "undo", folder })}>{t("repository.undo")}</button>
        </div>
      </section>
    );
  }

  function message(current: Request) {
    const { folder, operation, changes } = current;
    if (changes) {
      const count = (status: string) => changes.filter((item) => item.status === status).length;
      return t("repository.summary", {
        added: count("added"), updated: count("updated"), removed: count("removed"), conflicts: count("conflict"),
      });
    }

    const batch = batchMembers(folder.members, toolKey, readBatch(folder.path, toolKey));
    const members = operation === "enable" || operation === "undo" ? batch[operation] : folder.members;
    const target = operation === "preset" ? viewedPreset?.name : tool?.display_name;
    return t(`repository.confirm_${operation}`, { target, count: members.length });
  }

  if (!folders.length && !request && !isChecking) return null;

  return (
    <div className="col-span-full mb-2">
      <div className="mb-2 flex items-center gap-2 text-[12px] text-muted">
        <Settings2 size={14} /> {t("repository.target")}
        <select className="app-input py-1" value={toolKey} onChange={(event) => selectTool(event.target.value)}>
          {!tool && <option value="">{t("repository.noTool")}</option>}
          {available.map((item) => <option value={item.key} key={item.key}>{item.display_name}</option>)}
        </select>
        <span>{t("repository.browse")}</span>
      </div>
      <div className={isGrid ? "grid grid-cols-2 gap-3 lg:grid-cols-3" : "flex flex-col gap-2"}>
        {folders.map(renderFolder)}
      </div>
      {request && <ConfirmDialog open lockWhileRunning tone={request.operation === "remove" ? "danger" : "warning"}
        title={request.folder.title + " · " + t(`repository.${request.operation}`)}
        confirmLabel={request.operation === "remove" ? t("common.delete") : t("common.confirm")}
        message={message(request)} onClose={close} onConfirm={confirm}
        details={request.changes?.filter((item) => item.status !== "unchanged")
          .map((item) => t(`repository.status_${item.status}`) + " · " + item.path)} />}
    </div>
  );
}
