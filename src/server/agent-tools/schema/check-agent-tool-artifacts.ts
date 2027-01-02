import type { DelegatedRequestTools } from "../tools/delegated-request-tools.js";
import type { TurnSummaryService } from "../../domain/turn-summary-service.js";
import { createHash } from "node:crypto";
import type { WorkpadAgentToolService } from "../tools/workpad-agent-tool-service.js";
import type { PageAgentToolService } from "../tools/page-agent-tool-service.js";
import type { ImageShowAgentToolService } from "../tools/image-show-agent-tool-service.js";
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolDefinition } from "../contracts/agent-tool-contracts.js";
import { AgentToolRegistry } from "../registry/agent-tool-registry.js";
import { createCanonicalAgentToolDefinitions } from "../registry/canonical-agent-tool-catalog.js";
import { CANONICAL_AGENT_TOOL_MANIFEST_ENTRIES } from "../registry/canonical-agent-tool-manifest.js";
import type { AgentManagementService } from "../application/agent-management-service.js";
import type { AgentThreadCreationService } from "../tools/thread-management-tools.js";
import type { SavedAgentCanonicalToolService } from "../tools/saved-agent-management-tools.js";
import type { AutomationAgentToolService } from "../tools/automation-agent-tool-service.js";
import type { AgentToolApplicationReader } from "../tools/agent-tool-readers.js";
import type { ThreadGroupDirectoryReader } from "../tools/thread-group-list-tool.js";
import type { AgentThreadControlToolServices } from "../tools/thread-control-tools.js";
import type { WebSearchExecutor } from "../tools/web-search-tool.js";
import type { AgentThreadWorktreeService } from "../tools/thread-worktree-tools.js";
import type { ExecutionConfigurationTools } from "../execution/execution-configuration-tools.js";
import type { QuotaService } from "../tools/quota-get-tool.js";
import type { RuntimeAgentToolService } from "../tools/runtime-agent-tool-service.js";
import type { PolicyManagementAgentToolService } from "../tools/policy-management-agent-tool-service.js";

