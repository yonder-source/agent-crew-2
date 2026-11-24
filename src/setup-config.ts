import type { SlackSettings } from "./slack-settings.js";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function connectionConfig(snapshot: unknown, connection: {
  repository: string; appId: string; installationId: number;
  agentId: string; repositoryPath: string; pollIntervalMs: number;
  tokenBudget?: number | undefined; slack?: SlackSettings;
}): { baseHash: string; raw: string } {
  if (!record(snapshot) || typeof snapshot.hash !== "string" || !record(snapshot.config) ||
      !record(snapshot.config.plugins) || !record(snapshot.config.plugins.entries)) {
    throw new Error("Current configuration snapshot is incomplete.");
  }
  const plugins = snapshot.config.plugins;
  const entries = snapshot.config.plugins.entries;
  const entry = entries["agent-crew"];
  if (!record(entry) || !record(entry.config)) throw new Error("Agent Crew configuration is unavailable.");
  const current = entry.config;
  const channelIds = [...new Set([connection.slack?.coding?.channelId, connection.slack?.designer?.channelId]
    .filter((channelId): channelId is string => typeof channelId === "string"))];
  const usersByChannel = Object.fromEntries(channelIds.map((channelId) => [channelId, [...new Set([
    ...(connection.slack?.coding?.channelId === channelId ? connection.slack.coding.userIds : []),
    ...(connection.slack?.designer?.channelId === channelId ? connection.slack.designer.userIds : []),
  ])]]));
  const channels = record(snapshot.config.channels) ? snapshot.config.channels : {};
  const slack = record(channels.slack) ? channels.slack : {};
  const slackChannels = record(slack.channels) ? slack.channels : {};
  const existingSlackChannelConfig = Object.fromEntries(channelIds.map((channelId) => {
    const previous = slackChannels[channelId];
    const existing = record(previous) ? previous : {};
    return [channelId, { ...existing, users: usersByChannel[channelId], requireMention: false }];
  }));
  return {
    baseHash: snapshot.hash,
    raw: JSON.stringify({ ...snapshot.config,
      ...(channelIds.length > 0 ? { channels: { ...channels, slack: { ...slack, enabled: true, mode: "socket", groupPolicy: "allowlist",
        commands: { ...(record(slack.commands) ? slack.commands : {}), ...(connection.slack?.designer ? { native: true } : {}) },
        channels: { ...slackChannels, ...existingSlackChannelConfig } } } } : {}),
      plugins: { ...plugins, entries: { ...entries,
      "agent-crew": { ...entry, config: { ...current,
        ...(connection.slack === undefined ? {} : { slack: connection.slack }),
        github: { ...(record(current.github) ? current.github : {}), repository: connection.repository,
          appId: connection.appId, installationId: connection.installationId,
          pollIntervalMs: connection.pollIntervalMs },
        coding: { ...(record(current.coding) ? current.coding : {}), agentId: connection.agentId,
          repositoryPath: connection.repositoryPath, tokenBudget: connection.tokenBudget },
      } },
    } } }),
  };
}
