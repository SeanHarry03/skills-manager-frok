import { invoke } from "@tauri-apps/api/core";

export type Scope = "all" | "enabled" | "available" | "live" | "off" | "pinned";

export interface Policy {
  pins: string[];
}

export interface Deployment extends Policy {
  installed: string[];
  records: Record<string, string>;
}

export interface ChangeRequest {
  action: "pins";
  tool: string;
  pins: string[];
}

export interface Preview {
  request: ChangeRequest;
  before: Deployment;
  next: Policy;
  add: string[];
  keep: string[];
  root: string;
}

export const getDeployment = (tool: string) => invoke<Deployment>("deployment_status", { tool });
export const previewDeployment = (request: ChangeRequest) => invoke<Preview>("plan_deployment", { request });
export const applyDeployment = (preview: Preview) => invoke<void>("commit_deployment", { preview });

export function pinnedAfter(pins: string[], ids: string[], shouldPin: boolean) {
  const selected = new Set(ids);
  if (shouldPin) return [...new Set([...pins, ...ids])];

  return pins.filter((id) => !selected.has(id));
}
