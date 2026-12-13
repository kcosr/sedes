import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { AntigravityAcpConnection } from "../../src/server/backends/antigravity/acp-connection.js";
import { AntigravityHost } from "../../src/server/backends/antigravity/host/native-host.js";
import { AntigravityError, type AntigravitySetup } from "../../src/server/backends/antigravity/port.js";
import { AntigravityThreadPersistence } from "../../src/server/backends/antigravity/thread-persistence.js";
import { startProductionApplication } from "../../src/server/production-application.js";
import { configurationSnapshotSchema } from "../../src/shared/protocol/configuration-admin.js";
import { AntigravityProductionFixture } from "../support/antigravity-production-fixture.js";

const options = {
  startApplication: startProductionApplication,
  defaults: { modelId: "fixture-model", thinkingLevel: "xhigh", modeId: "auto" },
};

afterEach(() => { vi.restoreAllMocks(); });

it("snapshots the connection's permission choice when each draft is created and launches with that choice", async () => {
  const fixture = await AntigravityProductionFixture.create({ startApplication: startProductionApplication });
  try {
    const setDefault = async (skipToolPermissions: boolean) => {
      const { configuration, revision } = configurationSnapshotSchema.parse(await fixture.json("/api/configuration"));
      const target = configuration.targets.find(item => item.id === fixture.targetTemplateId);
      if (target?.kind !== "antigravity_acp") throw new Error("Missing Antigravity fixture target");
      target.moduleConfiguration.defaults.skipToolPermissions = skipToolPermissions;
      await fixture.json("/api/configuration", "PUT", { mutationId: randomUUID(), expectedRevision: revision, configuration });
    };
    const permission = async (id: string) => (await fixture.thread(id)).providerFeatures
      .find(({ ref }) => ref.featureId === "antigravity.permissions")?.state;

    const native = await fixture.createThread();
    await setDefault(true);
    const skipped = await fixture.createThread();
    expect(await permission(native)).toMatchObject({ entries: [{ key: { text: "skipToolPermissions" }, value: false }] });
    await setDefault(false);
    const another = await fixture.createThread();
    expect(await permission(another)).toMatchObject({ entries: [{ key: { text: "skipToolPermissions" }, value: false }] });
    expect(await permission(skipped)).toMatchObject({ entries: [{ key: { text: "skipToolPermissions" }, value: true }] });
    await fixture.send(skipped, "permission");
    await vi.waitFor(async () => {
      const snapshot = await fixture.thread(skipped);
      expect(snapshot.queue).toEqual([]);
      expect(snapshot.runState).toBe("idle");
      expect(Object.values(snapshot.itemsById)).toContainEqual(expect.objectContaining({
        kind: "assistant_message", markdown: expect.objectContaining({ text: "Permission skipped." }),
      }));
    }, { timeout: 5000 });
  } finally { await fixture.close(); }
}, 30_000);

// The offline ACP peer offers Default and Plan. Let its probe advertise
// Auto until fresher evidence arrives from an actual session.
function advertiseAutoInProbe() {
  let actual!: AntigravitySetup;
  const catalog = AntigravityHost.prototype.catalog;
  vi.spyOn(AntigravityHost.prototype, "catalog").mockImplementation(async function(this: AntigravityHost, ...args) {
    actual = await catalog.call(this, ...args);
    const setup = structuredClone(actual);
    const selector = setup.session.configOptions?.find(option => option.category === "mode");
    if (selector?.type !== "select") throw new Error("Fixture mode selector missing");
    selector.options = [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }, { value: "plan", name: "Plan" }];
    return setup;
  });
  return () => actual;
}

it.each(["before validation", "after validation"])("keeps the draft when Antigravity removes Auto %s", async timing => {
  if (timing === "after validation") {
    const currentSetup = advertiseAutoInProbe();
    const validate = AntigravityThreadPersistence.prototype.validateInitialization;
    vi.spyOn(AntigravityThreadPersistence.prototype, "validateInitialization").mockImplementation(function(this: AntigravityThreadPersistence, ...args) {
      validate.call(this, ...args);
      this.input.modeCatalog.observe(currentSetup());
    });
  }
  const create = vi.spyOn(AntigravityHost.prototype, "create");
  const fixture = await AntigravityProductionFixture.create(options);
  try {
    const id = await fixture.createThread();
    await expect(fixture.send(id, "Review the changes")).rejects.toThrow(/mode.*auto.*unavailable/i);
    expect(await fixture.thread(id)).toMatchObject({
      thread: { backingState: "unbound" }, draft: { text: "Review the changes" }, queue: [],
    });
    expect(create).not.toHaveBeenCalled();
  } finally { await fixture.close(); }
}, 30_000);

