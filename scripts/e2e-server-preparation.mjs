import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseJavaScript } from "acorn";
import Database from "better-sqlite3";
import { build, transform } from "esbuild";

const IMPORT_META_PROPERTIES = new Set(["url", "dirname", "filename"]);

function loaderForFile(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".tsx") return "tsx";
  if (extension === ".ts" || extension === ".mts" || extension === ".cts") {
    return "ts";
  }
  return "js";
}

function collectImportMetaReplacements(ast, filePath) {
  const replacements = [];
  const fileUrl = JSON.stringify(pathToFileURL(filePath).href);
  const directoryName = JSON.stringify(path.dirname(filePath));
  const fileName = JSON.stringify(filePath);

  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (
      node.type === "MemberExpression" &&
      !node.computed &&
      node.object?.type === "MetaProperty" &&
      node.object.meta?.name === "import" &&
      node.object.property?.name === "meta" &&
      node.property?.type === "Identifier" &&
      IMPORT_META_PROPERTIES.has(node.property.name)
    ) {
      const value =
        node.property.name === "url"
          ? fileUrl
          : node.property.name === "dirname"
            ? directoryName
            : fileName;
      replacements.push({ start: node.start, end: node.end, value });
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end" || key === "loc") continue;
      if (value && typeof value === "object") visit(value);
    }
  };

  visit(ast);
  return replacements;
}

/**
 * Rewrites `import.meta.url`, `import.meta.dirname`, and `import.meta.filename`
 * in a bundled repository module so relative asset/artifact paths continue to
 * resolve from the module's original source location rather than the temporary
 * bundle output directory.
 */
export async function rewriteImportMetaProperties(source, filePath) {
  if (!source.includes("import.meta.")) return undefined;
  const transformed = await transform(source, {
    loader: loaderForFile(filePath),
    format: "esm",
    target: "node22",
    sourcefile: filePath,
  });
  if (!transformed.code.includes("import.meta.")) {
    return { contents: transformed.code, loader: "js" };
  }
  const ast = parseJavaScript(transformed.code, {
    ecmaVersion: "latest",
    sourceType: "module",
  });
  const replacements = collectImportMetaReplacements(ast, filePath);
  if (replacements.length === 0) {
    return { contents: transformed.code, loader: "js" };
  }
  replacements.sort((left, right) => right.start - left.start);
  let rewritten = transformed.code;
  for (const replacement of replacements) {
    rewritten =
      rewritten.slice(0, replacement.start) +
      replacement.value +
      rewritten.slice(replacement.end);
  }
  return { contents: rewritten, loader: "js" };
}

function preserveImportMetaPlugin(repositoryRoot) {
  const resolvedRoot = path.resolve(repositoryRoot);
  return {
    name: "sedes-preserve-import-meta",
    setup(buildContext) {
      buildContext.onLoad(
        { filter: /\.(?:[cm]?ts|tsx|[cm]?js)$/, namespace: "file" },
        async (args) => {
          const relativePath = path.relative(resolvedRoot, args.path);
          if (
            relativePath.startsWith("..") ||
            path.isAbsolute(relativePath) ||
            relativePath.split(path.sep).includes("node_modules")
          ) {
            return undefined;
          }
          const source = await readFile(args.path, "utf8");
          return rewriteImportMetaProperties(source, args.path);
        },
      );
    },
  };
}

/** Bundles `tests/e2e/test-server.ts` once per E2E invocation for plain Node execution. */
export async function bundleE2ETestServer(repositoryRoot, outputPath) {
  await build({
    entryPoints: [path.join(repositoryRoot, "tests", "e2e", "test-server.ts")],
    outfile: outputPath,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    target: "node22",
    sourcemap: false,
    plugins: [preserveImportMetaPlugin(repositoryRoot)],
  });
}

/**
 * Builds one pre-migrated empty normalized overlay database image from the
 * compiled server artifacts so each E2E job starts from the current schema
 * without replaying the full migration chain.
 */
export async function createFreshNormalizedDatabaseImage(repositoryRoot) {
  const databaseModuleUrl = pathToFileURL(
    path.join(repositoryRoot, "dist", "server", "db", "database.js"),
  ).href;
  const migrateModuleUrl = pathToFileURL(
    path.join(repositoryRoot, "dist", "server", "db", "migrate.js"),
  ).href;
  const [{ configureOverlayDatabaseConnection }, { initializeEmptyBackendNormalizedDatabase }] =
    await Promise.all([import(databaseModuleUrl), import(migrateModuleUrl)]);
  const database = new Database(":memory:");
  try {
    configureOverlayDatabaseConnection(database);
    initializeEmptyBackendNormalizedDatabase(database);
    return database.serialize();
  } finally {
    database.close();
  }
}

/** Writes the pre-migrated database template into a fresh job state directory. */
export async function seedE2EStateDatabase(stateDirectory, databaseImage) {
  await writeFile(path.join(stateDirectory, "overlay.sqlite"), databaseImage, {
    mode: 0o600,
    flag: "wx",
  });
}
