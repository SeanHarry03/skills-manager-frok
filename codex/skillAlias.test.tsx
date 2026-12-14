// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { DeploymentProvider } from "../src/context/DeploymentContext";
import { MySkills } from "../src/views/MySkills";

const library = ["alpha", "beta"].map(id => ({
  id, name: "debug", central_path: "/skills/" + id, description: "", source_type: "local",
  targets: [], tags: [], preset_ids: [], enabled: true, status: "ok",
}));
vi.mock("../src/context/AppContext", () => ({
  useApp: () => ({ managedSkills: library, tools: [], projects: [] }),
  useOptionalApp: () => null,
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../src/lib/tauri", () => ({
  getSettings: async () => null, gitBackupStatus: async () => null,
  getAllTags: async () => [], gitBackupPendingConflicts: async () => [],
}));

async function enterText(input: HTMLInputElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(() => {
    setValue.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each(["grid", "list"])("renames, searches, reloads and resets in %s mode", async mode => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  localStorage.clear();
  localStorage.setItem("skills-manager.skillViewMode", mode);

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const mount = (key: number) => act(async () => {
    root.render(<MemoryRouter><DeploymentProvider><MySkills key={key} /></DeploymentProvider></MemoryRouter>);
  });
  const openRename = async () => {
    await act(() => container.querySelector<HTMLButtonElement>('button[aria-label="mySkills.moreActions"]')!.click());
    const rename = [...container.querySelectorAll("button")].find(button => button.textContent === "common.rename");
    await act(() => rename!.click());
  };
  const save = () => act(() => container.querySelector<HTMLButtonElement>('dialog [type="submit"]')!.click());
  const title = (name: string) => container.querySelector('[title="' + name + '"]');

  try {
    await mount(1);
    expect(title("alpha")).toBeTruthy();
    await openRename();
    await enterText(container.querySelector("dialog input")!, "  排查故障  ");
    await save();
    expect(title("排查故障")).toBeTruthy();
    expect(title("beta")).toBeTruthy();

    await mount(2);
    const search = container.querySelector<HTMLInputElement>('[placeholder="mySkills.searchPlaceholder"]')!;
    await enterText(search, "排查故障");
    expect(title("排查故障")).toBeTruthy();
    expect(title("beta")).toBeNull();
    await enterText(search, "debug");
    expect(title("排查故障")).toBeTruthy();
    expect(title("beta")).toBeTruthy();

    await openRename();
    await enterText(container.querySelector("dialog input")!, "discard");
    await act(() => container.querySelector<HTMLButtonElement>('dialog [type="button"]')!.click());
    expect(title("排查故障")).toBeTruthy();
    await openRename();
    await enterText(container.querySelector("dialog input")!, " ");
    await save();
    await mount(3);
    expect(title("alpha")).toBeTruthy();
    expect(title("排查故障")).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
