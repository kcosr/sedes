import { expect, it } from "vitest";
import type { AntigravityAttachment, AntigravityPort } from "../../src/server/backends/antigravity/port.js";
import { localFixture, newSession } from "./qualification.js";
import { sshFixture } from "./ssh-fixture.js";

async function verifyProfileQuota(port: AntigravityPort, { handleId, generation }: AntigravityAttachment) {
  const handles = [{ handleId, generation }];
  const signal = AbortSignal.timeout(30_000);
  const sample = await port.readAccountUsage({ scope: "attached", handles }, signal);
  expect(sample?.handles).toEqual(handles);
  expect(sample?.usage.windows.map(window => window.scope.kind === "model" && window.scope.key))
    .toEqual(expect.arrayContaining(["antigravity:gemini", "antigravity:third-party"]));
  const cached = await port.readAccountUsage({ scope: "attached", handles, observationId: sample!.observationId }, signal);
  expect(cached?.observationId).toBe(sample!.observationId);
  expect(cached?.usage).toEqual(sample!.usage);
}

const enabled = process.env.SEDES_LIVE_ANTIGRAVITY_PROFILE_QUOTA === "1";

it.runIf(enabled)("reads live personal-profile quota and rechecks attachment membership locally", async () => {
  const f = await localFixture();
  try { await verifyProfileQuota(f.host, f.attachment); }
  finally { await f.close(); }
});

it.runIf(enabled && process.env.SEDES_LIVE_ANTIGRAVITY_SSH === "1")("reads live personal-profile quota over the SSH sidecar", async () => {
  const f = await sshFixture();
  try {
    const port = f.newPort();
    const { attachment } = await newSession(port, f.cwd, f.setIdentity, { TMPDIR: { kind: "literal", value: f.directory } });
    await verifyProfileQuota(port, attachment);
  } finally { await f.close(); }
});
