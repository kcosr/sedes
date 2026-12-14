import { randomBytes } from "node:crypto";
import type { OwnedProcessGroupIdentity } from "../../../runtime/owned-process-group.js";
import { isRecord } from "../../../../shared/json-guards.js";

export type ClaudeWorkerSupervisionMessage =
  | Readonly<{
      readonly type: "ready";
      readonly token: string;
      readonly expectedDigest: string;
      readonly expectedBuild: string;
      readonly carrierGeneration: number;
      readonly sessionNonce: string;
    }>
  | Readonly<{
      readonly type: "process_group_registered" | "process_group_unregistered" | "process_group_registered_ack";
      readonly token: string;
      readonly group: OwnedProcessGroupIdentity;
    }>;

export interface ClaudeProcessGroupRegistrar {
  register(group: OwnedProcessGroupIdentity): void | Promise<void>;
  unregister(group: OwnedProcessGroupIdentity): void;
  close(): void | Promise<void>;
}

export function createClaudeWorkerParentToken(): string {
  return randomBytes(32).toString("base64url");
}

export function createClaudeProcessGroupRegistrar(input: {
  readonly token: string;
  readonly onFailure: (error: Error) => void;
}): ClaudeProcessGroupRegistrar {
  if (
    !validParentToken(input.token) ||
    typeof process.send !== "function" ||
    !process.connected ||
    process.channel === undefined
  ) {
    throw new Error("claude_runtime_worker_parent_ipc_required");
  }
  let failed = false;
  const pending = new Map<
    number,
    {
      readonly startTime: string;
      readonly resolve: () => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  const fail = (error: Error) => {
    if (failed) return;
    failed = true;
    process.removeListener("message", onMessage);
    process.removeListener("disconnect", disconnected);
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
    input.onFailure(error);
  };
  const onMessage = (value: unknown) => {
    try {
      const message = parseClaudeWorkerSupervisionMessage(value, input.token);
      if (message.type !== "process_group_registered_ack") {
        throw new Error("claude_runtime_worker_parent_ipc_ack_invalid");
      }
      const waiter = pending.get(message.group.pid);
      if (waiter?.startTime !== message.group.startTime) {
        throw new Error("claude_runtime_worker_parent_ipc_ack_unknown");
      }
      pending.delete(message.group.pid);
      clearTimeout(waiter.timer);
      waiter.resolve();
    } catch (error) {
      fail(
        error instanceof Error
          ? error
          : new Error("claude_runtime_worker_parent_ipc_ack_invalid"),
      );
    }
  };
  const disconnected = () => fail(new Error("claude_runtime_worker_parent_ipc_disconnected"));
  process.on("message", onMessage);
  process.once("disconnect", disconnected);
  const send = (
    type: "process_group_registered" | "process_group_unregistered",
    group: OwnedProcessGroupIdentity,
  ) => {
    if (failed || !process.connected || !validGroup(group)) {
      throw new Error("claude_runtime_worker_parent_ipc_unavailable");
    }
    process.send!(
      { type, token: input.token, group } satisfies ClaudeWorkerSupervisionMessage,
      (error) => {
        if (!error || failed) return;
        fail(
          new Error("claude_runtime_worker_parent_ipc_failed", { cause: error }),
        );
      },
    );
  };
  return Object.freeze({
    register: (group: OwnedProcessGroupIdentity) =>
      new Promise<void>((resolve, reject) => {
        if (pending.has(group.pid)) {
          reject(new Error("claude_runtime_worker_parent_ipc_registration_duplicate"));
          return;
        }
        const timer = setTimeout(() => {
          pending.delete(group.pid);
          const error = new Error("claude_runtime_worker_parent_ipc_ack_timeout");
          reject(error);
          fail(error);
        }, 5_000);
        timer.unref?.();
        pending.set(group.pid, { startTime: group.startTime, resolve, reject, timer });
        try {
          send("process_group_registered", group);
        } catch (error) {
          clearTimeout(timer);
          pending.delete(group.pid);
          reject(error);
        }
      }),
    unregister: (group: OwnedProcessGroupIdentity) => send("process_group_unregistered", group),
    close: () => {
      if (failed) return;
      failed = true;
      process.removeListener("message", onMessage);
      process.removeListener("disconnect", disconnected);
      const error = new Error("claude_runtime_worker_parent_ipc_closed");
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      pending.clear();
      if (process.connected) process.disconnect?.();
    },
  });
}

export function validParentToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/u.test(value);
}

function validGroup(value: unknown): value is OwnedProcessGroupIdentity {
  return isRecord(value) && Object.keys(value).sort().join(",") === "pid,startTime" &&
    typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 1 && value.pid <= 2_147_483_647 &&
    typeof value.startTime === "string" && /^[A-Za-z0-9 :]{1,64}$/u.test(value.startTime);
}

export function parseClaudeWorkerSupervisionMessage(
  value: unknown,
  expectedToken: string,
): ClaudeWorkerSupervisionMessage {
  if (!validParentToken(expectedToken) || !isRecord(value) || value.token !== expectedToken) {
    throw new Error("claude_runtime_worker_parent_ipc_message_invalid");
  }
  if (
    value.type === "process_group_registered" ||
    value.type === "process_group_unregistered" ||
    value.type === "process_group_registered_ack"
  ) {
    if (
      Object.keys(value).sort().join("\0") !== "group\0token\0type" ||
      !validGroup(value.group)
    ) {
      throw new Error("claude_runtime_worker_parent_ipc_message_invalid");
    }
    return value as ClaudeWorkerSupervisionMessage;
  }
  if (
    value.type !== "ready" ||
    Object.keys(value).sort().join("\0") !==
      "carrierGeneration\0expectedBuild\0expectedDigest\0sessionNonce\0token\0type" ||
    typeof value.expectedDigest !== "string" ||
    !/^[0-9a-f]{64}$/u.test(value.expectedDigest) ||
    typeof value.expectedBuild !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u.test(value.expectedBuild) ||
    !Number.isSafeInteger(value.carrierGeneration) ||
    (value.carrierGeneration as number) <= 0 ||
    typeof value.sessionNonce !== "string" ||
    !/^[A-Za-z0-9_-]{32,160}$/u.test(value.sessionNonce)
  ) {
    throw new Error("claude_runtime_worker_parent_ipc_message_invalid");
  }
  return value as ClaudeWorkerSupervisionMessage;
}
