#!/usr/bin/env node
import readline from "node:readline";
import { randomUUID } from "node:crypto";

if (process.argv.includes("/usage")) {
  const args = process.argv.slice(2);
  const settings = args.indexOf("--settings");
  const { readFile, readdir, stat, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const cwd = process.cwd();
  const root = args[args.indexOf("--gemini_dir") + 1], data = args[args.indexOf("--app_data_dir") + 1];
  if (root !== join(cwd, ".gemini") || data !== "antigravity-cli" || (await readdir(cwd)).join() !== ".gemini" ||
      (await readdir(root)).join() !== data || process.env.HOME !== cwd || process.env.TMPDIR !== cwd) process.exit(2);
  const appData = join(root, data);
  const token = join(appData, "antigravity-oauth-token");
  if ((await readdir(appData)).join() !== "antigravity-oauth-token" || (await stat(token)).mode % 0o1000 !== 0o600 ||
      await readFile(token, "utf8") !== "fixture token") process.exit(2);
  await writeFile(token, "refreshed fixture token");
  if (settings < 0 || JSON.parse(args[settings + 1]).disableSlashCommands !== false ||
      args[args.indexOf("--output-format") + 1] !== "json" || args[args.indexOf("-p") + 1] !== "/usage") process.exit(2);
  for await (const chunk of process.stdin) if (chunk.length) process.exit(2);
  const reset = new Date(Date.now() + 6 * 3_600_000).toISOString();
  const groups = [["gemini", .74, .88, reset], ["3p", 1, 1, "1970-01-01T00:00:00Z"]].map(([key, weekly, short, reset_time]) =>
    ({ buckets: [{ id: `${key}-weekly`, window: "weekly", remaining_fraction: weekly, reset_time },
      { id: `${key}-5h`, window: "5h", remaining_fraction: short, reset_time }] }));
  console.log(JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups } } }));
  process.exit(0);
}

let sessionId;
let pendingPrompt;
let permissionPrompt;
let permissionRequestId;
let loadWaitingForPermission;
const loadPermission = process.env.AGY_FIXTURE_LOAD_PERMISSION;
let queuedSteer;
let withdrawnSteer;
let history;
let currentModel = "fixture-model";
let thinking = "low";
let mode = "default";
const geminiFlag = process.argv.indexOf("--gemini-dir");
const geminiDirectory = geminiFlag >= 0 ? process.argv[geminiFlag + 1] : undefined;
const openHistory = geminiDirectory ? (await import("./native-history-fixture.mjs")).openFixtureHistory : undefined;
const skipToolPermissions = process.argv.includes("--dangerously-skip-permissions");

const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
const update = value => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } })}\n`);
function configOptions() {
  return [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
      options: [{ value: "fixture-model", name: "Fixture Model" }, { value: "fixture-alt", name: "Fixture Alternate" },
        ...(process.env.AGY_FIXTURE_QUOTA ? [{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }, { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }] : [])] },
    { id: "thought_level", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: thinking,
      options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }, { value: "xhigh", name: "xhigh" }] },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode,
      options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
  ];
}
const setup = () => ({ configOptions: configOptions(), modes: { currentModeId: mode, availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] } });
function stream(text) { update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }); }
function finish(prompt, content, stopReason = "end_turn") {
  if (prompt.index !== undefined) history.response(prompt.index, content, stopReason === "cancelled" ? 16 : 2);
  reply(prompt.id, { stopReason });
}
function requestPermission(requestSessionId = sessionId) {
  permissionRequestId = randomUUID();
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: permissionRequestId, method: "session/request_permission", params: {
    sessionId: requestSessionId, toolCall: { toolCallId: `tool-${permissionRequestId}`, title: "Read file", status: "pending" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }],
  } })}\n`);
}

