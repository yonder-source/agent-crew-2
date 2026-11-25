# WBS6.5 live handoff — 2026-11-25

This records live Gateway readiness and the operational handoff point. It does
not claim end-to-end Slack/GitHub acceptance.

## Deployed runtime

The running Gateway was rebuilt from the `feat/wbs6.5-designer-intake` branch and
recreated with its original persistent config, state, repository and secret
mounts. A backup of the prior active config and image identity was retained
under the ignored local deployment backup directory.

After restart:

- `openclaw gateway health` returned `OK`;
- `openclaw config validate --json` returned `valid: true`;
- Slack remained connected through Socket Mode with no status issue;
- `commands.list` reported the native plugin command `grill`, with text alias
  `/grill` and argument support.

## Applied Designer readiness

Live setup validation passed GitHub repository access, issues/contents/pull
request permissions, checkout, coding and Designer agent existence, both Slack
channels, both Slack user lists, mounted Slack credentials and Socket Mode
transport. A revision-checked configuration write then:

- preserved the Slack account's existing settings;
- added the configured Designer channel and authorized user to the Slack
  allowlist;
- set Slack `commands.native` to `true` while retaining the legacy single
  slash-command setting as disabled;
- set the Designer agent's tool policy to `deny: ["*"]`.

The Gateway was restarted and each of those values was read back from the active
configuration.

## Disposable issue handoff

Created `yonder-source/disposable-test-repo#10`:

- open;
- title: `WBS6.5 live Slack intake qualification 2026-11-25`;
- no labels;
- original underspecified body retained.

The Gateway's mounted Slack bot credential posted a notification to the
authorized Designer channel. Slack returned an acknowledged
`chat.postMessage` result with message timestamp `1795537937.878909`. The
notification instructs the authorized user to invoke the native `/grill 10`
slash command; it is deliberately an ordinary message and is not an intake
fallback.

## Not yet qualified

The authorized Slack user was unavailable during this run, so no native
`/grill 10` slash command, Slack button click or GitHub issue-body write was
attempted. The Slack App manifest's `/grill` registration and real pinned-plugin
button acknowledgement/thread routing therefore remain live acceptance work.

The next human action is:

1. Run `/grill 10` in the configured Designer channel.
2. Grill until the body is settled.
3. Press `Confirm and write back`.
4. Verify issue #10 and its Slack thread, including no
   `ready for agent` label, coding job or publication.

Until then, WBS6.5 live acceptance remains open.

## 2026-11-25 slash-command ingress diagnosis

The live native command list reported `/grill` as registered by the pinned
plugin, and the Designer channel config and tool policy were present. However,
Slack returned the ordinary-message fallback:

`Start issue clarification with /grill <issue-number> or /grill search <query>.`

This means `/grill search intake` entered the Gateway as ordinary Slack message
content instead of a native slash-command payload. The pinned runtime and
plugin list are not sufficient evidence that the external Slack App has a
`/grill` Slash Command configured.

The external App manifest is now represented by
[`slack-app-manifest.example.json`](../../../infra/local-dev/openclaw/slack-app-manifest.example.json).
An authorized Slack App administrator must register `/grill` for the Yonder
Source workspace, with Socket Mode enabled and Interactivity enabled. Confirm
that the manifest targets the existing app/bot and retains the current bot
OAuth scopes and app-level token.

## Setup Apply recovery

The first live Setup Apply attempt was blocked by retained issue
`yonder-source/disposable-test-repo#8` publication state. The retained PR
operation was `retry-approved`, while the Controller conservatively blocked
connection/polling Apply until the uncertain operation was reconciled.

Live GitHub lookup verified open draft PR #9:

- base: `main`;
- head: `openclaw/agent-crew-issue-8`;
- head SHA:
  `329407920426f96fce18f7d924c48ce53c1c9d4f`;
- state: open and draft;
- title and base/head matched the retained operation.

The existing retained session was backed up before recovery. Its PR operation
was reconciled to `confirmed` with the verified PR identity; no issue body,
coding job, branch or PR was recreated or rewritten. The issue #8 session
reported no active run.

After recovery:

- setup polling resumed with `running: true`;
- live setup validation passed;
- Setup Apply returned `Connection is already active; scheduling checks
  passed`;
- activation remained false because the active configuration was unchanged.
