import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useDeployment } from "../context/DeploymentContext";
import { getDeployment, type Deployment } from "../lib/exclusive";
import { getErrorMessage } from "../lib/error";
import { PresetBar, type PresetBarProps } from "./PresetBar";

/** Resolve pin protection independently for each agent before enabling batch actions. */
export function OverviewPresets(props: PresetBarProps) {
  const { t } = useTranslation();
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
  return <PresetBar {...props}
    isPinned={(id, key) => policies.get(key)?.pins.includes(id) ?? false} />;
}

/** The route is authoritative. Wait for the corresponding pins before showing actions. */
export function WorkspacePresets(props: PresetBarProps) {
  const { t } = useTranslation();
  const { tool, state, openScope } = useDeployment();

  if (!state || tool !== props.agentKeys[0]) {
    return <span className="text-[12px] text-muted">{t("deployment.loading")}</span>;
  }

  const hasMissingPins = state.pins.some((id) => !state.installed.includes(id));

  return <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-agent={tool}>
    <PresetBar {...props} isPinned={(id) => state.pins.includes(id)} />
    <button type="button" className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-secondary hover:bg-surface-hover"
      onClick={() => openScope("pinned")}>
      <Star size={13} className="text-amber-500" />{t("deployment.pinned")} {state.pins.length}
    </button>
    <span className="text-[12px] text-muted">{t("deployment.live")} {state.installed.length}</span>
    {hasMissingPins && <span className="text-[12px] text-amber-500">{t("deployment.changed")}</span>}
  </div>;
}
