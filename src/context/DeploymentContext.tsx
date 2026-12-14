/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useEffect, useState, useRef, type ReactNode } from "react";
import { useMatch, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Star, X } from "lucide-react";
import { toast } from "sonner";
import { useApp } from "./AppContext";
import { getErrorMessage } from "../lib/error";
import * as api from "../lib/tauri";
import {
  applyDeployment, getDeployment, pinnedAfter, previewDeployment,
  type Deployment, type ChangeRequest, type Preview, type Scope,
} from "../lib/exclusive";

//#region State and actions
type Panel = "preview" | "folder";
const button = "app-button-secondary text-[12px] px-2 py-1 rounded-md hover:bg-surface-hover disabled:opacity-50";
const primary = "rounded-md bg-accent px-3 py-1.5 text-[13px] text-white disabled:opacity-50";

function useController() {
  const { t } = useTranslation();
  const app = useApp();
  const navigate = useNavigate();
  const [selected, setSelected] = useState(() => localStorage.getItem("deployment.agent") || "codex");
  const agents = app.tools.filter((agent) => agent.enabled && agent.installed);
  const codingRoute = useMatch("/global-workspace/:agentKey");
  const lobsterRoute = useMatch("/lobster-workspace/:agentKey");
  const routeKey = codingRoute?.params.agentKey ?? lobsterRoute?.params.agentKey;
  const preferred = agents.find((item) => item.key === selected) ?? agents[0];
  const agent = routeKey ? agents.find((item) => item.key === routeKey) : preferred;
  const tool = agent?.key ?? "";
  const [loaded, setLoaded] = useState<{ tool: string; status: Deployment }>();
  const state = loaded?.tool === tool ? loaded.status : undefined;
  const [panel, setPanel] = useState<Panel>();
  const [draft, setDraft] = useState<Preview>();
  const [scope, setScope] = useState<Scope>("all");
  const [preset, setPreset] = useState("");
  const [ids, setIds] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const pending = useRef(false);

  // Keep library stars and repository batches scoped to the last visited workspace.
  useEffect(() => {
    if (!routeKey || routeKey !== tool) return;

    localStorage.setItem("deployment.agent", tool);
    setSelected(tool);
  }, [routeKey, tool]);

  useEffect(() => {
    if (!tool) return;
    let disposed = false;

    getDeployment(tool).then((status) => {
      if (!disposed) {
        setLoaded({ tool, status });
      }
    }).catch((error) => {
      if (!disposed) {
        toast.error(getErrorMessage(error, t("common.error")));
      }
    });
    return () => { disposed = true; };
  }, [tool, app.managedSkills, revision, t]);

  function selectTool(key: string) {
    localStorage.setItem("deployment.agent", key);
    setSelected(key);
    setScope("all");
  }

  function openScope(value: Scope) {
    app.closeSkillDetail();
    setScope(value);
    navigate("/my-skills", { state: { deploymentScope: value } });
  }

  function close() {
    setPanel(undefined);
    setDraft(undefined);
  }

  /** Serialize previews, commits and follow-up refreshes. */
  async function perform(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);

    try {
      await action();
    } catch (error) {
      toast.error(getErrorMessage(error, t("common.error")));
      setRevision((previous) => previous + 1);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function addMembers(presetId: string, members: string[]) {
    await api.addPresetMembers(presetId, members);
    await Promise.all([app.refreshPresets(), app.refreshManagedSkills()]);
  }

  async function commit(plan: Preview) {
    await applyDeployment(plan);
    close();
    setRevision((previous) => previous + 1);

    toast.success(t("deployment.updated"));
    await app.refreshAppData();
  }

  async function preview(request: ChangeRequest) {
    const plan = await previewDeployment(request);
    setDraft(plan);
    setPanel("preview");
  }

  function togglePins(members: string[], shouldPin: boolean) {
    if (!state) return;
    const updated = pinnedAfter(state.pins, members, shouldPin);
    void perform(() => preview({ tool, action: "pins", pins: updated }));
  }

  function folder(members: string[]) {
    setIds(members);
    setName("");
    setPreset(app.viewedPreset?.id ?? "");
    setPanel("folder");
  }

  async function submitFolder() {
    const id = preset || (await api.createPreset(name.trim())).id;
    await addMembers(id, ids);
    close();
    toast.success(t("repository.done"));
  }

  return {
    tool, agents, agent, state, selectTool, scope, setScope, openScope, togglePins,
    revision, busy, panel, close, perform, draft, commit,
    preset, setPreset, folder, submitFolder, name, setName,
  };
}

type Controller = ReturnType<typeof useController>;
const Context = createContext<Controller | null>(null);
export function useDeployment() {
  const controller = useContext(Context);
  if (!controller) throw new Error("DeploymentProvider missing");
  return controller;
}

export function DeploymentProvider({ children }: { children: ReactNode }) {
  const controller = useController();
  return <Context.Provider value={controller}>{children}<PolicyDialog /></Context.Provider>;
}
//#endregion

//#region Agent and active preset
/** Scope library stars and repository actions without changing any deployment. */
export function LibraryTarget() {
  const { t } = useTranslation();
  const { agents, tool, selectTool, busy } = useDeployment();
  if (!tool) return null;

  return <label className="flex items-center gap-2 text-[12px] text-muted">
    {t("deployment.target")}
    <select className="app-input max-w-[200px] py-1" value={tool}
      disabled={busy} onChange={(event) => selectTool(event.target.value)}>
      {agents.map((item) => <option key={item.key} value={item.key}>{item.display_name}</option>)}
    </select>
  </label>;
}

export function PinButton({ id }: { id: string }) {
  const { t } = useTranslation();
  const { state, agent, togglePins, busy } = useDeployment();
  if (!state || !agent) return null;
  const pinned = state.pins.includes(id);

  return <button type="button" disabled={busy}
    className={"flex items-center gap-1 text-[12px] " + (pinned ? "text-amber-500" : "text-muted hover:text-amber-500")}
    title={t(pinned ? "deployment.unpin" : "deployment.pin") + " · " + agent.display_name}
    onClick={(event) => { event.stopPropagation(); togglePins([id], !pinned); }}>
    <Star size={15} fill={pinned ? "currentColor" : "none"} />
  </button>;
}
//#endregion

//#region Preview and setup dialogs
function ChangeList({ plan }: { plan: Preview }) {
  const { managedSkills } = useApp();
  const { t } = useTranslation();
  const names = new Map(managedSkills.map((skill) => [skill.id, skill.name]));
  const groups = [
    ["add", plan.add, "text-emerald-500"],
    ["pinned", plan.keep.filter((id) => plan.next.pins.includes(id)), "text-amber-500"],
    ["keep", plan.keep.filter((id) => !plan.next.pins.includes(id)), "text-secondary"],
  ] as const;
  return <>
    <div className="break-all text-[12px] text-muted">{plan.request.tool} · {plan.root}</div>
    <div className="font-medium text-primary">{t("deployment.live")} {plan.before.installed.length} → {plan.add.length + plan.keep.length} · {t("deployment.pinned")} {plan.before.pins.length} → {plan.next.pins.length}</div>
    {groups.map(([key, items, color]) => items.length > 0 && <section key={key} className="rounded-lg border border-border-subtle p-2">
      <div className={color}>{t("deployment." + key)} · {items.length}</div>
      <div className="mt-1 max-h-28 overflow-auto break-words text-[12px]">{items.map((id) => names.get(id) ?? id).join(" · ")}</div>
    </section>)}
    {(["pin", "unpin"] as const).map((key) => {
      const isPin = key === "pin";
      const previous = isPin ? plan.before.pins : plan.next.pins;
      const next = isPin ? plan.next.pins : plan.before.pins;
      const changed = next.filter((id) => !previous.includes(id));
      if (!changed.length) return null;

      return <p key={key}>{t("deployment." + key)} · {changed.map((id) => names.get(id)).join(" · ")}</p>;
    })}
    <p className="text-muted">{t("deployment.warn")}</p>
  </>;
}

function PolicyDialog() {
  const { t } = useTranslation();
  const { presets } = useApp();
  const {
    panel, close, busy, draft, perform, commit, tool, preset, setPreset,
    name, setName, submitFolder,
  } = useDeployment();

  useEffect(() => {
    if (!panel) return;
    function escape(event: KeyboardEvent) {
      if (!busy && event.key === "Escape") {
        close();
      }
    }

    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [panel, busy, close]);

  if (!panel) return null;
  const title = panel === "folder" ? "deployment.folder" : "deployment.pins";
  const agent = draft?.request.tool ?? tool;

  async function confirm() {
    if (panel === "folder") {
      await submitFolder();
    } else if (draft) {
      await commit(draft);
    }
  }

  return <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 p-4">
    <div role="dialog" aria-modal="true" aria-labelledby="deployment-title"
      className="max-h-[86vh] w-full max-w-[520px] overflow-y-auto rounded-xl border border-border bg-surface p-5 text-[13px] text-secondary shadow-2xl">
      <div className="mb-4 flex items-center justify-between">
        <h2 id="deployment-title" className="font-semibold text-primary">{t(title)} · {agent}</h2>
        <button disabled={busy} onClick={close} aria-label={t("deployment.cancel")}><X size={16} /></button>
      </div>
      <fieldset className="space-y-3" disabled={busy}>
        {panel === "folder" && <>
          <select className="app-input w-full" value={preset} onChange={(event) => setPreset(event.target.value)}>
            {presets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            <option value="">{t("deployment.new")}</option>
          </select>
          {!preset && <input className="app-input w-full" placeholder={t("preset.name")} value={name} onChange={(event) => setName(event.target.value)} />}
        </>}
        {panel === "preview" && draft && <ChangeList plan={draft} />}
        <div className="flex justify-end gap-2 pt-2">
          <button className={button} onClick={close}>{t("deployment.cancel")}</button>
          <button className={primary} disabled={panel === "folder" && !preset && !name.trim()} onClick={() => void perform(confirm)}>
            {t("deployment.confirm")}
          </button>
        </div>
      </fieldset>
    </div>
  </div>;
}
//#endregion