const artifactUrls = Object.freeze(
  Object.fromEntries(
    CANONICAL_AGENT_TOOL_MANIFEST_ENTRIES.map(({ id, schemaVersion }) => [
      `${id}@${schemaVersion}`,
      new URL(`./artifacts/${id}.v${schemaVersion}.json`, import.meta.url),
    ]),
  ),
);
const historicalArtifactHashes: Readonly<Record<string, string>> =
  Object.freeze({
    "thread.list.v14.json":
      "b1532bb0eb2542ba0b209b49a0eddef73492b21c9e91d1dc30f4b72e470b0733",
    "thread.status.v10.json":
      "5721b0600c9f6c13202bb2a9d5098d471c5853d2bb6f3b5c53ec94e4ed034ee3",
    "thread.set_state.v2.json":
      "08712bfeb153b5ec17932bb2fd3ad4a0644875a0397cbb893be4933af40c2965",
    "thread.create.v6.json":
      "22a259cce5bc58c3d7e821b8177259cc4c79aae1efe6028a2e77e912d73936a2",
    "thread.list.v13.json":
      "bb3966ceb4b71ae5b89867988d4756eb1e4858d1823aedc3287657855f549a6f",
    "thread.status.v9.json":
      "9149e7d38dd7a736d1417c73ac44998c6ec7953371582e562634f567d6cece3e",
    "thread.status.v8.json":
      "7b83cf68d75a0e8f6316e3e0a1d1cb926f902c9a75eaf69a91c89b0c9ce700a4",
    "thread.list.v12.json":
      "812f3ef6ab59049f5b5d3c877d651a7d13ab624f72112975d747436a67216c21",
    "thread.search_summaries.v1.json":
      "de9d19ab1fa10f92573b180b539de7ec4ed78fa24594725a32f9cf718bcb837a",
    "thread.set_state.v1.json":
      "363434c7e56b8e5a3d311ce14acc1955399ca1ef9bf391ab73ee8e0f5232ca3d",
    "automation.list.v2.json":
      "68be7353a8183e25b4afeaab8d56c3769e6080d55e21aaee94ab4b453a5cb20f",
    "automation.get.v3.json":
      "ca532c5172f2c410245ce604f37d68ae1d0c3cc642fa4f6b629dcaf94c5dcbf9",
    "automation.create.v3.json":
      "973f570e82d3f550c6c93c0eaac3c934c0177a73a149b88403c3694e3816e782",
    "automation.update.v3.json":
      "1668d8c98989df34d9a5c0ae3b9a4193b1559f4e81ad165f8b9dbee1af64adcf",
    "automation.set_state.v3.json":
      "50cec86d7d5aa6d865c7be6ed5fda0a1042d475b72b39702fc52a63471621534",
    "thread.messages.v6.json":
      "effb779835acd7fef5158a4e2467dad3a151bf6746084dee977927a27960dcd6",
    "thread.messages.v5.json":
      "5dae8cd480de85c410ccf9405d442559a25145d097db34ad4e11c3bdf3c159df",
    "thread.send.v4.json":
      "8195c12ba4c9358865248541e163c27c307af27a5fc1fc49568831b114943553",
    "thread.send.v3.json":
      "5c0766fcc19a3a82bf5b2fb7f75eb7f09880f9803dab01c4e4d86401b5303bad",
    "thread.send.v2.json":
      "74fcd601875fb8690ab2253b71b812c69814ee9939d0db389280b934f0d2fe27",
    "thread.status.v7.json":
      "1db8328703c75fdd457d8af31b22da0f5ecdb53050d5ca231f60ae6188446e2e",
    "thread.status.v6.json":
      "c579e59ecbd10b9e486e2c655e82a52045896894cbc93fa0088db9abd90acb89",
    "thread.status.v5.json":
      "ecf7628f2898b5587e8b94cef78e2f4ee8e87851f27fc28998035f6c7c823f07",
    "thread.list.v6.json":
      "e5c223751b3bf821218ae9939224994a0c6e68670ca8f3e7a74e6ff7d35ca536",
    "thread.list.v11.json":
      "0dc68883a6d8669430634faca09f5329c9614760003a77cb67e61b966d1ac1f7",
    "thread.list.v10.json":
      "9fde2a9046d3d2f7eb0d4742dde155fe4d59776dc26ca4cc6135769cfd6e132a",
    "thread.list.v9.json":
      "d4d2c91e216fd37951eafedddb2bf8842431fd277e9ce04bd8766f1a61f52001",
    "automation.get.v1.json":
      "3e37d2c4fa9e97979332aa856bc1451c51ca869074935ef76ed719b46abc4f3f",
    "automation.get.v2.json":
      "0843ac8b107092428e07551fe5828d40651cde7c8d93c8b516bbfcac03d988b2",
    "automation.list.v1.json":
      "6dd14cec26d16dc6f098ad3b57258880e6bd01f3243497ac2c7e18784baadb16",
    "automation.runs.v1.json":
      "8456a0bd29db93abb392dfc5dd15516b2db6d54456bc1f535ef8f41b7c398fab",
    "automation.create.v1.json":
      "40f1e2b66351e60b6677e587e401347c2d2c140898e270968db7441362ba9ef1",
    "automation.create.v2.json":
      "a444a6b0942b48f474bbd83f8d93a5a29ae0a7fee24e104f9b7028576a3a06a8",
    "automation.update.v1.json":
      "30d4adeccf10025de54ab89227e38df729dca33298f6eec3f4b71fe5c8f0aec8",
    "automation.update.v2.json":
      "96ee49be0e0b08a755cf3866afbb12cff37e00b0435425704743e60fb84e438f",
    "automation.set_state.v1.json":
      "d773d278a682cc832b7a6429fb9b6fd9596b5efa57fffcb4d586553fefdd33b2",
    "automation.set_state.v2.json":
      "e647582e982b914cf4022d4f4b01b107ad3ab78fe5869b5f6d217493d7d9bc8c",
    "automation.run_now.v1.json":
      "1739021a12b25e44bf66bb5f3356e9e57bbc208781aca55496e09b38cbed4ec9",
  });
const artifactDirectoryUrl = new URL("./artifacts/", import.meta.url);
const artifactFilenamePattern = /^[a-z][a-z0-9_.-]*\.v[1-9][0-9]*\.json$/;

function expectedArtifactFilenames(): readonly string[] {
  return [
    ...Object.values(artifactUrls).map((url) => basename(fileURLToPath(url))),
    ...Object.keys(historicalArtifactHashes),
  ].sort();
}

function listArtifactFilenames(): readonly string[] {
  return readdirSync(artifactDirectoryUrl, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && artifactFilenamePattern.test(entry.name),
    )
    .map(({ name }) => name)
    .sort();
}

function assertArtifactFileSet(onDisk: readonly string[]): void {
  const expected = expectedArtifactFilenames();
  const actual = [...onDisk].sort();
  if (
    expected.length !== actual.length ||
    expected.some((filename, index) => filename !== actual[index])
  ) {
    throw new Error(
      `agent_tool_artifact_file_set_mismatch:expected=${expected.join(",")};actual=${actual.join(",")}`,
    );
  }
}

function orphanArtifactFilenames(onDisk: readonly string[]): readonly string[] {
  const expected = new Set(expectedArtifactFilenames());
  return [...onDisk]
    .filter(
      (filename) =>
        artifactFilenamePattern.test(filename) && !expected.has(filename),
    )
    .sort();
}

const artifactReader: AgentToolApplicationReader = {
  async readThreadStatus() {
    throw new Error("agent_tool_artifact_reader_unavailable");
  },
};

function unavailableDomainService<T extends object>(name: string): T {
  return new Proxy(Object.create(null) as T, {
    get() {
      return () => {
        throw new Error(`agent_tool_artifact_${name}_unavailable`);
      };
    },
  });
}

const artifactManagement =
  unavailableDomainService<AgentManagementService>("management_service");
const artifactThreadCreation =
  unavailableDomainService<AgentThreadCreationService>(
    "thread_creation_service",
  );
