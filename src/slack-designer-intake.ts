import { SLACK_SECRET_PATHS } from "./slack-credentials.js";

export type DesignerSlackBlock = Record<string, unknown>;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,20}\.\d{1,9}$/.test(value);

async function slackWrite(method: "chat.postMessage" | "chat.postEphemeral", payload: Record<string, unknown>,
  readSecret: (path: string) => Promise<string>, request: typeof fetch): Promise<unknown> {
  const token = (await readSecret(SLACK_SECRET_PATHS.botToken)).trim();
  if (!token.startsWith("xoxb-")) throw new Error("Slack bot credential is unavailable.");
  const response = await request(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error("Slack message delivery failed; inspect the channel before retrying.");
  const result: unknown = await response.json();
  if (!record(result) || result.ok !== true) {
    throw new Error("Slack message delivery was not acknowledged; inspect the channel before retrying.");
  }
  return result;
}

export async function getDesignerThreadPermalink(channelId: string, threadTs: string,
  readSecret: (path: string) => Promise<string>, request: typeof fetch = fetch): Promise<string> {
  if (!/^[CG][A-Z0-9]+$/.test(channelId) || !timestamp(threadTs)) {
    throw new Error("Invalid Designer thread link target.");
  }
  const token = (await readSecret(SLACK_SECRET_PATHS.botToken)).trim();
  if (!token.startsWith("xoxb-")) throw new Error("Slack bot credential is unavailable.");
  const query = new URLSearchParams({ channel: channelId, message_ts: threadTs });
  const response = await request(`https://slack.com/api/chat.getPermalink?${query.toString()}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Slack thread link lookup failed.");
  const result: unknown = await response.json();
  if (!record(result) || result.ok !== true || typeof result.permalink !== "string" ||
      !result.permalink.startsWith("https://")) throw new Error("Slack thread link was not acknowledged.");
  return result.permalink;
}

export async function postDesignerThreadRoot(channelId: string, text: string,
  readSecret: (path: string) => Promise<string>, request: typeof fetch = fetch): Promise<string> {
  if (!/^[CG][A-Z0-9]+$/.test(channelId) || !text.trim() || text.length > 8_000) {
    throw new Error("Invalid Designer thread message.");
  }
  const result = await slackWrite("chat.postMessage", {
    channel: channelId, text, unfurl_links: false, unfurl_media: false,
  }, readSecret, request);
  if (!record(result) || result.channel !== channelId || !timestamp(result.ts)) {
    throw new Error("Slack thread start was not acknowledged; inspect the channel before retrying.");
  }
  return result.ts;
}

export async function postDesignerThreadReply(channelId: string, threadTs: string, text: string,
  readSecret: (path: string) => Promise<string>, request: typeof fetch = fetch): Promise<void> {
  if (!/^[CG][A-Z0-9]+$/.test(channelId) || !timestamp(threadTs) || !text.trim() || text.length > 8_000) {
    throw new Error("Invalid Designer thread reply.");
  }
  await slackWrite("chat.postMessage", {
    channel: channelId, thread_ts: threadTs, text, unfurl_links: false, unfurl_media: false,
  }, readSecret, request);
}

export async function postDesignerProposal(channelId: string, threadTs: string, proposalId: string,
  body: string, readSecret: (path: string) => Promise<string>, request: typeof fetch = fetch): Promise<void> {
  if (!/^[CG][A-Z0-9]+$/.test(channelId) || !timestamp(threadTs) || !/^[0-9a-f-]{36}$/.test(proposalId) ||
      !body.trim() || body.length > 64_000) {
    throw new Error("Invalid Designer proposal.");
  }
  const characters = Array.from(body);
  const sections = [];
  for (let offset = 0; offset < characters.length; offset += 2_800) {
    sections.push({ type: "section", text: { type: "plain_text", text: characters.slice(offset, offset + 2_800).join(""), emoji: false } });
  }
  await slackWrite("chat.postMessage", {
    channel: channelId, thread_ts: threadTs, text: "Designer proposed a complete issue body. Review it before writing.",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "*Proposed complete issue body*" } },
      ...sections,
      { type: "actions", elements: [
        { type: "button", action_id: "agent-crew-confirm", value: `confirm:${proposalId}`, text: { type: "plain_text", text: "Confirm and write back", emoji: true }, style: "primary", confirm: { title: { type: "plain_text", text: "Write issue body?" }, text: { type: "mrkdwn", text: "This replaces the issue body after checking for changes since grilling started." }, confirm: { type: "plain_text", text: "Write back" }, deny: { type: "plain_text", text: "Cancel" } } },
        { type: "button", action_id: "agent-crew-continue", value: `continue:${proposalId}`, text: { type: "plain_text", text: "Continue discussion", emoji: true } },
      ] },
    ],
    unfurl_links: false, unfurl_media: false,
  }, readSecret, request);
}

export async function postDesignerSearchResults(channelId: string, userId: string, text: string,
  blocks: DesignerSlackBlock[], readSecret: (path: string) => Promise<string>, request: typeof fetch = fetch): Promise<void> {
  if (!/^[CG][A-Z0-9]+$/.test(channelId) || !/^[UW][A-Z0-9]+$/.test(userId) ||
      !text.trim() || text.length > 8_000 || blocks.length === 0 || blocks.length > 50) {
    throw new Error("Invalid Designer search result message.");
  }
  await slackWrite("chat.postEphemeral", {
    channel: channelId, user: userId, text, blocks, unfurl_links: false, unfurl_media: false,
  }, readSecret, request);
}
