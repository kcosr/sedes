import { describe, expect, it } from "vitest";
import {
  parseDarwinProcessTable,
  parseLinuxProcessStat,
} from "../../src/server/runtime/process-table.js";

describe("process table parsing", () => {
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
