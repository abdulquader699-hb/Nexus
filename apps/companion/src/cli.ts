import readline from "node:readline/promises";
import { CompanionDaemon } from "./daemon.js";
import { DpapiProtectedStore, resolveDefaultCompanionHome } from "./dpapi.js";
import { LocalStateManager } from "./grants.js";
import { probePtyCapability } from "./process-manager.js";
import type { CompanionExecutionMode } from "@nexus/shared-types";

function parseArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

async function promptLocalYesNo(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  const store = new DpapiProtectedStore();
  const stateManager = new LocalStateManager(store);
  const daemon = new CompanionDaemon({ stateManager });

  if (command === "status") {
    const state = await stateManager.load();
    const ptyReport = probePtyCapability();
    console.log(
      JSON.stringify(
        {
          companionHome: resolveDefaultCompanionHome(),
          pairedDevice: state.device
            ? {
                deviceId: state.device.deviceId,
                workspaceId: state.device.workspaceId,
                deviceName: state.device.deviceName,
                osPlatform: state.device.osPlatform,
                keyFingerprint: state.device.keyFingerprint,
                apiBaseUrl: state.device.apiBaseUrl,
              }
            : null,
          activeGrants: state.grants.filter((g) => g.isActive).map((g) => ({
            workspaceId: g.workspaceId,
            projectId: g.projectId,
            executionMode: g.executionMode,
            rootPathHash: g.rootPathHash,
          })),
          ptyCapability: ptyReport,
        },
        null,
        2
      )
    );
    return;
  }

  if (command === "pair") {
    const apiBaseUrl = parseArg(rest, "--api") ?? "http://127.0.0.1:4000";
    const pairingCode = parseArg(rest, "--code");
    const deviceName = parseArg(rest, "--name");
    const confirmSasFlag = parseArg(rest, "--confirm-sas");
    if (!pairingCode) {
      throw new Error("Usage: nexus-companion pair --code <pairingCode> [--api <url>] [--confirm-sas <SAS>]");
    }

    const res = await daemon.exchangePairing({
      apiBaseUrl,
      pairingCode,
      deviceName,
      confirmLocalSas: async (sasCode, workspaceId) => {
        if (confirmSasFlag) {
          return confirmSasFlag.trim().toUpperCase() === sasCode.toUpperCase();
        }
        return promptLocalYesNo(
          `Confirm pairing for workspace ${workspaceId} with SAS code [${sasCode}]? (y/N): `
        );
      },
    });
    console.log(
      `Paired locally. SAS code [${res.sasCode}] for device ${res.identity.deviceId}. Confirm the matching code in NEXUS /app/companion, then run 'nexus-companion start'.`
    );
    return;
  }

  if (command === "grant") {
    const workspaceId = parseArg(rest, "--workspace");
    const projectId = parseArg(rest, "--project");
    const rootPath = parseArg(rest, "--root");
    const mode = (parseArg(rest, "--mode") ?? "windows_native") as CompanionExecutionMode;
    if (!workspaceId || !projectId || !rootPath) {
      throw new Error(
        "Usage: nexus-companion grant --workspace <uuid> --project <uuid> --root <path> [--mode windows_native|wsl2_ubuntu_2404]"
      );
    }
    const grant = await stateManager.grantLocalProject({
      workspaceId,
      projectId,
      executionMode: mode,
      localRootPath: rootPath,
    });
    console.log(
      JSON.stringify({ granted: true, projectId: grant.projectId, rootPathHash: grant.rootPathHash, executionMode: grant.executionMode })
    );
    return;
  }

  if (command === "revoke") {
    const workspaceId = parseArg(rest, "--workspace");
    const projectId = parseArg(rest, "--project");
    if (!workspaceId || !projectId) {
      throw new Error("Usage: nexus-companion revoke --workspace <uuid> --project <uuid>");
    }
    const result = await daemon.revokeLocalProjectGrant(workspaceId, projectId);
    console.log(JSON.stringify(result));
    return;
  }

  if (command === "start") {
    const apiOverride = parseArg(rest, "--api");
    await daemon.connect(apiOverride);
    const stop = async () => {
      await daemon.shutdown();
      process.exit(0);
    };
    process.on("SIGINT", () => void stop());
    process.on("SIGTERM", () => void stop());
    return;
  }

  console.error("Commands: status | pair | grant | revoke | start");
  process.exitCode = 1;
}

main().catch((err) => {
  console.error("[nexus:companion] Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
