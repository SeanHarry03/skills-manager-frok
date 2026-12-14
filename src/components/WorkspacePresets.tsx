import { useEffect, useState } from "react";
import { Check, Settings2, Star } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useApp } from "../context/AppContext";
import { useDeployment } from "../context/DeploymentContext";
import { getDeployment, isTemporary, type Deployment } from "../lib/exclusive";
import { getErrorMessage } from "../lib/error";
import { getPresetIconOption } from "../lib/presetIcons";
import type { Preset } from "../lib/tauri";
import { PresetBar, type PresetBarProps } from "./PresetBar";

const actionClass = "rounded-md px-2 py-1 text-[12px] text-secondary hover:bg-surface-hover disabled:opacity-50";

/** Overview actions can change stacking agents only. Never infer their policy from the last visited agent. */
export function OverviewPresets(props: PresetBarProps) {
  const { t } = useTranslation();
  const { tools } = useApp();
  const { agentKeys, managedSkills } = props;
  const [snapshot, setSnapshot] = useState<{
    keys: string[];
    source: PresetBarProps["managedSkills"];
    policies?: Map<string, Deployment>;
    error?: string;
  }>();

  useEffect(() => {
    let disposed = false;

    Promise.all(agentKeys.map(async (key) => [key, await getDeployment(key)] as const))
      .then((entries) => {
        if (!disposed) {
          setSnapshot({ keys: agentKeys, source: managedSkills, policies: new Map(entries) });
        }
      })
      .catch((reason) => {
        if (!disposed) {
          setSnapshot({ keys: agentKeys, source: managedSkills, error: getErrorMessage(reason, t("common.error")) });
        }
      });

    return () => { disposed = true; };
  }, [agentKeys, managedSkills, t]);

  const current = snapshot?.keys === agentKeys && snapshot.source === managedSkills;
  const { error, policies } = current ? snapshot : {};
  if (error) return <span role="alert" className="text-[12px] text-red-500">{error}</span>;
  if (!policies) return <span className="text-[12px] text-muted">{t("deployment.loading")}</span>;
  const stacked = agentKeys.filter((key) => policies.get(key)?.exclusive === false);
  const excluded = tools.filter((tool) => policies.get(tool.key)?.exclusive).map((tool) => tool.display_name);

  return <>
    {excluded.length > 0 && <p className="text-[12px] text-muted">
      {t("deployment.excluded", { agents: excluded.join(", ") })}
    </p>}
    {stacked.length > 0 && <PresetBar {...props} agentKeys={stacked}
      isPinned={(id, key) => policies.get(key)?.pins.includes(id) ?? false} />}
  </>;
}

/** A checkmark here represents the applied preset ID, even if two presets share all members. */
function ExclusiveChoices({ presets }: { presets: Preset[] }) {
  const { t } = useTranslation();
  const { state, busy, switchTo } = useDeployment();
  if (!state) return null;

  return <div className="flex min-w-0 flex-wrap items-center gap-1.5">
    <span className="text-[12px] text-muted">{t("sidebar.presets")}</span>
    {presets.map((preset) => {
      const selected = state.preset === preset.id;
      const { icon: Icon, activeClass } = getPresetIconOption(preset);
      const style = selected ? activeClass : "border-border-subtle text-secondary hover:bg-surface-hover";

      return <button key={preset.id} disabled={busy} aria-pressed={selected}
        onClick={() => switchTo(preset.id)}
        title={selected ? t("deployment.again") : preset.description || preset.name}
        className={"inline-flex max-w-full items-center gap-1 rounded-full border px-2.5 py-1 text-[12px] " + style}>
        <Icon size={13} /><span className="truncate">{preset.name}</span>
        {selected && <Check size={13} />}
      </button>;
    })}
    <button disabled={busy} aria-pressed={!state.preset} className={actionClass} onClick={() => switchTo(null)}>
      {t("deployment.only")} {!state.preset && "✓"}
    </button>
  </div>;
}

/** The route is authoritative. Keep controls disabled while the new agent is loading. */
export function WorkspacePresets(props: PresetBarProps) {
  const { t } = useTranslation();
  const { viewedPreset, managedSkills } = useApp();
  const { tool, state, busy, openScope, switchTo, perform, preview, setPanel } = useDeployment();
  if (!state || tool !== props.agentKeys[0]) {
    return <span className="text-[12px] text-muted">{t("deployment.loading")}</span>;
  }

  const hasDrift = managedSkills.some((skill) => isTemporary(state, skill.id))
    || [...state.members, ...state.pins].some((id) => !state.installed.includes(id));
  const activeClass = "app-segmented-button app-segmented-button-active";
  const idleClass = "app-segmented-button";

  return <div className="space-y-2" data-agent={tool}>
    <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
      <div className="app-segmented">
        <button className={state.exclusive ? idleClass : activeClass} aria-pressed={!state.exclusive}
          disabled={busy || !state.exclusive} onClick={() => void perform(() => preview({ tool, action: "exit" }))}
          title={t("deployment.exitnote")}>{t("deployment.stack")}</button>
        <button className={state.exclusive ? activeClass : idleClass} aria-pressed={state.exclusive}
          disabled={busy || state.exclusive} onClick={() => switchTo(viewedPreset?.id ?? null)}>
          {t("deployment.exclusive")}
        </button>
      </div>
      <button className={"inline-flex items-center gap-1 " + actionClass} onClick={() => openScope("pinned")}>
        <Star size={13} className="text-amber-500" />{t("deployment.pinned")} {state.pins.length}
      </button>
      <span className="text-muted">{t("deployment.live")} {state.installed.length}</span>
      {hasDrift && <span className="text-amber-500">{t("deployment.changed")}</span>}
      {state.interrupted && <span className="text-amber-500">{t("deployment.warning")}</span>}
      <div className="ml-auto flex items-center gap-1">
        {state.undo && <button className={actionClass} disabled={busy}
          onClick={() => void perform(() => preview({ tool, action: "undo" }))}>{t("deployment.undo")}</button>}
        {state.exclusive && <button className={actionClass} disabled={busy}
          onClick={() => void perform(() => preview({ tool, action: "exit" }))}>{t("deployment.exit")}</button>}
        <button className={actionClass} title={t("deployment.policy")} onClick={() => setPanel("settings")}>
          <Settings2 size={15} />
        </button>
      </div>
    </div>
    {state.exclusive
      ? <ExclusiveChoices presets={props.presets} />
      : <PresetBar {...props} isPinned={(id) => state.pins.includes(id)} />}
  </div>;
}
