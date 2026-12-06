import { randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import type { RealtimeReplyMode, RealtimeResponsesModel, RealtimeResponsesReasoningEffort } from "../../shared/protocol/application-preferences.js";

export interface RealtimeVoiceProviderConnection {
  readonly answerSdp: string;
  send(event: Readonly<Record<string, unknown>>): void;
  /** True only after OpenAI confirms session finalization. */
  close(): Promise<boolean>;
}

type RealtimeVoiceProviderDelegation =
  | { type: "client"; replyMode: RealtimeReplyMode; answerCasualQuestions: boolean; acknowledgeHandoffs: boolean }
  | { type: "responses"; model: RealtimeResponsesModel; reasoningEffort: RealtimeResponsesReasoningEffort | null };

type RealtimeVoiceDisconnectReason = "responses_validation_failed";

export interface RealtimeVoiceProvider {
  start(input: {
    offerSdp: string;
    delegation: RealtimeVoiceProviderDelegation;
    standbySeconds: number | null;
    signal: AbortSignal;
    onEvent: (event: Record<string, unknown>) => void;
    onDisconnect: (reason?: RealtimeVoiceDisconnectReason) => void;
  }): Promise<RealtimeVoiceProviderConnection>;
}

const LIVE_SESSIONS = "https://api.openai.com/v1/live/sessions";
const LIVE_SIDEBAND = "wss://api.openai.com/v1/live/sessions";
const CREATE_MILLISECONDS = 18_000;
const ATTACH_MILLISECONDS = 5_000;
const CLOSE_MILLISECONDS = 3_000;
const PING_MILLISECONDS = 30_000;
const MAX_SDP_LENGTH = 96 * 1024;
const MAX_CREATE_RESPONSE_BYTES = 256 * 1024;

const DEFAULT_DELEGATION_INSTRUCTIONS =
  "Delegate every substantive question, task, correction, and follow-up to the default thread, including general questions.";

const CASUAL_QUESTION_INSTRUCTIONS = [
  "Answer casual conversation and simple self-contained questions directly when they can be answered without thread context, tools, up-to-date information, or actions.",
  "Delegate to the default thread when the caller explicitly requests a handoff, follows up on or corrects delegated work, or asks for something that requires thread context, tools, up-to-date information, or actions.",
  "If unsure whether to answer directly, delegate to the default thread.",
].join(" ");

const HANDOFF_ACKNOWLEDGMENT_INSTRUCTIONS =
  "When the application provides “Handoff accepted.” as the spoken handoff cue, acknowledge receipt in one short, natural phrase, then listen. " +
  "If the caller has already started speaking again, skip the acknowledgment and keep listening.";

const RESPONSES_CALL_INSTRUCTIONS = [
  "You are the Sedes voice assistant. Speak briefly, let the caller finish, and yield when interrupted.",
  "Answer casual conversation and simple self-contained questions directly. Delegate requests that need web search or careful reasoning to the backend.",
  "For current information such as weather, news, or schedules, delegate to the backend and wait for verified information before answering.",
  "Ask for essential missing details and say when a lookup is unavailable. Ask the caller to use Hang up when they want to end the call.",
].join(" ");

const RESPONSES_BACKEND_INSTRUCTIONS =
  "Use web search to verify current information, including current weather and forecasts. Return a concise, factual result for a spoken answer. Say when you cannot verify the answer.";

function liveInstructions(replyMode: RealtimeReplyMode, answerCasualQuestions: boolean, acknowledgeHandoffs: boolean): string {
  const agentToolReplies = replyMode === "agent_tool";
  const pendingRequestInstruction = answerCasualQuestions
    ? "Delegate new requests that meet these criteria even while previous requests are still open."
    : "Delegate new requests even while previous requests are still open.";
  const instructions = [
    "You are the Sedes voice interface. Speak briefly, let the caller finish, and yield when interrupted.",
    answerCasualQuestions ? CASUAL_QUESTION_INSTRUCTIONS : DEFAULT_DELEGATION_INSTRUCTIONS,
    agentToolReplies ? pendingRequestInstruction : "The thread agent has the context and can ask for any clarification it needs.",
    "Handle greetings and requests to repeat unclear speech in the call. Ask the caller to use End call when they want to hang up.",
    agentToolReplies
      ? "Use admission receipts and progress context silently. When asked about status, use the verified information in those updates. Speak returned answers and delivery problems provided for speech. A single answer can cover several requests."
      : "Wait for the application update before saying a request was sent. Speak the facts in the returned result, and confirm completion only when the result supports it.",
  ];
  if (agentToolReplies && acknowledgeHandoffs) instructions.push(HANDOFF_ACKNOWLEDGMENT_INSTRUCTIONS);
  return instructions.join(" ");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function readCreateResponse(response: Response): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("OpenAI Live could not create the session.");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("OpenAI Live returned no session response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
      size += value.byteLength;
      if (size > MAX_CREATE_RESPONSE_BYTES) throw new Error("OpenAI Live session response exceeded its size limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

class OpenAiLiveSideband {
  readonly #socket: WebSocket;
  #opened = false;
  #disposed = false;
  #finalized = false;
  #disconnected = false;
  #pong = true;
  #pingTimer: ReturnType<typeof setInterval> | undefined;
  #finishClose: ((confirmed: boolean) => void) | undefined;

  constructor(apiKey: string, sessionId: string, private readonly handlers?: {
    onEvent: (event: Record<string, unknown>) => void;
    onDisconnect: (reason?: RealtimeVoiceDisconnectReason) => void;
  }) {
    this.#socket = new WebSocket(`${LIVE_SIDEBAND}/${encodeURIComponent(sessionId)}/attach`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      handshakeTimeout: ATTACH_MILLISECONDS,
      maxPayload: 512 * 1024,
      perMessageDeflate: false,
    });
    this.#socket.once("open", () => {
      this.#opened = true;
      this.#pingTimer = setInterval(() => this.#ping(), PING_MILLISECONDS);
      this.#pingTimer.unref();
    });
    this.#socket.on("pong", () => { this.#pong = true; });
    this.#socket.on("message", (data, binary) => {
      if (!binary) this.#receive(data);
    });
    this.#socket.on("error", () => this.#lost());
    this.#socket.once("close", () => this.#lost());
  }

  ready(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#socket.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.#socket.readyState !== WebSocket.CONNECTING) return Promise.reject(new Error("OpenAI Live control connection closed."));
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        this.#socket.off("open", opened);
        this.#socket.off("error", failed);
        this.#socket.off("close", failed);
        signal?.removeEventListener("abort", cancelled);
        if (error) reject(error);
        else resolve();
      };
      const opened = () => finish();
      const failed = () => finish(new Error("OpenAI Live control connection failed."));
      const cancelled = () => finish(new Error("Live call setup was cancelled."));
      this.#socket.once("open", opened).once("error", failed).once("close", failed);
      signal?.addEventListener("abort", cancelled, { once: true });
    });
  }

  send(event: Readonly<Record<string, unknown>>): void {
    if (this.#socket.readyState !== WebSocket.OPEN || this.#socket.bufferedAmount > 64 * 1024) {
      throw new Error("OpenAI Live control connection is unavailable.");
    }
    this.#socket.send(JSON.stringify(event), (error) => { if (error) this.#lost(); });
  }

  async close(): Promise<boolean> {
    if (this.#finalized || this.#socket.readyState !== WebSocket.OPEN) {
      this.dispose();
      return this.#finalized;
    }
    try {
      return await new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => finish(false), CLOSE_MILLISECONDS);
        const finish = (confirmed: boolean) => {
          clearTimeout(timeout);
          this.#finishClose = undefined;
          resolve(confirmed);
        };
        this.#finishClose = finish;
        try { this.send({ type: "session.close", event_id: randomUUID() }); }
        catch { finish(false); }
      });
    } finally {
      this.dispose();
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    clearInterval(this.#pingTimer);
    this.#socket.terminate();
  }

  #ping(): void {
    if (this.#socket.readyState !== WebSocket.OPEN || !this.#pong) {
      this.#lost();
      this.dispose();
      return;
    }
    this.#pong = false;
    this.#socket.ping(undefined, undefined, (error) => { if (error) this.#lost(); });
  }

  #receive(data: RawData): void {
    let event: Record<string, unknown> | undefined;
    try {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
      event = record(JSON.parse(bytes.toString("utf8")));
    } catch { return; }
    if (event?.type === "session.closed") {
      this.#finalized = true;
      this.#lost();
    } else if (event?.type === "error") {
      // Closing can reject appends that were still waiting on the session timeline.
      if (!this.#finishClose) {
        const code = record(event.error)?.code;
        this.#lost(code === "responses_validation_failed" ? code : undefined);
      }
    } else if (event?.type === "session.input_transcript.delta" || event?.type === "session.output_transcript.delta" ||
      event?.type === "session.delegation.created" || event?.type === "session.paused" || event?.type === "session.resumed") {
      this.handlers?.onEvent(event);
    }
    // Reflected audio and provider-hosted Responses results stay off the application event path.
  }

  #lost(reason?: RealtimeVoiceDisconnectReason): void {
    clearInterval(this.#pingTimer);
    if (this.#finishClose) this.#finishClose(this.#finalized);
    else if (this.#opened && !this.#disposed && !this.#disconnected) {
      this.#disconnected = true;
      this.handlers?.onDisconnect(reason);
    }
  }
}

