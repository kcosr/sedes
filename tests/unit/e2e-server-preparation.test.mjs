import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { rewriteImportMetaProperties } from "../../scripts/e2e-server-preparation.mjs";

describe("e2e server preparation", () => {
  it("skips modules that do not mention import.meta properties", async () => {
    expect(
      await rewriteImportMetaProperties(
        'export const value: number = 42;\n',
        "/repo/src/server/example.ts",
      ),
    ).toBeUndefined();
  });

  it("rewrites import.meta url, dirname, and filename expressions without touching strings or comments", async () => {
    const filePath = "/repo/tests/support/example-fixture.ts";
    const source = [
      "// import.meta.url in a comment stays untouched in behavior",
      'const literal = "import.meta.url and import.meta.dirname";',
      "export const meta: { url: string; dir: string; file: string } = {",
      "  url: import.meta.url,",
      "  dir: import.meta.dirname,",
      "  file: import.meta.filename,",
      "};",
    ].join("\n");

    const rewritten = await rewriteImportMetaProperties(source, filePath);
    expect(rewritten).toBeDefined();
    expect(rewritten.loader).toBe("js");
    expect(rewritten.contents).toContain(
      'const literal = "import.meta.url and import.meta.dirname";',
    );
    expect(rewritten.contents).toContain(
      `url: ${JSON.stringify(pathToFileURL(filePath).href)}`,
    );
    expect(rewritten.contents).toContain(
      `dir: ${JSON.stringify(path.dirname(filePath))}`,
    );
    expect(rewritten.contents).toContain(`file: ${JSON.stringify(filePath)}`);
    expect(rewritten.contents).not.toContain("url: import.meta.url");
  });
});
