import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { OPENCODE_RELEASE } from "../../src/server/backends/opencode/opencode-release.js";
import { parseLinuxProcessStat } from "../../src/server/runtime/process-table.js";
import { RUN_REAL_OPENCODE, startOpencodeNativeFixture, type OpenCodeNativeFixture } from "../support/opencode-native-fixture.js";

async function alive(pid: number): Promise<boolean> {
  try {
    const stat = parseLinuxProcessStat(pid, await readFile(`/proc/${pid}/stat`, "utf8"));
    if (!stat) throw new Error("fixture_invalid_process_stat");
    return !stat.exited;
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

it.runIf(RUN_REAL_OPENCODE && process.platform === "linux")(
  "reaps an OpenCode group after leader exit while a detached tool keeps stdio open and an unrelated process stays alive", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "sedes-opencode-cleanup-test-"));
    const executable = path.join(directory, "fake-opencode.cjs");
    const evidence = (name: string) => path.join(directory, name);
    const processInfo = async (name: string) => {
      const text = await readFile(evidence(name), "utf8");
      const stat = parseLinuxProcessStat(Number(text.split(" ")[0]), text);
      if (!stat) throw new Error("fixture_missing_process_evidence");
      return stat;
    };
    let unrelated: ChildProcess | undefined;
    let fixture: OpenCodeNativeFixture | undefined;
    let escapedPid: number | undefined;
    try {
      // Both tools inherit the same environment and pipes. Only one remains
      // in the server group. Each can exit via its own bounded test control.
      const tool = `
const fs = require("node:fs");
const file = process.env.EVIDENCE + "/" + process.argv[1];
process.on("SIGTERM", () => fs.writeFileSync(file + ".term", String(Date.now())));
fs.writeFileSync(file, fs.readFileSync("/proc/self/stat"));
setInterval(() => { if (!fs.existsSync(process.env.EVIDENCE + "/fake-opencode.cjs")) process.exit(0); }, 25);
setTimeout(() => process.exit(1), 25_000);
process.send("ready");
process.disconnect();`;
      await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
if (process.argv.includes("--version")) {
  fs.writeFileSync(process.env.EVIDENCE + "/probe", fs.readFileSync("/proc/self/stat"));
  console.log("opencode v${OPENCODE_RELEASE}");
} else {
  const ready = ["member", "escaped"].map(name => new Promise(resolve => {
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(tool)}, name], {
      cwd: "/", detached: name === "escaped", stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    child.once("message", resolve);
    child.unref();
  }));
  Promise.all(ready).then(() => console.log(JSON.stringify({ url: "http://127.0.0.1:4096" })));
  process.stdin.resume();
  process.stdin.once("end", () => process.exit(0));
}`, { mode: 0o700 });
      vi.stubEnv("SEDES_REAL_OPENCODE_EXECUTABLE", executable);
      fixture = await startOpencodeNativeFixture({ environment: { EVIDENCE: directory } });
      expect(fixture.account.runtimeVersion).toBe(OPENCODE_RELEASE);
      const probe = await processInfo("probe");
      expect(probe.processGroupId).toBe(probe.pid);
      expect(probe.pid).not.toBe(fixture.pid);
      expect(await alive(probe.pid)).toBe(false);
      const member = await processInfo("member");
      const escaped = await processInfo("escaped");
      escapedPid = escaped.pid;
      expect(member.processGroupId).toBe(fixture.pid);
      expect(escaped.processGroupId).toBe(escaped.pid);
      unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 25_000)"], {
        cwd: "/", detached: true, stdio: "ignore", env: { PATH: process.env.PATH },
      });
      await once(unrelated, "spawn");
      const stopStartedAt = Date.now();
      await fixture.stop();

      expect(await alive(fixture.pid)).toBe(false);
      const signaled = Number(await readFile(evidence("member.term"), "utf8"));
      expect(signaled).toBeGreaterThanOrEqual(stopStartedAt);
      expect(Date.now() - stopStartedAt).toBeGreaterThanOrEqual(5_000);
      expect(await alive(member.pid)).toBe(false);
      expect(await alive(escaped.pid)).toBe(true);
      await expect(access(evidence("escaped.term"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await alive(unrelated.pid!)).toBe(true);
      await expect(access(fixture.rootDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.unstubAllEnvs();
      if (unrelated?.pid && unrelated.exitCode === null && unrelated.signalCode === null) {
        const exited = once(unrelated, "exit");
        unrelated.kill("SIGTERM");
        await exited;
      }
      await rm(directory, { recursive: true, force: true });
      if (escapedPid !== undefined) await vi.waitFor(async () => expect(await alive(escapedPid!)).toBe(false));
      await fixture?.stop();
    }
  }, 30_000,
);
