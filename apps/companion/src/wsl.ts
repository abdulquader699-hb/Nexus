import { spawn } from "node:child_process";
import path from "node:path";
import type { WslRealpathResolver } from "./filesystem.js";

function resolveWslExePath(): string {
  const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
  return path.win32.join(sysRoot, "System32", "wsl.exe");
}

function runTrustedWslCommand(args: string[], timeoutMs = 10_000): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    const child = spawn(resolveWslExePath(), ["-d", "Ubuntu-24.04", "--exec", ...args], {
      shell: false,
      windowsHide: true,
      env: {
        SystemRoot: sysRoot,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error("WSL2 realpath helper timed out."));
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => errOut.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`WSL2 command failed (${code}): ${Buffer.concat(errOut).toString("utf8").trim()}`));
        return;
      }
      resolvePromise(Buffer.concat(out).toString("utf8").trim());
    });
  });
}

/**
 * Verifies canonical containment strictly inside Ubuntu 24.04 WSL2 so Linux symlinks
 * cannot silently traverse into /mnt/c Windows user directories or system files.
 */
export function createUbuntuWslRealpathResolver(): WslRealpathResolver {
  return {
    async resolve(rootPath: string, candidateRelativePath: string) {
      const normalizedRel = candidateRelativePath === "." ? "." : candidateRelativePath;
      const joined = path.posix.join(rootPath, normalizedRel);
      const script = [
        "root_real=$(realpath -- \"$1\") || exit 2",
        "target_real=$(realpath -m -- \"$2\") || exit 3",
        "printf '%s\\n%s\\n' \"$root_real\" \"$target_real\"",
      ].join("; ");

      const output = await runTrustedWslCommand(["/bin/sh", "-c", script, "nexus-wsl", rootPath, joined]);
      const lines = output.split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) {
        throw new Error("Unexpected WSL2 realpath output.");
      }
      return {
        realRoot: lines[0]!,
        realTarget: lines[1]!,
        anySymlinkSegment: joined !== lines[1],
      };
    },
  };
}
