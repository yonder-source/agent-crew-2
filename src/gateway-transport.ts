import { callGatewayFromCli } from "openclaw/plugin-sdk/gateway-runtime";
import { createGatewayClient } from "./gateway-client.js";

async function gatewayRequest(method: string, params: unknown, expectFinal = false): Promise<unknown> {
  const token = process.env.AGENT_CREW_GATEWAY_TOKEN;
  if (!token) throw new Error("AGENT_CREW_GATEWAY_TOKEN is required for dispatch");
  return await callGatewayFromCli(method, {
    url: "ws://127.0.0.1:18789", token, timeout: "1210000", json: true, expectFinal,
  }, params);
}

export function createRuntimeGatewayClient() {
  return createGatewayClient(gatewayRequest);
}
