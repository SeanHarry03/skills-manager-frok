import { describe, expect, it } from "vitest";
import { pinnedAfter } from "../src/lib/exclusive";

describe("per-agent pins", () => {
  it("deduplicates group pins and never modifies the input", () => {
    const pins = ["base", "shared"];
    expect(pinnedAfter(pins, ["base", "dev"], true)).toEqual(["base", "shared", "dev"]);
    expect(pins).toEqual(["base", "shared"]);
  });

  it("only releases pins in the requested group", () => {
    expect(pinnedAfter(["base", "shared"], ["shared", "missing"], false)).toEqual(["base"]);
  });
});