async function finishSession(apiKey: string, sessionId: string, existing?: OpenAiLiveSideband): Promise<boolean> {
  if (existing && await existing.close()) return true;
  // A lost sideband does not prove that the peer stopped. Reattach only to end it.
  const cleanup = new OpenAiLiveSideband(apiKey, sessionId);
  try {
    await cleanup.ready();
    return await cleanup.close();
  } catch { return false; }
  finally { cleanup.dispose(); }
}

export function createOpenAiLiveProvider(apiKey: string): RealtimeVoiceProvider {
  return {
    async start({ offerSdp, delegation, standbySeconds, signal, onEvent, onDisconnect }) {
      signal.throwIfAborted();
      // Once the POST is sent, collect a bounded late response even if End races setup.
      // A known provider session can then be closed without giving the device its answer.
      const response = await fetch(LIVE_SESSIONS, {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          session: {
            model: "gpt-live-1.1",
            instructions: delegation.type === "client"
              ? liveInstructions(delegation.replyMode, delegation.answerCasualQuestions, delegation.acknowledgeHandoffs)
              : RESPONSES_CALL_INSTRUCTIONS,
            audio: { output: { voice: "marin" } },
            wake_policy: { type: "speech" },
            ...(standbySeconds === null ? {} : { idle_timeout_s: standbySeconds }),
            delegation: delegation.type === "client"
              ? { type: "client", acknowledgement_delay_ms: 800 }
              : {
                type: "responses",
                responses: {
                  model: delegation.model,
                  ...(delegation.reasoningEffort === null ? {} : { reasoning: { effort: delegation.reasoningEffort } }),
                  tools: [{ type: "web_search" }],
                  tool_choice: "auto",
                  instructions: RESPONSES_BACKEND_INSTRUCTIONS,
                },
              },
            client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } },
            store: false,
          },
          transport: { type: "webrtc", sdp: offerSdp },
        }),
        signal: AbortSignal.timeout(CREATE_MILLISECONDS),
      });
      const payload = record(await readCreateResponse(response));
      const id = record(payload?.session)?.id;
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(id)) {
        throw new Error("OpenAI Live returned an invalid session identity.");
      }
      let sideband: OpenAiLiveSideband | undefined;
      try {
        signal.throwIfAborted();
        const transport = record(payload?.transport);
        const answerSdp = transport?.sdp;
        if (transport?.type !== "webrtc" || typeof answerSdp !== "string" || !answerSdp.trim() || answerSdp.length > MAX_SDP_LENGTH) {
          throw new Error("OpenAI Live returned an invalid media answer.");
        }
        const connected = new OpenAiLiveSideband(apiKey, id, { onEvent, onDisconnect });
        sideband = connected;
        await connected.ready(signal);
        signal.throwIfAborted();
        let closing: Promise<boolean> | undefined;
        return {
          answerSdp,
          send: (event) => connected.send(event),
          close: () => closing ??= finishSession(apiKey, id, connected),
        };
      } catch (error) {
        await finishSession(apiKey, id, sideband).catch(() => undefined);
        throw error;
      }
    },
  };
}
