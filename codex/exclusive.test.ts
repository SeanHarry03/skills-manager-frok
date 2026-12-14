import { describe, expect, it } from "vitest";
import { canSkipPreview, isTemporary, pinnedAfter, type Preview } from "../src/lib/exclusive";

const daily = {
  preset: "daily", exclusive: true, members: ["dev", "shared"], pins: ["base", "shared"],
};
const preview: Preview = {
  request: { tool: "codex", action: "switch", preset: "debug" },
  before: {
    ...daily, installed: ["dev", "shared", "base", "extra"], interrupted: false, undo: true, records: {},
  },
  next: { ...daily, preset: "debug", members: ["debug", "shared"] },
  root: "test", add: ["debug"], remove: ["dev", "extra"], keep: ["base", "shared"],
};

describe("independent deployment policy controls", () => {
  it("deduplicates pins and never modifies the input", () => {
    expect(pinnedAfter(daily.pins, ["base", "dev"], true)).toEqual(["base", "shared", "dev"]);
    expect(pinnedAfter(daily.pins, ["shared"], false)).toEqual(["base"]);
    expect(daily.pins).toEqual(["base", "shared"]);
  });

  it("marks only extra managed deployments as temporary", () => {
    const temporary = preview.before.installed.filter((id) => isTemporary(preview.before, id));
    expect(temporary).toEqual(["extra"]);
    expect(isTemporary({ ...preview.before, exclusive: false }, "extra")).toBe(false);
  });

  it("asks on initial setup, interrupted switches, pin changes and empty presets", () => {
    expect(canSkipPreview(preview)).toBe(true);
    expect(canSkipPreview({ ...preview, before: { ...preview.before, exclusive: false } })).toBe(false);
    expect(canSkipPreview({ ...preview, before: { ...preview.before, interrupted: true } })).toBe(false);
    expect(canSkipPreview({ ...preview, next: { ...preview.next, members: [] } })).toBe(false);
    expect(canSkipPreview({ ...preview, request: { ...preview.request, pins: [] } })).toBe(false);
  });
});
