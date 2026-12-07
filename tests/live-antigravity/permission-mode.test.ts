import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { command, configureQualifiedModel, localFixture, observer, quiescent, untilNative, waitOutcome } from "./qualification.js";

it("switches one stock Antigravity session from native permissions to skipping and back", async () => {
  const fixture = await localFixture({ allowSkipToolPermissions: true });
  const { host, identity } = fixture;
  try {
    const phases = [
      { name: "BEFORE", skip: false },
      { name: "BYPASS", skip: true },
      { name: "AFTER", skip: false },
    ];
    const completedCommands: string[] = [];
    let attachment = fixture.attachment;
    for (const phase of phases) {
      if (completedCommands.length) {
        const previousGeneration = attachment.generation;
        expect(await host.retireSession(identity)).toBe("retired");
        attachment = await host.attach({ ...identity, skipToolPermissions: phase.skip });
        expect(attachment.generation).not.toBe(previousGeneration);
        await configureQualifiedModel(host, attachment);
      }
      expect(attachment).toMatchObject({ ...identity, skipToolPermissions: phase.skip });
      await command(host, attachment.handleId, { type: "set_mode", origin: "session_configuration", modeId: "default" });

      const marker = `SEDES_PERMISSION_${phase.name}_${randomUUID()}`;
      const commandLine = `printf ${marker}`;
      const observe = observer(host, attachment, new Set(phase.skip ? [] : [commandLine]));
      const operationId = randomUUID();
      await host.request({ handleId: attachment.handleId, operationId, command: { type: "prompt", prompt: [{
        type: "text", text: `Use run_command exactly once to run '${commandLine}' in the current temporary directory with WaitMsBeforeAsync 1000 and IsDaemon false. After the tool returns, reply DONE. Do not use other tools.`,
      }] } });
      const history = await untilNative(host, identity, observe, current => quiescent(current) && current.native.steps.some(
        step => step.command?.command === commandLine && step.command.cwd === fixture.cwd && step.command.output.includes(marker),
      ));
      expect(await waitOutcome(host, attachment.handleId, operationId)).toMatchObject({ status: "completed", result: { stopReason: "end_turn" } });
      await host.acknowledgeOperation({ handleId: attachment.handleId, operationId });
      await observe.poll();
      const permissionCount = observe.events.filter(event => event.kind === "permission").length;
      if (phase.skip) expect(permissionCount, `${phase.name} permission requests`).toBe(0);
      else expect(permissionCount, `${phase.name} permission requests`).toBeGreaterThan(0);

      completedCommands.push(commandLine);
      const commandHistory = history.native.steps.flatMap(step => step.command ? [step.command.command] : []);
      expect(commandHistory).toEqual(completedCommands);
    }
  } finally {
    await fixture.close();
  }
});
