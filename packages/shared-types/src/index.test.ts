import { describe, expect, it } from "vitest";
import { CreateProjectSchema, UpdateWorkspaceSettingsSchema } from "./index.js";

describe("shared-types schemas", () => {
  it("validates project creation input", () => {
    const parsed = CreateProjectSchema.parse({ name: "  Signova Fix  ", description: "Bug triage" });
    expect(parsed.name).toBe("Signova Fix");
  });

  it("rejects low-contrast accent color for dark theme", () => {
    const result = UpdateWorkspaceSettingsSchema.safeParse({
      theme: "dark",
      accentColor: "#11151C",
    });
    expect(result.success).toBe(false);
  });

  it("accepts accessible accent color for light theme", () => {
    const result = UpdateWorkspaceSettingsSchema.safeParse({
      theme: "light",
      accentColor: "#4355C7",
    });
    expect(result.success).toBe(true);
  });
});
