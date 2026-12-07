import { afterEach, expect, it, vi } from "vitest";
import { attachmentDiagnostic, attachmentDiagnosticError } from "../../src/server/diagnostics/attachment-diagnostics.js";
import { AntigravityError } from "../../src/server/backends/antigravity/port.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("retains Claude machine codes while excluding provider exception text", () => {
  expect(attachmentDiagnosticError(new Error("claude_sdk_initialization_timeout")))
    .toEqual([{ name: "Error", code: "claude_sdk_initialization_timeout" }]);
  expect(attachmentDiagnosticError(new Error("Claude rejected private prompt text")))
    .toEqual([{ name: "Error" }]);
});

it("retains Antigravity machine codes while excluding native exception text", () => {
  const failure = new AntigravityError("antigravity_native_semantic_layout_incompatible", "not_sent", {
    cause: new AntigravityError("Private prompt and path"),
  });
  expect(attachmentDiagnosticError(failure)).toEqual([
    { name: "AntigravityError", code: "antigravity_native_semantic_layout_incompatible" },
    { name: "AntigravityError" },
  ]);
});

it("correlates native Pi handles and preserves machine errors without provider text", () => {
  vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const cause = Object.assign(new Error("secret prompt and /private/session"), { name: "PiRpcCallError", code: "pi_rpc_invalid_response" });
  const failure = Object.assign(new Error("private native error", { cause }), { name: "PiNativeError", code: "pi_native_session_ended" });
  attachmentDiagnostic("pi_native_read_failed", { applicationThreadId: "thread", runtimeId: "runtime", handleId: "handle",
    handleGeneration: "generation", diagnosticCode: "pi_managed_frame_invalid" }, failure);
  expect(JSON.parse(String(log.mock.calls[0]![0]).replace("[delivery-attachment] ", ""))).toMatchObject({
    applicationThreadId: "thread", runtimeId: "runtime", handleId: "handle", handleGeneration: "generation", diagnosticCode: "pi_managed_frame_invalid",
    errors: [{ name: "PiNativeError", code: "pi_native_session_ended" }, { name: "PiRpcCallError", code: "pi_rpc_invalid_response" }],
  });
  expect(log.mock.calls[0]![0]).not.toMatch(/secret|private|prompt/u);
});

it("does not inspect diagnostic fields while disabled", () => {
  vi.stubEnv("SEDES_DEBUG_DELIVERY", "");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const fields = { get reason(): string { throw new Error("must not inspect"); } };
  expect(() => attachmentDiagnostic("attachment_lost", fields)).not.toThrow();
  expect(log).not.toHaveBeenCalled();
});

it("records bounded causes and known classes without exception text, stacks, or arbitrary properties", () => {
  const root = new Error("sidecar_unavailable");
  const database = Object.assign(new Error("SQL failed at /private/session with prompt-secret"), { name: "SqliteError", code: "SQLITE_CONSTRAINT_CHECK" });
  const remote = Object.assign(new Error("private-provider-content"), { name: "CodexRpcRemoteError", code: -32603, data: "private-payload" });
  root.cause = new AggregateError([database, remote, root], "private-aggregate-message");
  const result = attachmentDiagnosticError(root);
  expect(result).toEqual([{ name: "Error", code: "sidecar_unavailable" }, { name: "AggregateError" },
    { name: "SqliteError", code: "SQLITE_CONSTRAINT_CHECK" }, { name: "CodexRpcRemoteError", code: -32603 }]);
  expect(JSON.stringify(result)).not.toMatch(/private|prompt|stack/u);
  const chain = new Error("not-a-code");
  let current = chain;
  for (let index = 0; index < 20; index++) { current.cause = new Error("sidecar_closed"); current = current.cause as Error; }
  expect(attachmentDiagnosticError(chain)).toHaveLength(4);
});

