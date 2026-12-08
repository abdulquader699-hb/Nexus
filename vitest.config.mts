import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "design-tokens",
          root: "./packages/design-tokens",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "shared-types",
          root: "./packages/shared-types",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "security",
          root: "./packages/security",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "db",
          root: "./packages/db",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "api",
          root: "./apps/api",
          include: ["src/**/*.test.ts"],
        },
      },
    ],
  },
});
