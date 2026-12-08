import { describe, expect, it } from "vitest";
import path from "node:path";
import {
  hasRequiredWorkspaceRole,
  redactSensitiveObject,
  resolveContainedPath,
} from "./index.js";

describe("security helpers", () => {
  it("redacts sensitive fields recursively", () => {
    const out = redactSensitiveObject({
      name: "workspace-1",
      apiKey: "sk-12345",
      nested: { password: "secret", safe: true },
    });
    expect(out.apiKey).toBe("[REDACTED]");
    expect(out.nested.password).toBe("[REDACTED]");
    expect(out.nested.safe).toBe(true);
  });

  it("blocks path traversal outside rootDir", () => {
    const root = path.resolve("/tmp/nexus-workspace");
    expect(() => resolveContainedPath(root, "../etc/passwd")).toThrow();
    expect(() => resolveContainedPath(root, "/etc/passwd")).toThrow();
    expect(resolveContainedPath(root, "src/index.ts")).toBe(
      path.join(root, "src", "index.ts")
    );
  });

  it("checks workspace role hierarchy", () => {
    expect(hasRequiredWorkspaceRole("owner", "admin")).toBe(true);
    expect(hasRequiredWorkspaceRole("viewer", "member")).toBe(false);
  });
});
