import type { DesignerSessionBinding } from "./designer-binding.js";
import { parseSlackSessionRoute, slackThreadSessionKey } from "./slack-session.js";

export type GatewayRequest = (method: string, params: unknown, expectFinal?: boolean) => Promise<unknown>;
type DesignerSessionBlockReason = "session_describe_unavailable" | "malformed_session" | "session_key_mismatch" |
  "active_or_unknown_run_state" | "in_flight_run" | "active_run_ids";
export type DesignerSessionState = { status: "absent" } | { status: "idle" } |
  { status: "blocked"; reasons: DesignerSessionBlockReason[] };
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function createDesignerSessions(request: GatewayRequest) {
  return {
    async inspect(binding: DesignerSessionBinding): Promise<DesignerSessionState> {
      const key = slackThreadSessionKey(binding);
      const response = await request("sessions.describe", { key });
      if (!record(response) || !Object.hasOwn(response, "session")) {
        return { status: "blocked", reasons: ["session_describe_unavailable"] };
      }
      const session = response.session;
      if (session === null) return { status: "absent" };
      if (!record(session)) return { status: "blocked", reasons: ["malformed_session"] };
      const route = parseSlackSessionRoute(session.key);
      const reasons: DesignerSessionBlockReason[] = [];
      if (!route || route.agentId !== binding.agentId || route.channelId !== binding.channelId || route.threadTs !== binding.threadTs) {
        reasons.push("session_key_mismatch");
      }
      if (session.hasActiveRun !== false) reasons.push("active_or_unknown_run_state");
      if (Object.hasOwn(session, "inFlightRun") && session.inFlightRun !== null) reasons.push("in_flight_run");
      if (Object.hasOwn(session, "activeRunIds") && (!Array.isArray(session.activeRunIds) || session.activeRunIds.length > 0)) {
        reasons.push("active_run_ids");
      }
      return reasons.length > 0 ? { status: "blocked", reasons } : { status: "idle" };
    },
    async run(binding: DesignerSessionBinding, message: string, operationId: string): Promise<void> {
      const result = await request("agent", {
        idempotencyKey: `designer:${binding.requestId}:${operationId}`,
        agentId: binding.agentId,
        sessionKey: slackThreadSessionKey(binding),
        createSessionIfMissing: true,
        message,
        deliver: true,
        bestEffortDeliver: false,
        channel: "slack",
        accountId: binding.accountId,
        to: `slack:${binding.channelId}`,
        threadId: binding.threadTs,
      }, true);
      if (!record(result) || result.status !== "ok") {
        throw new Error("Designer terminal outcome was unsuccessful or unavailable; operator inspection required.");
      }
    },
  };
}