try {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (!message.method) {
      if (message.id === permissionRequestId && loadWaitingForPermission !== undefined) {
        const load = loadWaitingForPermission;
        loadWaitingForPermission = undefined;
        if (loadPermission === "stall") continue;
        if (loadPermission === "wrong_session" ? message.error : message.result?.outcome?.optionId === "allow") reply(load, setup());
        else process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: load, error: { code: -32002, message: "Load failed" } })}\n`);
        continue;
      }
      if (message.id === permissionRequestId && permissionPrompt) {
        if (queuedSteer && message.result?.outcome?.optionId !== "allow") {
          // Native cancellation can end at the denied tool with no final
          // assistant response. The queued steer was never consumed.
          if (permissionPrompt.index !== undefined) history.cancelAtPermission(permissionPrompt.index);
          reply(permissionPrompt.id, { stopReason: "cancelled" });
          reply(queuedSteer.id, { stopReason: "cancelled" });
          permissionPrompt = undefined;
          queuedSteer = undefined;
          continue;
        }
        const text = `Permission ${message.result?.outcome?.optionId === "allow" ? "allowed" : "declined"}.`;
        stream(text);
        finish(permissionPrompt, text);
        permissionPrompt = undefined;
        if (queuedSteer) {
          finish({ id: queuedSteer.id, index: history?.begin(queuedSteer.stored) }, "Queued steer consumed.");
          queuedSteer = undefined;
        }
      }
      continue;
    }
    switch (message.method) {
      case "initialize": reply(message.id, { protocolVersion: 1, agentInfo: { name: "antigravity", version: process.env.AGY_FIXTURE_VERSION ?? "1.5.18" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} }, promptCapabilities: { image: true, embeddedContext: true } }, authMethods: [{ id: "oauth-personal", name: "Google sign-in" }] }); break;
      case "authenticate": reply(message.id, {}); break;
      case "session/new":
        sessionId = randomUUID();
        history?.close();
        history = openHistory?.(geminiDirectory, sessionId, message.params.cwd);
        reply(message.id, { sessionId, ...setup() });
        break;
      case "session/load":
        sessionId = message.params.sessionId;
        history?.close();
        history = openHistory?.(geminiDirectory, sessionId, message.params.cwd);
        if (loadPermission) {
          requestPermission(loadPermission === "wrong_session" ? randomUUID() : sessionId);
          if (loadPermission !== "immediate") { loadWaitingForPermission = message.id; break; }
        }
        reply(message.id, setup());
        break;
      case "session/list": reply(message.id, { sessions: [] }); break;
      case "session/set_config_option": {
        const { configId, value } = message.params;
        if (configId === "model") { currentModel = value; thinking = "low"; }
        if (configId === "thought_level") thinking = value;
        if (configId === "mode") mode = value;
        reply(message.id, { configOptions: configOptions() }); break;
      }
      case "session/set_mode": mode = message.params.modeId; reply(message.id, {}); break;
      case "session/prompt": {
        const stored = message.params.prompt.find(block => block.type === "text")?.text ?? "";
        // Persist the exact ACP text so main must authenticate its correlation.
        const userText = stored.startsWith("<sedes-antigravity-") ? stored.slice(stored.indexOf(">\n") + 2) : stored;
        if (pendingPrompt?.permissionAfterSteer) {
          queuedSteer = { id: message.id, stored };
          permissionPrompt = pendingPrompt;
          pendingPrompt = undefined;
          requestPermission();
          break;
        }
        if (pendingPrompt && userText === "withdraw on Stop") {
          queuedSteer = { id: message.id, stored, createdAt: Date.now() };
          pendingPrompt.text += " Steer queued.";
          if (pendingPrompt.index !== undefined) history.response(pendingPrompt.index, pendingPrompt.text);
          stream(" Steer queued.");
          break;
        }
        const prompt = { id: message.id, index: history?.begin(stored, withdrawnSteer) };
        withdrawnSteer = undefined;
        if (userText === "permission") {
          if (skipToolPermissions) {
            stream("Permission skipped.");
            finish(prompt, "Permission skipped.");
            break;
          }
          if (prompt.index !== undefined) history.response(prompt.index, "Awaiting permission.");
          stream("Awaiting permission.");
          permissionPrompt = prompt;
          requestPermission(); break;
        }
        if (userText === "wait" || userText === "permission after steer") {
          const text = userText === "wait" ? `Streaming ${currentModel} at ${thinking} effort in ${mode} mode.` : "Waiting for a steer before requesting permission.";
          pendingPrompt = { ...prompt, text, permissionAfterSteer: userText === "permission after steer" };
          if (prompt.index !== undefined) history.response(prompt.index, text);
          stream(text);
          break;
        }
        if (userText === "background") {
          update({ sessionUpdate: "tool_call", toolCallId: "command-background", kind: "execute", title: "Command", status: "in_progress" });
          finish(prompt, "Background command started.");
          setTimeout(() => {
            update({ sessionUpdate: "tool_call_update", toolCallId: "command-background", status: "completed" });
            stream("Background command finished.");
          }, 100); break;
        }
        stream("Fixture response.");
        finish(prompt, "Fixture response.");
        break;
      }
      case "session/cancel":
        if (pendingPrompt) {
          finish(pendingPrompt, pendingPrompt.text, "cancelled");
          pendingPrompt = undefined;
          if (queuedSteer) {
            reply(queuedSteer.id, { stopReason: "cancelled" });
            withdrawnSteer = queuedSteer;
            queuedSteer = undefined;
          }
        }
        break;
      default:
        if (message.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unknown method" } })}\n`);
    }
  }
} finally {
  history?.close();
}
