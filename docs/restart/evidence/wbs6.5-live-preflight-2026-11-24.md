# WBS6.5 live qualification preflight — 2026-11-24

This is a read-only readiness snapshot. It is not fixture coverage or live
Slack/GitHub acceptance.

## Gateway configuration validation

Ran `openclaw config validate --json` inside `agent-crew-2-gateway-1`.

```json
{"valid":true,"path":"/etc/agent-crew/openclaw.json","warnings":[]}
```

## Designer intake gates

Read only the relevant fields from `/etc/agent-crew/openclaw.json` inside the
same container. No credentials or secret values were printed.

| Check | Observed |
| --- | --- |
| Slack enabled, Socket Mode | Yes |
| Slack native commands enabled | No |
| Slack group policy | `allowlist` |
| Allowed Slack channel IDs | `C0CCV2H31TN` |
| Agent Crew Designer role configured | Yes |
| Designer channel in Slack allowlist | No |
| Designer agent denies all tools | No |

The running Gateway is not ready for WBS6.5: the Designer channel, native
command registration and tool restriction are absent from its active config.
The implementation commit `020b23b` is on the local feature branch and has not
been deployed to this Gateway. No `/grill` request, button interaction or
GitHub issue write was attempted.

## Remaining qualification work

1. Deploy the feature branch to the Gateway and restart it.
2. Apply the configured Designer channel so Apply adds it and its authorized
   users to the Slack allowlist and enables native commands.
3. Configure the Designer agent with `tools.deny: ["*"]`, then verify the
   active config and native command registration.
4. Register `/grill` in the Slack App and verify Socket Mode delivery and button
   acknowledgement/routing against the pinned plugin.
5. Exercise one disposable issue through grilling, explicit confirmation,
   body-only write and GitHub read-back; record the resulting Slack/GitHub
   evidence separately.
