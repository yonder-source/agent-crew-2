import { createDesignerSessions, type GatewayRequest } from "./designer-session.js";

const GATEWAY_METHODS = ["config.get", "config.set", "channels.status", "agents.list",
  "sessions.describe", "sessions.create", "sessions.pluginPatch",
  "tools.invoke", "agent-crew.designer.retry-start"] as const;
type GatewayMethod = typeof GATEWAY_METHODS[number];

type CodingSessionSummary = { sessionKey: string; runState: "idle" | "active" | "unknown" };
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const codingSessionKey = (value: unknown): value is string => typeof value === "string" && /^agent:[a-z][a-z0-9_-]*:agent-crew-[a-f0-9]{32}$/.test(value);

export function createGatewayClient(request: GatewayRequest) {
  const invoke: GatewayRequest = async (method, params, expectFinal) => {
    try {
      return await request(method, params, expectFinal);
    } catch {
      throw new Error("Gateway request failed; operator inspection required");
    }
  };
  return {
    designerSessions: createDesignerSessions(invoke),
    async listCodingSessions(this: void): Promise<CodingSessionSummary[]> {
      const response = await invoke("sessions.list", { archived: "all", limit: 5000 });
      if (!record(response) || !Array.isArray(response.sessions) || response.sessions.length >= 5000) {
        throw new Error("Coding task inventory is incomplete; operator inspection required.");
      }
      if (response.hasMore === true || (typeof response.nextOffset === "number" && response.nextOffset > 0) ||
          (typeof response.totalCount === "number" && response.totalCount > response.sessions.length) ||
          (typeof response.nextCursor === "string" && response.nextCursor !== "")) {
        throw new Error("Coding task inventory is paginated; operator inspection required.");
      }
      const rows: CodingSessionSummary[] = [];
      for (const row of response.sessions) {
        if (!record(row) || !codingSessionKey(row.key)) continue;
        const activeKnown = typeof row.hasActiveRun === "boolean" || Object.hasOwn(row, "activeRunId");
        const activeRunIdValid = !Object.hasOwn(row, "activeRunId") || row.activeRunId === null || typeof row.activeRunId === "string";
        const active = row.hasActiveRun === true || (typeof row.activeRunId === "string" && row.activeRunId !== "");
        rows.push({ sessionKey: row.key, runState: !activeKnown || !activeRunIdValid ? "unknown" : active ? "active" : "idle" });
      }
      return rows;
    },
    async call(this: void, method: GatewayMethod, params: unknown): Promise<unknown> {
      if (!GATEWAY_METHODS.some((allowed) => allowed === method)) {
        throw new Error("Use a supported Gateway operation; Designer turns belong to designerSessions.");
      }
      if (method.startsWith("sessions.")) {
        const key = typeof params === "object" && params !== null && "key" in params ? params.key : undefined;
        if (!codingSessionKey(key)) {
          throw new Error("Use designerSessions for Slack sessions; generic session operations require a coding issue key.");
        }
      }
      return invoke(method, params);
    },
  };
}
