import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  parseDarwinProcessTable,
  parseLinuxProcessStat,
  readProcessEntrySync,
} from "../../src/server/runtime/process-table.js";

vi.mock("node:fs", { spy: true });

describe("process table parsing", () => {
  it.runIf(process.platform === "linux")("rechecks detached IDs once without accepting malformed process evidence", () => {
    const read = vi.mocked(readFileSync);
    const reaping = `43 (x) X 1 -1 -1 ${"0 ".repeat(15)}987654 0\n`;
    read.mockReturnValueOnce(reaping).mockImplementationOnce(() => {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    expect(readProcessEntrySync(43)).toBeUndefined();
    read.mockReturnValueOnce(reaping).mockReturnValueOnce(reaping);
    expect(() => readProcessEntrySync(43)).toThrow("process_table_output_invalid");
    read.mockReturnValueOnce(reaping.replace("-1 -1", "-1 43"));
    expect(() => readProcessEntrySync(43)).toThrow("process_table_output_invalid");
    expect(read.mock.calls).toEqual(Array(5).fill(["/proc/43/stat", "utf8"]));
  });

  it("parses Linux stat records whose command names contain spaces and parentheses", () => {
    const fields = Array.from({ length: 50 }, (_, index) => String(index));
    fields[0] = "S"; fields[1] = "41"; fields[2] = "42"; fields[19] = "987654";
    expect(parseLinuxProcessStat(43, `43 (evil) (name) ${fields.join(" ")}`)).toEqual({
      pid: 43, parentPid: 41, processGroupId: 42, sessionId: 3, startTime: "987654", exited: false,
    });
    fields[0] = "Z";
    expect(parseLinuxProcessStat(43, `43 (x) ${fields.join(" ")}`)?.exited).toBe(true);
    expect(parseLinuxProcessStat(43, "43 (truncated) S 1")).toBeUndefined();
  });

  it("parses macOS ps rows with a normalized start token", () => {
    const parsed = parseDarwinProcessTable([
      "    1     0     1 Ss   Sat Sep 26 02:07:23 2026",
      "  812     1   812 Z+   Sat Sep  5 10:00:01 2026",
      "",
    ].join("\n"));
    expect(parsed.get(1)).toEqual({ pid: 1, parentPid: 0, processGroupId: 1, startTime: "Sat Sep 26 02:07:23 2026", exited: false });
    expect(parsed.get(812)).toMatchObject({ startTime: "Sat Sep 5 10:00:01 2026", exited: true });
    expect(() => parseDarwinProcessTable("garbage\n")).toThrow("process_table_output_invalid");
  });
});
