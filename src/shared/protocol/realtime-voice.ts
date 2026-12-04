import { z } from "zod";

export const realtimeVoiceCallPhaseSchema = z.enum(["connecting", "active", "ending"]);
export const realtimeVoiceCallOwnerSchema = z.strictObject({
  phase: realtimeVoiceCallPhaseSchema,
  standby: z.boolean(),
  deviceName: z.string().min(1).max(256),
});
export const realtimeVoiceStatusSchema = z.strictObject({
  available: z.boolean(),
  call: realtimeVoiceCallOwnerSchema.extend({ ownedByClient: z.boolean() }).nullable(),
});
export type RealtimeVoiceStatus = z.infer<typeof realtimeVoiceStatusSchema>;

const sdpSchema = z.string().min(1).max(96 * 1024);
export const realtimeVoiceStartRequestSchema = z.strictObject({
  callId: z.uuid(),
  threadId: z.uuid(),
  offerSdp: sdpSchema,
});
export const realtimeVoiceCallParametersSchema = realtimeVoiceStartRequestSchema.pick({ callId: true });
const realtimeVoiceLeaseSchema = z.strictObject({
  leaseMilliseconds: z.number().int().positive().max(60_000),
});
export const realtimeVoiceStartResponseSchema = realtimeVoiceLeaseSchema.extend({ answerSdp: sdpSchema });
export const realtimeVoiceHeartbeatSchema = z.strictObject({ mediaConnected: z.boolean() });
export const realtimeVoiceHeartbeatResponseSchema = realtimeVoiceLeaseSchema.extend({ standby: z.boolean() });
export type RealtimeVoiceHeartbeatResponse = z.infer<typeof realtimeVoiceHeartbeatResponseSchema>;
export const realtimeVoiceEndResponseSchema = z.strictObject({ endedForInactivity: z.boolean() });
export type RealtimeVoiceEndResponse = z.infer<typeof realtimeVoiceEndResponseSchema>;