it("redacts unsafe close reasons, signals and classes and ignores unrecognized fields", () => {
  vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  attachmentDiagnostic("attachment_lost", { reason: "/private/token", signal: "SECRET", backendInstanceId: "backend", durationMs: 12.346,
    ...{ payload: "must-not-serialize" } }, Object.assign(new Error("/private/token"), { name: "SecretClass" }));
  expect(log).toHaveBeenCalledOnce();
  expect(JSON.parse(String(log.mock.calls[0]![0]).replace("[delivery-attachment] ", ""))).toMatchObject({
    event: "attachment_lost", reason: "redacted", signal: "redacted", backendInstanceId: "backend", durationMs: 12.35, errors: [{ name: "Error" }],
  });
  expect(log.mock.calls[0]![0]).not.toMatch(/private|SECRET|SecretClass|must-not-serialize/u);
});

it("never throws when exception inspection or the log sink fails", () => {
  vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
  const error = new Error("private");
  Object.defineProperty(error, "name", { get() { throw new Error("getter failed"); } });
  expect(attachmentDiagnosticError(error)).toEqual([{ name: "DiagnosticUnavailable" }]);
  vi.spyOn(console, "error").mockImplementation(() => { throw new Error("logger failed"); });
  expect(() => attachmentDiagnostic("attachment_lost", {}, error)).not.toThrow();
});


it("admits only UUID session identifiers and bounded worker failure evidence", () => {
  vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  attachmentDiagnostic("claude_worker_session_failed", { nativeSessionId: "11111111-1111-4111-8111-111111111111", pid: 42, parentPid: 41, sessionCount: 2 }, new Error("managed_worker_stderr_overflow"));
  const record = JSON.parse(String(log.mock.calls[0]![0]).replace("[delivery-attachment] ", ""));
  expect(record).toMatchObject({ nativeSessionId: "11111111-1111-4111-8111-111111111111", pid: 42, parentPid: 41, sessionCount: 2, errors: [{ code: "managed_worker_stderr_overflow" }] });
  attachmentDiagnostic("claude_worker_session_failed", { nativeSessionId: "/private/session-secret" });
  expect(log.mock.calls[1]![0]).toContain('"nativeSessionId":"redacted"');
  expect(log.mock.calls[1]![0]).not.toContain("session-secret");
});


it("retains normalized backend codes and exact transport closure tokens", () => {
  expect(attachmentDiagnosticError(Object.assign(new Error("private provider description"), { name: "BackendError", backendCode: "claude_persistent_query_failed" })))
    .toEqual([{ name: "BackendError", code: "claude_persistent_query_failed" }]);
  expect(attachmentDiagnosticError(Object.assign(new Error("end"), { name: "SidecarProtocolDeliveryError" })))
    .toEqual([{ name: "SidecarProtocolDeliveryError", code: "end" }]);
  expect(attachmentDiagnosticError(Object.assign(new Error("private message"), { backendCode: "/private/credential" })))
    .toEqual([{ name: "Error" }]);
});

it("admits machine-only SSH diagnostics and bounded event pressure", () => {
  vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  attachmentDiagnostic("sidecar_byte_stream_closed", { diagnosticCode: "sidecar_upstream_detached", exitCode: 255, signal: null,
    queuedEventBytes: 123, queuedEventCount: 16 });
  expect(JSON.parse(String(log.mock.calls[0]![0]).replace("[delivery-attachment] ", ""))).toMatchObject({
    diagnosticCode: "sidecar_upstream_detached", exitCode: 255, signal: null, queuedEventBytes: 123, queuedEventCount: 16,
  });
  attachmentDiagnostic("sidecar_byte_stream_closed", { diagnosticCode: "private_account_name" });
  expect(log.mock.calls[1]![0]).toContain('"diagnosticCode":"redacted"');
  expect(log.mock.calls[1]![0]).not.toContain("private_account_name");
});

it.each(["process_exit", "orphaned_process_group", "process_cleanup_failed", "invalid_inbound_frame"])(
  "retains the owned transport's %s closure reason", reason => {
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    attachmentDiagnostic("pi_rpc_transport_closed", { reason });
    expect(JSON.parse(String(log.mock.calls[0]![0]).replace("[delivery-attachment] ", ""))).toMatchObject({ reason });
  });
