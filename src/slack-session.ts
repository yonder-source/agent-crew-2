export type SlackSessionRoute = { agentId: string; channelId: string; threadTs?: string };

export function parseSlackSessionRoute(value: unknown): SlackSessionRoute | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^agent:([a-z][a-z0-9_-]*):slack:channel:([cCgG][A-Za-z0-9]+)(?::thread:(\d{1,20}\.\d{1,9}))?$/.exec(value);
  if (!match?.[1] || !match[2]) return undefined;
  return { agentId: match[1], channelId: match[2].toUpperCase(),
    ...(match[3] === undefined ? {} : { threadTs: match[3] }) };
}

export function slackThreadSessionKey(route: { agentId: string; channelId: string; threadTs: string }): string {
  const key = `agent:${route.agentId}:slack:channel:${route.channelId.toLowerCase()}:thread:${route.threadTs}`;
  const parsed = parseSlackSessionRoute(key);
  if (!parsed || parsed.agentId !== route.agentId || parsed.channelId !== route.channelId || parsed.threadTs !== route.threadTs) {
    throw new Error("Invalid Slack thread route.");
  }
  return key;
}
