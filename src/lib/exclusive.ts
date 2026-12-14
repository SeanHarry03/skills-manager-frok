import { invoke } from "@tauri-apps/api/core";

export type Scope = "all" | "enabled" | "available" | "live" | "off" | "pinned";

export interface Policy {
  exclusive: boolean;
  preset: string | null;
  members: string[];
  pins: string[];
}

export interface Deployment extends Policy {
  installed: string[];
  undo: boolean;
  interrupted: boolean;
  records: Record<string, string>;
}

export interface ChangeRequest {
  action: "switch" | "pins" | "undo" | "exit" | "temporary" | "append";
  tool: string;
  preset?: string | null;
  pins?: string[];
  extra?: string[];
}

export interface Preview {
  request: ChangeRequest;
  before: Deployment;
  next: Policy;
  add: string[];
  remove: string[];
  keep: string[];
  root: string;
}

export const getDeployment = (tool: string) => invoke<Deployment>("deployment_status", { tool });
export const previewDeployment = (request: ChangeRequest) => invoke<Preview>("plan_deployment", { request });
export const applyDeployment = (preview: Preview) => invoke<void>("commit_deployment", { preview });

/** Only explicit, nonempty switches qualify for the saved shortcut. */
export function canSkipPreview(plan: Preview) {
  return plan.request.action === "switch" && plan.before.exclusive && !plan.before.interrupted
    && !!plan.next.preset && plan.next.members.length > 0 && !plan.request.pins;
}

export function pinnedAfter(pins: string[], ids: string[], shouldPin: boolean) {
  const selected = new Set(ids);
  if (shouldPin) return [...new Set([...pins, ...ids])];

  return pins.filter((id) => !selected.has(id));
}

export function isTemporary(state: Deployment | undefined, id: string) {
  return state?.exclusive && state.installed.includes(id) && !state.pins.includes(id) && !state.members.includes(id);
}
