// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { DeploymentProvider } from "../src/context/DeploymentContext";
import { MySkills } from "../src/views/MySkills";
import { batchMembers, directoryContents } from "../src/lib/repositoryTree";
import type { ManagedSkill, SkillTarget } from "../src/lib/tauri";

const source = "https://github.com/jnMetaCode/agency-agents-zh";
const paths = ["game/unity/economy.md", "game/design.md", "testing/performance.md"];
const members = paths.map((path, index) => ({
  id: String(index), name: "role-" + index, central_path: "/library/" + path,
  source_type: "repository", source_ref: source, source_subpath: path,
  targets: [], tags: [], preset_ids: [], enabled: true, status: "ok",
} as unknown as ManagedSkill));
const independent = { ...members[0], id: "solo", name: "solo", source_type: "import", source_ref: null };
const library = [...members, independent];
const tools = [{ key: "codex", display_name: "Codex", enabled: true, installed: true }];
const refresh = async () => {};
const install = vi.fn(async (id: string) => {
  members[Number(id)].targets = [{ tool: "codex", id: "batch-" + id } as SkillTarget];
});
const remove = vi.fn(async (id: string) => {
  members[Number(id)].targets = [];
});

vi.mock("../src/context/AppContext", () => ({
  useApp: () => ({
    managedSkills: library, tools, projects: [], refreshTools: refresh,
    refreshManagedSkills: refresh, refreshPresets: refresh,
  }),
  useOptionalApp: () => null,
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../src/lib/tauri", () => ({
  getSettings: async () => null, gitBackupStatus: async () => null,
  getAllTags: async () => [], gitBackupPendingConflicts: async () => [],
  getManagedSkills: async () => library,
  syncSkillToTool: (id: string) => install(id),
  unsyncSkillFromTool: (id: string) => remove(id),
}));

it("keeps independent items outside the tree and scopes recursive search", () => {
  const result = directoryContents(library, [], false);
  expect(result.leaves).toEqual([independent]);
  expect(result.folders).toHaveLength(1);
  expect(directoryContents(library, [source, "game"], true).leaves).toEqual(members.slice(0, 2));
  expect(directoryContents(library, [source, "game"], false).leaves).toEqual([members[1]]);
});

it("keeps forks and copied roles separate and includes every descendant", () => {
  const fork = { ...members[0], id: "fork", source_ref: "https://github.com/other/agency-agents-zh" };
  const result = directoryContents([...library, fork], [], false);

  expect(result.folders.map((folder) => folder.members.length)).toEqual([3, 1]);
  expect(result.leaves.map((skill) => skill.id)).toEqual(["solo"]);
  const all = result.folders[0].members.map((skill) => ({ ...skill, targets: [] }));
  expect(batchMembers(all, "codex", new Set()).enable).toHaveLength(3);
});

it("never undoes a manually reinstalled target", () => {
  const changed = { ...members[0], targets: [{ id: "manual", tool: "codex" } as SkillTarget] };
  const batch = batchMembers([changed], "codex", new Set(["old"]));
  expect(batch.undo).toHaveLength(0);
  expect(batch.enable).toHaveLength(0);
});

it.each(["grid", "list"])("browses safely and enables only descendants in %s", async (mode) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  localStorage.setItem("skills-manager.skillViewMode", mode);
  vi.clearAllMocks();
  members[1].targets = [{ id: "before", tool: "codex" } as SkillTarget];

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find((item) =>
      item.title === label || item.textContent === label);
    expect(button, label).toBeTruthy();
    await act(async () => button!.click());
  };

  try {
    await act(async () => root.render(<MemoryRouter><DeploymentProvider><MySkills /></DeploymentProvider></MemoryRouter>));
    expect(container.querySelector('[title="role-0"]')).toBeNull();
    expect(container.querySelector('[title="solo"]')).toBeTruthy();
    await click("agency-agents-zh");
    expect(install).not.toHaveBeenCalled();

    await click("repository.enable");
    expect(install).not.toHaveBeenCalled();
    await click("common.confirm");
    expect(install.mock.calls).toEqual([["0"]]);

    await click("repository.undo");
    await click("common.confirm");
    expect(remove.mock.calls).toEqual([["0"]]);
    expect(members[1].targets[0].id).toBe("before");
    await click("game");
    await click("unity");
    expect(container.querySelector('[title="role-0"]')).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