const artifactSavedAgents =
  unavailableDomainService<SavedAgentCanonicalToolService>(
    "saved_agent_service",
  );
const artifactAutomations =
  unavailableDomainService<AutomationAgentToolService>("automation_service");
const artifactThreadControl =
  unavailableDomainService<AgentThreadControlToolServices>(
    "thread_control_service",
  );
const artifactWebSearch =
  unavailableDomainService<WebSearchExecutor>("web_search_service");
const artifactThreadWorktrees =
  unavailableDomainService<AgentThreadWorktreeService>(
    "thread_worktree_service",
  );

function definitions(): readonly AgentToolDefinition[] {
  return createCanonicalAgentToolDefinitions({
    turnSummaries: unavailableDomainService<TurnSummaryService>("turn_summary_service"),
    application: artifactReader,
    workpads:
      unavailableDomainService<WorkpadAgentToolService>("workpad_service"),
    pages: unavailableDomainService<PageAgentToolService>("page_service"),
    images:
      unavailableDomainService<ImageShowAgentToolService>("image_service"),
    management: artifactManagement,
    automations: artifactAutomations,
    threadCreation: artifactThreadCreation,
    savedAgents: artifactSavedAgents,
    threadGroupDirectory: unavailableDomainService<ThreadGroupDirectoryReader>("group_directory"),
    threadControl: artifactThreadControl,
    delegatedRequests: unavailableDomainService<DelegatedRequestTools>("delegated_requests"),
    webSearch: artifactWebSearch,
    threadWorktrees: artifactThreadWorktrees,
    quota: unavailableDomainService<QuotaService>("quota_service"),
    executionConfiguration: unavailableDomainService<ExecutionConfigurationTools>("execution_configuration_service"),
    executionRuntime: unavailableDomainService<RuntimeAgentToolService>("execution_runtime_service"),
    policyManagement: unavailableDomainService<PolicyManagementAgentToolService>("policy_management_service"),
  });
}

export function assertAgentToolArtifactContractSet(
  generatedContracts: readonly string[],
  artifactContracts: readonly string[],
): void {
  const generated = [...generatedContracts].sort();
  const artifacts = [...artifactContracts].sort();
  if (
    generated.length !== artifacts.length ||
    generated.some((contract, index) => contract !== artifacts[index])
  ) {
    throw new Error(
      `agent_tool_artifact_contract_set_mismatch:generated=${generated.join(",")};artifacts=${artifacts.join(",")}`,
    );
  }
}

let generatedArtifacts: Readonly<Record<string, string>> | undefined;

export function generatedAgentToolArtifacts(): Readonly<
  Record<string, string>
> {
  // Definitions are code-owned and fixed for this process. Artifact file checks
  // stay fresh without recompiling every large provider schema for each read.
  if (generatedArtifacts) return generatedArtifacts;
  const registry = new AgentToolRegistry();
  const currentDefinitions = definitions();
  for (const definition of currentDefinitions) registry.register(definition);
  generatedArtifacts = Object.freeze(
    Object.fromEntries(
      currentDefinitions.map((definition) => [
        `${definition.id}@${definition.schemaVersion}`,
        registry.serializedArtifact(definition.id, definition.schemaVersion),
      ]),
    ),
  );
  return generatedArtifacts;
}

export function checkAgentToolArtifacts(
  read: (url: URL) => string = (url) => readFileSync(url, "utf8"),
  list: () => readonly string[] = listArtifactFilenames,
): void {
  const generated = generatedAgentToolArtifacts();
  assertAgentToolArtifactContractSet(
    Object.keys(generated),
    Object.keys(artifactUrls),
  );
  assertArtifactFileSet(list());
  for (const [filename, hash] of Object.entries(historicalArtifactHashes)) {
    if (
      createHash("sha256")
        .update(read(new URL(`./artifacts/${filename}`, import.meta.url)))
        .digest("hex") !== hash
    ) {
      throw new Error(`agent_tool_historical_artifact_changed:${filename}`);
    }
  }
  for (const [contract, url] of Object.entries(artifactUrls)) {
    if (read(url) !== generated[contract]) {
      throw new Error(
        `agent_tool_artifact_stale:${contract}; regenerate the checked-in contract artifact`,
      );
    }
  }
}

export function writeAgentToolArtifacts(
  write: (url: URL, value: string) => void = (url, value) =>
    writeFileSync(url, value, "utf8"),
  list: () => readonly string[] = listArtifactFilenames,
  remove: (url: URL) => void = (url) => unlinkSync(url),
): void {
  const generated = generatedAgentToolArtifacts();
  for (const [contract, url] of Object.entries(artifactUrls)) {
    const value = generated[contract];
    if (value === undefined) {
      throw new Error(`agent_tool_artifact_missing:${contract}`);
    }
    write(url, value);
  }
  for (const filename of orphanArtifactFilenames(list())) {
    remove(new URL(`./artifacts/${filename}`, import.meta.url));
  }
}

const invokedPath = process.argv[1];
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) {
  if (process.argv.includes("--write")) writeAgentToolArtifacts();
  else checkAgentToolArtifacts();
}
