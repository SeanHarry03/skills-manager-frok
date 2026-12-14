// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../src/components/ConfirmDialog";
import { OverviewPresets, WorkspacePresets } from "../src/components/WorkspacePresets";
import type { PresetBarProps } from "../src/components/PresetBar";
import type { ManagedSkill, Preset } from "../src/lib/tauri";

const controller = vi.hoisted(() => ({
  tool: "codex",
  state: { pins: ["alpha"], installed: ["alpha"] },
}));
vi.mock("../src/context/DeploymentContext", () => ({ useDeployment: () => controller }));
vi.mock("../src/lib/exclusive", () => ({
  getDeployment: async (tool: string) => ({ pins: tool === "codex" ? ["alpha"] : [] }),
}));
vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

let container: HTMLDivElement;
let root: Root;
let props: PresetBarProps;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  localStorage.clear();

  const presets = ["daily", "debug"].map((id) => ({ id, name: id, icon: null }) as Preset);
  const managedSkills = ["alpha", "beta"].map((id) => ({ id, preset_ids: ["daily", "debug"] }) as ManagedSkill);
  props = {
    presets, managedSkills, agentKeys: ["codex"], existsInWorkspace: () => true,
    onAddSkill: vi.fn(), onRemoveSkill: vi.fn(), onComplete: vi.fn(),
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function findButton(title: string) {
  const match = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.trim() === title);
  if (!match) throw new Error("Missing button " + title);
  return match;
}

it("keeps identical groups independently selectable without mode buttons", async () => {
  await act(async () => root.render(<WorkspacePresets {...props} />));
  expect(container.textContent).not.toMatch(/deployment\.(stack|exclusive|undo|exit|policy)/);

  await act(async () => findButton("daily").click());
  expect(findButton("daily").getAttribute("aria-pressed")).toBe("false");
  expect(findButton("debug").getAttribute("aria-pressed")).toBe("true");
  expect(props.onRemoveSkill).not.toHaveBeenCalled();

  await act(async () => findButton("debug").click());
  expect(props.onRemoveSkill).toHaveBeenCalledExactlyOnceWith(props.managedSkills[1], "codex");
});

it("keeps shared skills until the last selected preset is turned off", async () => {
  const [daily, shared] = props.managedSkills;
  daily.preset_ids = ["daily"];
  const debug = { id: "gamma", preset_ids: ["debug"] } as ManagedSkill;
  props.managedSkills.push(debug);
  const installed = new Set(["alpha", "beta", "gamma"]);
  props.existsInWorkspace = (skill) => installed.has(skill.id);
  props.onRemoveSkill = async (skill) => {
    installed.delete(skill.id);
  };

  await act(async () => root.render(<WorkspacePresets {...props} />));
  await act(async () => findButton("debug").click());
  expect(installed).toEqual(new Set(["alpha", shared.id]));
  expect(findButton("daily").getAttribute("aria-pressed")).toBe("true");

  await act(async () => findButton("daily").click());
  expect(installed).toEqual(new Set(["alpha"]));
});

it("does not select a subset implicitly, and remembers a choice across remounts", async () => {
  props.managedSkills[1].preset_ids = ["daily"];
  const installed = new Set<string>();
  props.existsInWorkspace = (skill) => installed.has(skill.id);
  props.onAddSkill = async (skill) => {
    installed.add(skill.id);
  };

  await act(async () => root.render(<WorkspacePresets {...props} />));
  await act(async () => findButton("daily").click());
  await act(async () => root.render(<WorkspacePresets key="return" {...props} />));
  expect(findButton("daily").getAttribute("aria-pressed")).toBe("true");
  expect(findButton("debug").getAttribute("aria-pressed")).toBe("false");

  await act(async () => findButton("debug").click());
  expect(findButton("debug").getAttribute("aria-pressed")).toBe("true");
});

it("does not turn an unchecked preset partial when only its pin remains", async () => {
  props.managedSkills[0].preset_ids = ["daily"];
  props.managedSkills.push({ id: "gamma", preset_ids: ["debug"] } as ManagedSkill);
  const installed = new Set(["alpha", "beta", "gamma"]);
  props.existsInWorkspace = (skill) => installed.has(skill.id);
  props.onRemoveSkill = async (skill) => {
    installed.delete(skill.id);
  };

  await act(async () => root.render(<WorkspacePresets {...props} />));
  await act(async () => findButton("daily").click());
  await act(async () => findButton("debug").click());
  await act(async () => root.render(<WorkspacePresets key="return" {...props} />));
  expect(installed).toEqual(new Set(["alpha"]));
  expect(findButton("daily").getAttribute("aria-pressed")).toBe("false");
  expect(container.textContent).not.toContain("1/2");
});

it("does not expose stale controls during a route change", async () => {
  await act(async () => root.render(<WorkspacePresets {...props} agentKeys={["cursor"]} />));
  expect(container.querySelector("button")).toBeNull();
});

it("keeps pins only on their respective agents in the overview", async () => {
  props.agentKeys = ["codex", "cursor"];
  props.presets = props.presets.slice(0, 1);
  await act(async () => root.render(<OverviewPresets {...props} />));
  await act(async () => findButton("daily").click());

  expect(props.onRemoveSkill).toHaveBeenCalledTimes(3);
  expect(props.onRemoveSkill).not.toHaveBeenCalledWith(props.managedSkills[0], "codex");
  expect(props.onRemoveSkill).toHaveBeenCalledWith(props.managedSkills[0], "cursor");
});

it("keeps the real deployment state after an unsuccessful batch", async () => {
  props.presets = props.presets.slice(0, 1);
  props.onRemoveSkill = vi.fn().mockRejectedValue(new Error("busy"));
  await act(async () => root.render(<WorkspacePresets {...props} />));
  await act(async () => findButton("daily").click());

  expect(findButton("daily").getAttribute("aria-pressed")).toBe("true");
});

it("keeps the delete dialog open and shows the server reason", async () => {
  const onClose = vi.fn();
  const onConfirm = vi.fn().mockRejectedValue({ kind: "database", message: "In use by codex" });
  await act(async () => root.render(
    <ConfirmDialog open message="Delete?" onConfirm={onConfirm} onClose={onClose} />
  ));

  await act(async () => findButton("common.delete").click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("In use by codex");
  expect(onClose).not.toHaveBeenCalled();
  expect(findButton("common.delete").disabled).toBe(false);
});
