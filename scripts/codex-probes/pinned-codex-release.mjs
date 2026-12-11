import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const packageMetadata = JSON.parse(
  readFileSync(path.join(repositoryRoot, "package.json"), "utf8"),
);
export const codexProbeRelease = packageMetadata.devDependencies["@openai/codex"];
export const codexProbeReleaseRoot = path.join(
  repositoryRoot,
  "protocol",
  "codex-app-server",
  codexProbeRelease,
);
const release = JSON.parse(
  readFileSync(path.join(codexProbeReleaseRoot, "release.json"), "utf8"),
);
const platform = release.generation.supportedPlatforms.find(
  (candidate) =>
    candidate.nodePlatform === process.platform &&
    candidate.nodeArch === process.arch,
);

if (platform === undefined) {
  throw new Error(
    `Codex ${codexProbeRelease} probes do not have reviewed artifact evidence for ` +
      `${process.platform}/${process.arch}.`,
  );
}

export const codexBinary = path.join(
  repositoryRoot,
  "node_modules",
  platform.nativePackage,
  ...platform.executableRelativePath.split("/"),
);

export function assertPinnedCodexRelease() {
  const executableSha256 = createHash("sha256")
    .update(readFileSync(codexBinary))
    .digest("hex");
  if (executableSha256 !== platform.executableSha256) {
    throw new Error(
      "Codex probe executable does not match the pinned release SHA-256.",
    );
  }
  const version = execFileSync(codexBinary, ["--version"], {
    encoding: "utf8",
  }).trim();
  if (version !== `codex-cli ${codexProbeRelease}`) {
    throw new Error(
      `Codex probe expected codex-cli ${codexProbeRelease}, received ${JSON.stringify(version)}.`,
    );
  }
  return {
    release: codexProbeRelease,
    nativeExecutableSha256: executableSha256,
  };
}
