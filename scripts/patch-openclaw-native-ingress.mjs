import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The pinned runtime runs generic inbound hooks before plugin command dispatch.
// Preserve authenticated native ownership so a channel hook can defer to the
// selected command's own authorization handler without trusting message text.
const target = join(process.argv[2] ?? "/app/dist", "dispatch-from-config-ftNhQzJ9.mjs");
let source = await readFile(target, "utf8");
if (createHash("sha256").update(source).digest("hex") !== "ec1eb44ba4467d448c7240a9570e9c27e28c551613708cdd5f36b2c87930d6d0") {
  throw new Error("OpenClaw dispatch source changed; review the pinned native ingress patch.");
}
const before = "channelId: hookContext.channelId,\n\t\t\t\t\taccountId: hookContext.accountId,";
if (source.split(before).length !== 2) throw new Error("OpenClaw native ingress patch anchor does not match.");
source = source.replace(before, `channelId: hookContext.channelId,
                    nativePluginCommand: (() => {
                      const command = resolveCommandTurnContext(ctx);
                      return command.kind === "native" && command.authorized === true &&
                        params.replyOptions?.[PLUGIN_COMMAND_DISPATCH]?.kind === "plugin"
                        ? command.commandName : undefined;
                    })(),
\t\t\t\t\taccountId: hookContext.accountId,`);
await writeFile(target, source);

// Native Slack slash commands use a private slash:<user> session even when
// invoked in a room. Preserve the authenticated room route in that session key
// so registered handlers can enforce their configured channel boundary.
const slackMonitor = join(process.argv[3] ?? "/opt/agent-crew-slack/node_modules/@openclaw/slack/dist/.setup", "monitor-CV6Z6FKP.mjs");
let monitor = await readFile(slackMonitor, "utf8");
const monitorHash = "5f1e378f5244d9c4fd833713f78157a8ffbbd4454e5e79dcc7e8df00c9840819";
if (createHash("sha256").update(monitor).digest("hex") !== monitorHash) {
  throw new Error("Pinned Slack monitor source changed; review the native slash route patch.");
}
const routeAnchor = "const { sessionKey, commandTargetSessionKey } = resolveNativeCommandSessionTargets({";
if (monitor.split(routeAnchor).length !== 2) throw new Error("Slack native slash route patch anchor does not match.");
monitor = monitor.replace(routeAnchor, `const slashRouteSessionPrefix = isRoomish ? \`slack:slash:\${command.user_id}:channel:\${command.channel_id}\` : slashCommand.sessionPrefix;
\t\t\tconst { sessionKey, commandTargetSessionKey } = resolveNativeCommandSessionTargets({`);
const prefixAnchor = "sessionPrefix: slashCommand.sessionPrefix,";
if (monitor.split(prefixAnchor).length !== 2) throw new Error("Slack native slash session prefix anchor does not match.");
monitor = monitor.replace(prefixAnchor, "sessionPrefix: slashRouteSessionPrefix,");
await writeFile(slackMonitor, monitor);
console.log("Applied pinned OpenClaw authenticated native command ingress patch.");
