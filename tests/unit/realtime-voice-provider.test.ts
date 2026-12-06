import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAiLiveProvider } from "../../src/server/domain/realtime-voice-provider.js";

type FakeSocket = {
  url: string;
  headers: Record<string, string>;
  messages: Record<string, unknown>[];
  open(): void;
  receive(event: Record<string, unknown>): void;
};
const sockets = vi.hoisted(() => [] as FakeSocket[]);

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class Socket extends EventEmitter implements FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readonly messages: Record<string, unknown>[] = [];
    readonly headers: Record<string, string>;
    readonly bufferedAmount = 0;
    readyState = Socket.CONNECTING;
    constructor(readonly url: string, options: { headers: Record<string, string> }) {
      super();
      this.headers = options.headers;
      sockets.push(this);
    }
    open(): void {
      this.readyState = Socket.OPEN;
      this.emit("open");
    }
    receive(event: Record<string, unknown>): void {
      this.emit("message", Buffer.from(JSON.stringify(event)), false);
    }
    send(message: string, callback: () => void): void {
      this.messages.push(JSON.parse(message));
      callback();
    }
    terminate(): void {
      this.readyState = Socket.CLOSED;
      this.emit("close");
    }
  }
  return { default: Socket };
});

const providerResponse = () => Response.json({ session: { id: "live_fixture" }, transport: { type: "webrtc", sdp: "answer" } });
const waitForSocket = async (index = 0) => {
  await vi.waitFor(() => expect(sockets[index]).toBeDefined(), { interval: 5 });
  return sockets[index]!;
};

const previousAutomaticPrompt = [
  "You are the Sedes voice interface. Speak briefly, let the caller finish, and yield when interrupted.",
  "Delegate every substantive question, task, correction, and follow-up to the default thread, including general questions. The thread agent has the context and can ask for any clarification it needs.",
  "Handle greetings and requests to repeat unclear speech in the call. Ask the caller to use End call when they want to hang up.",
  "Wait for the application update before saying a request was sent. Speak the facts in the returned result, and confirm completion only when the result supports it.",
].join(" ");
const previousAgentToolPrompt = [
  "You are the Sedes voice interface. Speak briefly, let the caller finish, and yield when interrupted.",
  "Delegate every substantive question, task, correction, and follow-up to the default thread, including general questions. Delegate new requests even while previous requests are still open.",
  "Handle greetings and requests to repeat unclear speech in the call. Ask the caller to use End call when they want to hang up.",
  "Use admission receipts and progress context silently. When asked about status, use the verified information in those updates. Speak returned answers and delivery problems provided for speech. A single answer can cover several requests.",
].join(" ");
const acknowledgmentPrompt =
  "When the application provides “Handoff accepted.” as the spoken handoff cue, acknowledge receipt in one short, natural phrase, then listen. " +
  "If the caller has already started speaking again, skip the acknowledgment and keep listening.";

const automaticDelegation = {
  type: "client", replyMode: "automatic", answerCasualQuestions: false, acknowledgeHandoffs: false,
} as const;

afterEach(() => { sockets.length = 0; vi.unstubAllGlobals(); });