it.each(["rejected", "sent_outcome_unknown"] as const)("distinguishes a %s mode setter from an unsent first prompt", async delivery => {
  const prompt = vi.spyOn(AntigravityAcpConnection.prototype, "prompt");
  const setter = AntigravityAcpConnection.prototype.setConfig;
  const setConfig = vi.spyOn(AntigravityAcpConnection.prototype, "setConfig").mockImplementation(
    async function(this: AntigravityAcpConnection, ...args) {
      if (args[1] === "mode") throw new AntigravityError("antigravity_request_unavailable", delivery);
      return setter.call(this, ...args);
    });
  const fixture = await AntigravityProductionFixture.create({ ...options, defaults: { ...options.defaults, modeId: "plan" } });
  try {
    const id = await fixture.createThread();
    const result = await fixture.send(id, "Keep this prompt");
    expect(setConfig).toHaveBeenCalledWith(expect.any(String), "mode", "plan");
    expect(prompt).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "delivery_queued" });
    expect(await fixture.thread(id)).toMatchObject({
      thread: { backingState: "bound" },
      queue: [{ state: "failed", failureReason: "not_sent", preview: { text: "Keep this prompt" },
        diagnostic: { text: expect.stringMatching(/mode.*plan/i) } }],
    });
  } finally { await fixture.close(); }
}, 30_000);

it("reuses the created session when Auto disappears between the catalog probe and first prompt", async () => {
  advertiseAutoInProbe();
  const create = vi.spyOn(AntigravityHost.prototype, "create");
  const prompt = vi.spyOn(AntigravityAcpConnection.prototype, "prompt");
  const setConfig = vi.spyOn(AntigravityAcpConnection.prototype, "setConfig");
  const fixture = await AntigravityProductionFixture.create(options);
  try {
    const id = await fixture.createThread();
    const operate = (body: unknown) => fixture.json(`/api/threads/${id}/operations`, "POST", body);
    const text = "Review the changes";
    await fixture.json(`/api/threads/${id}/draft`, "PUT", {
      text, contextExcerpts: [], attachmentIds: [], taskReferenceIds: [], expectedRevision: (await fixture.thread(id)).draft.revision,
    });
    const draft = await fixture.thread(id);
    const send = { kind: "deliver", mode: "submit", mutationId: randomUUID(),
      expectedThreadRevision: draft.thread.threadRevision, expectedDraftRevision: draft.draft.revision };
    const receipt = await operate(send);
    expect(create).toHaveBeenCalledOnce();
    expect(prompt).not.toHaveBeenCalled();
    const failed = await fixture.thread(id);
    expect(failed.thread.backingState).toBe("bound");
    expect(failed.recovery).toBeUndefined();
    expect(failed.queue).toMatchObject([{
      deliveryOperationId: send.mutationId, state: "failed", failureReason: "not_sent",
      preview: { text }, diagnostic: { text: expect.stringMatching(/mode.*auto.*unavailable/i) },
    }]);
    const queuedInputId = failed.queue[0]!.id;
    const admitted = { status: "delivery_queued", queuedInputId };
    expect(receipt).toMatchObject(admitted);
    await expect(operate(send)).resolves.toMatchObject(admitted);
    const mode = failed.capabilities.providerFeatures.find(({ ref }) => ref.featureId === "antigravity.mode")!;
    expect(mode.operations.map(action => action.actionId)).toEqual(["keep_native_mode", "set_mode_default", "set_mode_plan"]);
    await expect(operate({
      kind: "perform", mutationId: randomUUID(), expectedThreadRevision: failed.thread.threadRevision,
      operation: { action: "perform_provider_feature", feature: mode.ref, actionId: "set_mode_plan",
        arguments: null, expectedMutationRevision: mode.mutationRevision },
    })).resolves.toMatchObject({ status: "accepted" });

    const corrected = await fixture.thread(id);
    expect(corrected.queue).toEqual(failed.queue);
    await expect(operate({
      kind: "restore_queued_input", queuedInputId, mutationId: randomUUID(),
      expectedThreadRevision: corrected.thread.threadRevision, expectedDraftRevision: corrected.draft.revision,
    })).resolves.toMatchObject({ status: "queue_restored", draft: { text }, queue: [] });
    expect(prompt).not.toHaveBeenCalled();
    const restored = await fixture.thread(id);
    const retryId = randomUUID();
    await operate({ kind: "deliver", mode: "submit", mutationId: retryId,
      expectedThreadRevision: restored.thread.threadRevision, expectedDraftRevision: restored.draft.revision });
    await vi.waitFor(async () => {
      const result = await fixture.thread(id);
      expect(result.queue).toEqual([]);
      expect(result.orderedTurnIds).toHaveLength(1);
      expect(Object.values(result.itemsById)).toContainEqual(expect.objectContaining({ kind: "user_message", deliveryOperationId: retryId }));
    }, { timeout: 5000 });
    expect(create).toHaveBeenCalledOnce();
    const { sessionId } = await create.mock.results[0]!.value;
    expect(setConfig).toHaveBeenCalledWith(sessionId, "thought_level", "xhigh");
    expect(setConfig).toHaveBeenCalledWith(sessionId, "mode", "plan");
    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0]![0]).toBe(sessionId);
  } finally { await fixture.close(); }
}, 30_000);
