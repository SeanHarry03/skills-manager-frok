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
  state: { exclusive: true, preset: "daily", pins: ["alpha"], members: ["alpha"], installed: ["alpha"] },
  switchTo: vi.fn(),
}));
vi.mock("../src/context/DeploymentContext", () => ({ useDeployment: () => controller }));
vi.mock("../src/context/AppContext", () => ({
  useApp: () => ({ managedSkills: [], tools: [{ key: "codex", display_name: "Codex" }] }),
}));
vi.mock("../src/lib/exclusive", () => ({
  getDeployment: async (tool: string) => ({ exclusive: tool === "codex", pins: [] }),
  isTemporary: () => false,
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
  controller.state.exclusive = true;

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

it("switches by preset identity even with identical memberships", async () => {
  await act(async () => root.render(<WorkspacePresets {...props} />));
  expect(findButton("daily").getAttribute("aria-pressed")).toBe("true");
  expect(findButton("debug").getAttribute("aria-pressed")).toBe("false");

  await act(async () => findButton("debug").click());
  expect(controller.switchTo).toHaveBeenCalledWith("debug");
  expect(props.onRemoveSkill).not.toHaveBeenCalled();
  expect(props.onAddSkill).not.toHaveBeenCalled();
});

it("does not expose stale controls during a route change", async () => {
  await act(async () => root.render(<WorkspacePresets {...props} agentKeys={["cursor"]} />));
  expect(container.querySelector("button")).toBeNull();
});

it("keeps pinned skills when deactivating a stacked preset", async () => {
  controller.state.exclusive = false;
  await act(async () => root.render(<WorkspacePresets {...props} />));
  await act(async () => findButton("daily").click());

  expect(props.onRemoveSkill).toHaveBeenCalledExactlyOnceWith(props.managedSkills[1], "codex");
  expect(controller.switchTo).not.toHaveBeenCalled();
});

it("skips exclusive agents in the overview", async () => {
  props.agentKeys = ["codex", "cursor"];
  props.existsInWorkspace = () => false;
  await act(async () => root.render(<OverviewPresets {...props} />));
  await act(async () => findButton("daily").click());

  expect(props.onAddSkill).toHaveBeenCalledTimes(2);
  expect(props.onAddSkill).not.toHaveBeenCalledWith(expect.anything(), "codex");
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
