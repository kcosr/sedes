import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseJavaScript } from "acorn";
import Database from "better-sqlite3";
import { build, transform } from "esbuild";

const IMPORT_META_PROPERTIES = new Set(["url", "dirname", "filename"]);
const TSX_COMPILER_OPTIONS = { compilerOptions: { jsx: "react-jsx" } };
const SAFE_IMPORT_META_RESOLVE_AT =
  /^import\.meta\.resolve\(\s*(?:"([^"\\]+)"|'([^'\\]+)')\s*\)/u;

function loaderForFile(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".tsx") return "tsx";
  if (extension === ".ts" || extension === ".mts" || extension === ".cts") {
    return "ts";
  }
  return "js";
}

function isBarePackageSpecifier(specifier) {
  return (
    typeof specifier === "string" &&
    specifier.length > 0 &&
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !specifier.startsWith("\\") &&
    !/^[a-zA-Z][a-zA-Z\d+.-]*:/u.test(specifier)
  );
}

function isAllowedImportMetaResolveCall(node) {
  return (
    node?.type === "CallExpression" &&
    !node.optional &&
    node.callee?.type === "MemberExpression" &&
    !node.callee.computed &&
    !node.callee.optional &&
    node.callee.object?.type === "MetaProperty" &&
    node.callee.object.meta?.name === "import" &&
    node.callee.object.property?.name === "meta" &&
    node.callee.property?.type === "Identifier" &&
    node.callee.property.name === "resolve" &&
    node.arguments?.length === 1 &&
    node.arguments[0]?.type === "Literal" &&
    isBarePackageSpecifier(node.arguments[0].value)
  );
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
    if (isAllowedImportMetaResolveCall(node)) return;
    if (
      node.type === "MemberExpression" &&
      !node.computed &&
      !node.optional &&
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
    if (
      node.type === "MetaProperty" &&
      node.meta?.name === "import" &&
      node.property?.name === "meta"
    ) {
      throw new Error(`e2e_server_unsupported_import_meta:${filePath}`);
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
 * Fast pre-screen: returns true when every literal `import.meta` substring in
 * `code` is an allowed `import.meta.resolve("<bare-package>")` call, avoiding a
 * multi-second full-bundle AST parse on the happy path while still falling back
 * to full AST verification if anything unexpected appears.
 */
function onlyAllowedImportMetaResolveText(code) {
  let index = code.indexOf("import.meta");
  while (index !== -1) {
    const match = SAFE_IMPORT_META_RESOLVE_AT.exec(code.slice(index, index + 256));
    const specifier = match?.[1] ?? match?.[2];
    if (!specifier || !isBarePackageSpecifier(specifier)) return false;
    index = code.indexOf("import.meta", index + match[0].length);
  }
  return true;
}

/**
 * Verifies that bundled server output contains no unrewritten `import.meta`
 * references other than `import.meta.resolve("<bare-package>")`.
 */
export function assertNoUnsupportedImportMeta(code, label = "test-server.mjs") {
  if (!code.includes("import.meta")) return;
  if (onlyAllowedImportMetaResolveText(code)) return;
  const ast = parseJavaScript(code, {
    ecmaVersion: "latest",
    sourceType: "module",
  });
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (isAllowedImportMetaResolveCall(node)) return;
    if (
      node.type === "MetaProperty" &&
      node.meta?.name === "import" &&
      node.property?.name === "meta"
    ) {
      throw new Error(`e2e_server_unsupported_import_meta:${label}`);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end" || key === "loc") continue;
      if (value && typeof value === "object") visit(value);
    }
  };
  visit(ast);
}

/**
 * Rewrites `import.meta.url`, `import.meta.dirname`, and `import.meta.filename`
 * in a bundled repository module so relative asset/artifact paths continue to
 * resolve from the module's original source location rather than the temporary
 * bundle output directory. Rejects unsupported `import.meta` forms that would
 * otherwise silently bind to the temporary bundle location.
 */
export async function rewriteImportMetaProperties(source, filePath) {
  if (!source.includes("import.meta")) return undefined;
  const loader = loaderForFile(filePath);
  const transformed = await transform(source, {
    loader,
    format: "esm",
    target: "node22",
    sourcefile: filePath,
    ...(loader === "tsx" ? { tsconfigRaw: TSX_COMPILER_OPTIONS } : {}),
  });
  if (!transformed.code.includes("import.meta")) {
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

function sharedBundleOptions(repositoryRoot, outputPath, sourcemap) {
  return {
    outfile: outputPath,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    target: "node22",
    sourcemap,
    plugins: [preserveImportMetaPlugin(repositoryRoot)],
  };
}

/**
 * Bundles `tests/e2e/test-server.ts` once per E2E invocation for plain Node
 * execution. Linked source maps are emitted when `enableSourceMaps` is true.
 */
export async function bundleE2ETestServer(
  repositoryRoot,
  outputPath,
  { enableSourceMaps = false } = {},
) {
  await build({
    entryPoints: [path.join(repositoryRoot, "tests", "e2e", "test-server.ts")],
    ...sharedBundleOptions(
      repositoryRoot,
      outputPath,
      enableSourceMaps ? "linked" : false,
    ),
  });
  const bundledCode = await readFile(outputPath, "utf8");
  assertNoUnsupportedImportMeta(bundledCode, path.basename(outputPath));
}

/**
 * Builds one pre-migrated empty normalized overlay database image from the
 * current repository source (matching the bundled test server) so each E2E job
 * starts from the current schema without replaying the full migration chain.
 */
export async function createFreshNormalizedDatabaseImage(
  repositoryRoot,
  workingDirectory,
) {
  const builderPath = path.join(workingDirectory, "db-template-builder.mjs");
  try {
    await build({
      stdin: {
        contents: [
          'export { configureOverlayDatabaseConnection } from "./src/server/db/database.js";',
          'export { initializeEmptyBackendNormalizedDatabase } from "./src/server/db/migrate.js";',
        ].join("\n"),
        resolveDir: repositoryRoot,
        loader: "ts",
      },
      ...sharedBundleOptions(repositoryRoot, builderPath, false),
    });
    const builderCode = await readFile(builderPath, "utf8");
    assertNoUnsupportedImportMeta(builderCode, path.basename(builderPath));
    const {
      configureOverlayDatabaseConnection,
      initializeEmptyBackendNormalizedDatabase,
    } = await import(pathToFileURL(builderPath).href);
    const database = new Database(":memory:");
    try {
      configureOverlayDatabaseConnection(database);
      initializeEmptyBackendNormalizedDatabase(database);
      return database.serialize();
    } finally {
      database.close();
    }
  } finally {
    await rm(builderPath, { force: true });
  }
}

/** Writes the pre-migrated database template into a fresh job state directory. */
export async function seedE2EStateDatabase(stateDirectory, databaseImage) {
  await writeFile(path.join(stateDirectory, "overlay.sqlite"), databaseImage, {
    mode: 0o600,
    flag: "wx",
  });
}
