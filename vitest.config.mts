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
          name: "execution-policy",
          root: "./packages/execution-policy",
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
          name: "provider-adapters",
          root: "./packages/provider-adapters",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "integration-nvidia",
          root: "./integrations/nvidia",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "integration-gemini",
          root: "./integrations/gemini",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "integration-ollama",
          root: "./integrations/ollama",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "model-registry",
          root: "./packages/model-registry",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "provider-gateway",
          root: "./packages/provider-gateway",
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
      {
        test: {
          name: "companion",
          root: "./apps/companion",
          include: ["src/**/*.test.ts"],
        },
      },
    ],
  },
});
