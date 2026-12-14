/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useEffect, useState, useRef, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Star, X, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useApp } from "./AppContext";
import { getErrorMessage } from "../lib/error";
import * as api from "../lib/tauri";
import {
  applyDeployment, canSkipPreview, getDeployment, isTemporary, pinnedAfter, previewDeployment,
  type Deployment, type ChangeRequest, type Preview, type Scope,
} from "../lib/exclusive";

//#region State and actions
type Panel = "first" | "preview" | "manual" | "folder" | "settings";
type Completed = () => Promise<void> | void;
const button = "app-button-secondary text-[12px] px-2 py-1 rounded-md hover:bg-surface-hover disabled:opacity-50";
const primary = "rounded-md bg-accent px-3 py-1.5 text-[13px] text-white disabled:opacity-50";

function useController() {
  const { t } = useTranslation();
  const app = useApp();
  const navigate = useNavigate();
  const [selected, setSelected] = useState(() => localStorage.getItem("deployment.agent") || "codex");
  const agents = app.tools.filter((agent) => agent.enabled && agent.installed);
  const agent = agents.find((item) => item.key === selected) ?? agents[0];
  const tool = agent?.key ?? "";
  const [loaded, setLoaded] = useState<{ tool: string; status: Deployment }>();
  const state = loaded?.tool === tool ? loaded.status : undefined;
  const [panel, setPanel] = useState<Panel>();
  const [draft, setDraft] = useState<Preview>();
  const [scope, setScope] = useState<Scope>("all");
  const [pins, setPins] = useState<string[]>([]);
  const [preset, setPreset] = useState("");
  const [ids, setIds] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [backup, setBackup] = useState(true);
  const [skip, setSkip] = useState(() => localStorage.getItem("deployment.skip") === "yes");
  const [direct, setDirect] = useState(() => localStorage.getItem("deployment.direct") !== "no");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const completion = useRef<Completed | null>(null);
  const pending = useRef(false);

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
    completion.current = null;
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
    if (plan.request.action === "switch" && !plan.before.exclusive && backup && plan.before.installed.length) {
      const title = t("deployment.saved") + " · " + plan.request.tool + " · " + new Date().toLocaleString();
      const saved = await api.createPreset(title);
      await addMembers(saved.id, plan.before.installed);
      setBackup(false);
    }

    await applyDeployment(plan);
    const completed = completion.current;
    close();
    setRevision((previous) => previous + 1);

    if (["switch", "undo", "exit"].includes(plan.request.action)) {
      if (plan.next.preset) {
        app.setViewedPresetId(plan.next.preset);
      }
      openScope(plan.next.exclusive ? "live" : "all");
    }

    toast.success(t("deployment.updated"));
    await app.refreshAppData();
    await completed?.();
  }

  async function preview(request: ChangeRequest) {
    const plan = await previewDeployment(request);
    if (skip && canSkipPreview(plan)) {
      await commit(plan);
      return;
    }

    setDraft(plan);
    setPanel("preview");
  }

  function switchTo(id: string | null) {
    if (!state) return;
    if (!state.exclusive) {
      setPins(state.pins);
      setPreset(id ?? "");
      setBackup(true);
      setPanel("first");
      return;
    }

    void perform(() => preview({ tool, action: "switch", preset: id }));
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

  /** Ask once for a batch, including manual installs targeting another agent. */
  async function intercept(key: string, members: string[], done: Completed) {
    const current = await getDeployment(key);
    if (!current.exclusive || members.length === 0) return false;

    setTarget(key);
    setIds(members);
    setPreset(current.preset ?? "");
    setPins(current.pins);
    completion.current = done;
    setPanel("manual");
    return true;
  }

  async function submitFolder() {
    const id = preset || (await api.createPreset(name.trim())).id;
    await addMembers(id, ids);
    close();
    toast.success(t("repository.done"));
  }

  async function manual(choice: "pins" | "temporary" | "append") {
    if (choice === "append") {
      await preview({ action: "append", tool: target, preset, extra: ids });
      return;
    }

    if (choice === "pins") {
      await preview({ action: "pins", tool: target, pins: pinnedAfter(pins, ids, true) });
      return;
    }
    await preview({ action: "temporary", tool: target, extra: ids });
  }

  return {
    tool, agents, agent, state, selectTool, scope, setScope, openScope, togglePins, switchTo,
    direct, setDirect, busy, panel, setPanel, close, perform, preview, draft, commit, skip, setSkip,
    preset, setPreset, backup, setBackup, pins, setPins, folder, submitFolder, name, setName,
    intercept, manual, target, ids,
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
export function DeploymentControls() {
  const { t } = useTranslation();
  const { viewedPreset, presets } = useApp();
  const { state, agents, agent, tool, selectTool, openScope, switchTo, busy, setPanel } = useDeployment();
  if (!agent) return null;
  const title = presets.find((item) => item.id === state?.preset)?.name;
  const current = state?.preset ? title ?? t("deployment.missing") : t("deployment.only");

  return <section className="mb-3 space-y-1.5 px-1 text-[12px]">
    <div className="flex items-center gap-1">
      <select aria-label={t("deployment.target")} className="app-input min-w-0 flex-1 py-1" value={tool}
        disabled={busy} onChange={(event) => selectTool(event.target.value)}>
        {agents.map((item) => <option key={item.key} value={item.key}>{item.display_name}</option>)}
      </select>
      <button className={button} onClick={() => setPanel("settings")} title={t("deployment.policy")}>
        <ShieldCheck size={16} />
      </button>
    </div>
    <div className="app-segmented flex">
      <button className={"app-segmented-button flex-1 " + (!state?.exclusive ? "app-segmented-button-active" : "")}
        disabled={!state?.exclusive || busy} onClick={() => setPanel("settings")}>{t("deployment.stack")}</button>
      <button className={"app-segmented-button flex-1 " + (state?.exclusive ? "app-segmented-button-active" : "")}
        disabled={!state || busy} onClick={() => switchTo(viewedPreset?.id ?? null)}>{t("deployment.exclusive")}</button>
    </div>
    {state?.exclusive && <button className="block w-full truncate text-left text-emerald-500"
      title={current} onClick={() => openScope("live")}>● {current}</button>}
    <div className="flex justify-between text-secondary">
      <button className="flex items-center gap-1" onClick={() => openScope("pinned")}>
        <Star size={13} className="text-amber-500" />{t("deployment.pinned")} {state?.pins.length}
      </button>
      <button onClick={() => openScope("live")}>{t("deployment.live")} {state?.installed.length}</button>
    </div>
  </section>;
}

export function DeploymentBar() {
  const { t } = useTranslation();
  const { presets, viewedPreset, managedSkills } = useApp();
  const { state, agent, tool, busy, perform, preview, switchTo, setPanel } = useDeployment();
  if (!state || !agent) return null;
  const active = presets.find((item) => item.id === state.preset);
  const overlap = state.members.filter((id) => state.pins.includes(id)).length;
  const changed = (state.preset && !active) || managedSkills.some((skill) => isTemporary(state, skill.id))
    || [...state.members, ...state.pins].some((id) => !state.installed.includes(id));
  const activeTitle = state.preset ? active?.name ?? t("deployment.missing") : t("deployment.only");

  return <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-[12px] text-secondary">
    <button className="font-medium text-primary" onClick={() => setPanel("settings")}>{agent.display_name} · {t(state.exclusive ? "deployment.exclusive" : "deployment.stack")}</button>
    {state.exclusive && <span className="text-emerald-500">● {activeTitle}</span>}
    <span title={t("deployment.counts", { count: overlap })}>{t("deployment.pinned")} {state.pins.length} · Preset {state.members.length} · {t("deployment.live")} {state.installed.length}</span>
    {changed && <span className="text-amber-500">{t("deployment.changed")}</span>}
    {state.interrupted && <span className="text-amber-500">{t("deployment.warning")}</span>}
    <div className="ml-auto flex flex-wrap gap-1">
      {viewedPreset && <button className={button} disabled={busy} onClick={() => switchTo(viewedPreset.id)}>
        {t(state.preset === viewedPreset.id ? "deployment.again" : "deployment.switch")} · {viewedPreset.name}
      </button>}
      <button className={button} disabled={busy} onClick={() => switchTo(null)}>{t("deployment.only")}</button>
      {state.undo && <button className={button} disabled={busy} onClick={() => void perform(() => preview({ action: "undo", tool }))}>{t("deployment.undo")}</button>}
      {state.exclusive && <button className={button} disabled={busy} onClick={() => void perform(() => preview({ action: "exit", tool }))}>{t("deployment.exit")}</button>}
    </div>
  </div>;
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
    {isTemporary(state, id) && t("deployment.temp")}
  </button>;
}
//#endregion

//#region Preview and setup dialogs
function ChangeList({ plan }: { plan: Preview }) {
  const { managedSkills, presets } = useApp();
  const { t } = useTranslation();
  const { skip, setSkip } = useDeployment();
  const names = new Map(managedSkills.map((skill) => [skill.id, skill.name]));
  const groups = [
    ["add", plan.add, "text-emerald-500"],
    ["remove", plan.remove, "text-red-500"],
    ["pinned", plan.keep.filter((id) => plan.next.pins.includes(id)), "text-amber-500"],
    ["keep", plan.keep.filter((id) => !plan.next.pins.includes(id)), "text-secondary"],
  ] as const;
  const title = presets.find((item) => item.id === plan.next.preset)?.name
    ?? t(plan.next.exclusive ? "deployment.only" : "deployment.stack");

  return <>
    <div className="break-all text-[12px] text-muted">{plan.request.tool} · {plan.root}</div>
    <div className="font-medium text-primary">{title} · {t("deployment.live")} {plan.before.installed.length} → {plan.add.length + plan.keep.length} · {t("deployment.pinned")} {plan.before.pins.length} → {plan.next.pins.length}</div>
    {plan.request.action === "exit" && <p>{t("deployment.exitnote")}</p>}
    {plan.request.action === "switch" && !plan.next.members.length && <p className="text-amber-500">{t("deployment.empty")}</p>}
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
    {canSkipPreview(plan) && <Preference value={skip} update={setSkip} name="skip" />}
  </>;
}

function Preference({ value, update, name }: { value: boolean; update: (checked: boolean) => void; name: "skip" | "direct" }) {
  const { t } = useTranslation();
  return <label className="flex items-center gap-2">
    <input type="checkbox" checked={value} onChange={(event) => {
      update(event.target.checked);
      localStorage.setItem("deployment." + name, event.target.checked ? "yes" : "no");
    }} />
    {t(name === "direct" ? "deployment.click" : "deployment.skip")}
  </label>;
}

function InitialPins() {
  const { managedSkills } = useApp();
  const { t } = useTranslation();
  const { state, pins, setPins, backup, setBackup } = useDeployment();
  if (!state) return null;
  const names = new Map(managedSkills.map((skill) => [skill.id, skill.name]));

  return <>
    <p>{t("deployment.hint")}</p>
    <div className="flex items-center gap-2">
      <button className={button} onClick={() => setPins(pinnedAfter(pins, state.installed, true))}>{t("deployment.all")}</button>
      <button className={button} onClick={() => setPins([])}>{t("deployment.clear")}</button>
      <span>{t("deployment.pinned")} {pins.length}</span>
    </div>
    <div className="max-h-56 overflow-auto rounded-lg border border-border-subtle p-2">
      {[...new Set([...state.installed, ...state.pins])].map((id) => <label key={id} className="flex items-center gap-2 py-1">
        <input type="checkbox" checked={pins.includes(id)} onChange={(event) => setPins(pinnedAfter(pins, [id], event.target.checked))} />
        {names.get(id) ?? id}
      </label>)}
    </div>
    {state.installed.length > 0 && <label className="flex items-center gap-2">
      <input type="checkbox" checked={backup} onChange={(event) => setBackup(event.target.checked)} />
      {t("deployment.backup")}
    </label>}
  </>;
}

function PolicyDialog() {
  const { t } = useTranslation();
  const { presets } = useApp();
  const {
    panel, close, busy, state, draft, perform, commit, preview, tool, pins, preset, setPreset,
    name, setName, submitFolder, manual, target, ids, direct, setDirect, skip, setSkip,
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
  const titles = { first: "choose", settings: "policy", preview: draft?.request.action ?? "switch", manual: "manual", folder: "folder" };
  const showApply = panel === "first" || panel === "preview" || panel === "folder";
  const agent = panel === "manual" ? target : draft?.request.tool ?? tool;

  async function confirm() {
    if (panel === "first") {
      await preview({ action: "switch", tool, pins, preset: preset || null });
    } else if (panel === "folder") {
      await submitFolder();
    } else if (draft) {
      await commit(draft);
    }
  }

  return <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 p-4">
    <div role="dialog" aria-modal="true" aria-labelledby="deployment-title"
      className="max-h-[86vh] w-full max-w-[520px] overflow-y-auto rounded-xl border border-border bg-surface p-5 text-[13px] text-secondary shadow-2xl">
      <div className="mb-4 flex items-center justify-between">
        <h2 id="deployment-title" className="font-semibold text-primary">{t("deployment." + titles[panel])} · {agent}</h2>
        <button disabled={busy} onClick={close} aria-label={t("deployment.cancel")}><X size={16} /></button>
      </div>
      <fieldset className="space-y-3" disabled={busy}>
        {panel === "settings" && <>
          <Preference name="direct" value={direct} update={setDirect} />
          <Preference name="skip" value={skip} update={setSkip} />
          {state?.exclusive && <button className={button} onClick={() => void perform(() => preview({ tool, action: "exit" }))}>{t("deployment.exit")}</button>}
        </>}
        {panel === "first" && <InitialPins />}
        {panel === "manual" && <div className="grid gap-2">
          {(["temporary", "append", "pins"] as const).map((choice) => <button key={choice}
            className={button} disabled={!preset && choice === "append"} onClick={() => void perform(() => manual(choice))}>
            {t(choice === "pins" ? "deployment.pin" : "deployment." + choice)} · {ids.length}
          </button>)}
        </div>}
        {panel === "folder" && <>
          <select className="app-input w-full" value={preset} onChange={(event) => setPreset(event.target.value)}>
            {presets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            <option value="">{t("deployment.new")}</option>
          </select>
          {!preset && <input className="app-input w-full" placeholder={t("preset.name")} value={name} onChange={(event) => setName(event.target.value)} />}
        </>}
        {panel === "preview" && draft && <ChangeList plan={draft} />}
        {showApply && <div className="flex justify-end gap-2 pt-2">
          <button className={button} onClick={close}>{t("deployment.cancel")}</button>
          <button className={primary} disabled={panel === "folder" && !preset && !name.trim()} onClick={() => void perform(confirm)}>
            {t(panel === "first" ? "deployment.next" : "deployment.confirm")}
          </button>
        </div>}
      </fieldset>
    </div>
  </div>;
}
//#endregion