describe("OpenAI Live server transport", () => {
  it.each([60, 25, null])("exchanges SDP with standby %s, server-only credentials, and confirmed finalization", async standbySeconds => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => providerResponse());
    vi.stubGlobal("fetch", fetch);
    const onEvent = vi.fn(), onDisconnect = vi.fn();
    const start = createOpenAiLiveProvider("server-key").start({
      offerSdp: "offer", delegation: automaticDelegation, standbySeconds,
      signal: new AbortController().signal, onEvent, onDisconnect,
    });
    const client = await waitForSocket();
    expect(fetch.mock.calls[0]![0]).toBe("https://api.openai.com/v1/live/sessions");
    const init = fetch.mock.calls[0]![1]!;
    expect(init.headers).toMatchObject({ Authorization: "Bearer server-key" });
    expect(JSON.parse(String(init.body))).toEqual({
      session: {
        model: "gpt-live-1.1", instructions: expect.stringContaining("Delegate every substantive question"),
        audio: { output: { voice: "marin" } }, wake_policy: { type: "speech" },
        ...(standbySeconds === null ? {} : { idle_timeout_s: standbySeconds }),
        delegation: { type: "client", acknowledgement_delay_ms: 800 },
        client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } }, store: false,
      },
      transport: { type: "webrtc", sdp: "offer" },
    });
    expect(client.url).toBe("wss://api.openai.com/v1/live/sessions/live_fixture/attach");
    expect(client.headers.Authorization).toBe("Bearer server-key");
    client.open();
    const session = await start;
    expect(session.answerSdp).toBe("answer");
    client.receive({ type: "session.input_audio.append", audio: "reflected" });
    client.receive({ type: "session.output_audio.delta", delta: "reflected" });
    const paused = { type: "session.paused" };
    client.receive(paused);
    const reply = { type: "session.commentary.append", event_id: "result", delegation_id: "job", content: "The build passed." };
    session.send(reply);
    const resumed = { type: "session.resumed" };
    client.receive(resumed);
    const text = { type: "session.input_transcript.delta", delta: "Hello" };
    client.receive(text);
    expect(onEvent.mock.calls).toEqual([[paused], [resumed], [text]]);
    expect(onDisconnect).not.toHaveBeenCalled();
    const finishing = session.close();
    expect(client.messages).toEqual([reply, { type: "session.close", event_id: expect.any(String) }]);
    client.receive({ type: "error", error: { client_event_id: reply.event_id } });
    client.receive({ type: "session.closed" });
    await expect(finishing).resolves.toBe(true);
    expect(sockets).toHaveLength(1);
  });

  it.each([
    { replyMode: "automatic", answerCasualQuestions: false, acknowledgeHandoffs: false, expectedPrompt: previousAutomaticPrompt },
    { replyMode: "automatic", answerCasualQuestions: true, acknowledgeHandoffs: false, expectedPrompt: null },
    { replyMode: "agent_tool", answerCasualQuestions: false, acknowledgeHandoffs: false, expectedPrompt: previousAgentToolPrompt },
    { replyMode: "agent_tool", answerCasualQuestions: false, acknowledgeHandoffs: true,
      expectedPrompt: `${previousAgentToolPrompt} ${acknowledgmentPrompt}` },
    { replyMode: "agent_tool", answerCasualQuestions: true, acknowledgeHandoffs: false, expectedPrompt: null },
    { replyMode: "agent_tool", answerCasualQuestions: true, acknowledgeHandoffs: true, expectedPrompt: null },
  ] as const)("sets the $replyMode prompt with casual answers $answerCasualQuestions and acknowledgment $acknowledgeHandoffs", async ({ expectedPrompt, ...options }) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => providerResponse());
    vi.stubGlobal("fetch", fetch);
    const start = createOpenAiLiveProvider("server-key").start({
      delegation: { type: "client", ...options }, offerSdp: "offer", standbySeconds: 60, signal: new AbortController().signal,
      onEvent: vi.fn(), onDisconnect: vi.fn(),
    });
    const client = await waitForSocket();
    const { session: configured } = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
    const instructions: string = configured.instructions;
    if (expectedPrompt !== null) {
      expect(instructions).toBe(expectedPrompt);
    } else {
      expect(instructions).toContain("Handle greetings and requests to repeat unclear speech in the call.");
      expect(instructions).not.toContain("Delegate every substantive question");
      expect(instructions).toContain("Answer casual conversation and simple self-contained questions directly");
      expect(instructions).toContain("explicitly requests a handoff, follows up on or corrects delegated work");
      expect(instructions).toContain("requires thread context, tools, up-to-date information, or actions");
      expect(instructions).toContain("If unsure whether to answer directly, delegate to the default thread.");
      if (options.replyMode === "agent_tool") {
        expect(instructions).toContain("Delegate new requests that meet these criteria even while previous requests are still open.");
        expect(instructions).toContain("Use admission receipts and progress context silently.");
        expect(instructions).toContain("When asked about status, use the verified information in those updates.");
      } else {
        expect(instructions).toContain("Wait for the application update before saying a request was sent.");
      }
      expect(instructions.includes(acknowledgmentPrompt)).toBe(options.acknowledgeHandoffs);
    }
    expect(configured.delegation).toEqual({ type: "client", acknowledgement_delay_ms: 800 });
    client.open();
    const session = await start;
    const finishing = session.close();
    client.receive({ type: "session.closed" });
    await expect(finishing).resolves.toBe(true);
  });

  it.each([
    { model: "gpt-6-luna", reasoningEffort: null },
    { model: "gpt-6-luna", reasoningEffort: "none" },
    { model: "gpt-6-sol", reasoningEffort: "xhigh" },
    { model: "gpt-6.1-terra", reasoningEffort: "none" },
    { model: "gpt-6.2-sol", reasoningEffort: "high" },
  ] as const)("uses $model with hosted web search and $reasoningEffort effort", async ({ model, reasoningEffort }) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => providerResponse());
    vi.stubGlobal("fetch", fetch);
    const onEvent = vi.fn(), onDisconnect = vi.fn();
    const start = createOpenAiLiveProvider("server-key").start({
      offerSdp: "offer", delegation: { type: "responses", model, reasoningEffort }, standbySeconds: 60,
      signal: new AbortController().signal, onEvent, onDisconnect,
    });
    const client = await waitForSocket();
    const payload = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
    expect(payload).toEqual({
      session: {
        model: "gpt-live-1.1",
        instructions: expect.stringContaining("For current information such as weather, news, or schedules, delegate to the backend"),
        audio: { output: { voice: "marin" } }, wake_policy: { type: "speech" }, idle_timeout_s: 60,
        delegation: {
          type: "responses",
          responses: {
            model, tools: [{ type: "web_search" }], tool_choice: "auto",
            ...(reasoningEffort === null ? {} : { reasoning: { effort: reasoningEffort } }),
            instructions: expect.stringContaining("Use web search to verify current information, including current weather"),
          },
        },
        client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } }, store: false,
      },
      transport: { type: "webrtc", sdp: "offer" },
    });
    client.open();
    const session = await start;
    expect(session.answerSdp).toBe("answer");
    const delegation = { type: "session.delegation.created", delegation: { id: "job", target: "responses", response_id: "resp" } };
    client.receive(delegation);
    client.receive({ type: "response.event", delegation_id: "job", event: { type: "response.failed" } });
    const transcript = { type: "session.output_transcript.delta", delta: "I'll need to try again." };
    client.receive(transcript);
    expect(onEvent.mock.calls).toEqual([[delegation], [transcript]]);
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(client.messages).toEqual([]);

    const finishing = session.close();
    client.receive({ type: "session.closed" });
    await expect(finishing).resolves.toBe(true);
  });

  it("uses a late provider identity for cleanup when negotiation was cancelled after POST", async () => {
    let respond!: (value: Response) => void;
    const response = new Promise<Response>(resolve => { respond = resolve; });
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>(() => response));
    const lifecycle = new AbortController();
    const start = createOpenAiLiveProvider("server-key").start({
      offerSdp: "offer", delegation: automaticDelegation, standbySeconds: 60,
      signal: lifecycle.signal, onEvent: vi.fn(), onDisconnect: vi.fn(),
    });
    const cancelled = expect(start).rejects.toThrow();
    lifecycle.abort();
    respond(providerResponse());
    const client = await waitForSocket();
    client.open();
    await vi.waitFor(() => expect(client.messages[0]?.type).toBe("session.close"), { interval: 5 });
    client.receive({ type: "session.closed" });
    await cancelled;
  });

  it.each([
    { delegation: automaticDelegation, error: {}, disconnectReason: undefined },
    { delegation: { type: "responses", model: "gpt-6-luna", reasoningEffort: null },
      error: { code: "responses_validation_failed", message: "Provider-only error details" },
      disconnectReason: "responses_validation_failed" },
  ] as const)("signals loss once on a provider session error in $delegation.type standby", async ({ delegation, error, disconnectReason }) => {
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>(async () => providerResponse()));
    const onEvent = vi.fn(), onDisconnect = vi.fn();
    const start = createOpenAiLiveProvider("server-key").start({
      offerSdp: "offer", delegation, standbySeconds: 60,
      signal: new AbortController().signal, onEvent, onDisconnect,
    });
    const client = await waitForSocket();
    client.open();
    const session = await start;
    client.receive({ type: "session.paused" });
    expect(onDisconnect).not.toHaveBeenCalled();
    client.receive({ type: "error", error });
    client.receive({ type: "error", error });
    expect(onEvent.mock.calls).toEqual([[{ type: "session.paused" }]]);
    expect(onDisconnect.mock.calls).toEqual([[disconnectReason]]);
    const finishing = session.close();
    client.receive({ type: "session.closed" });
    await expect(finishing).resolves.toBe(true);
  });
});
