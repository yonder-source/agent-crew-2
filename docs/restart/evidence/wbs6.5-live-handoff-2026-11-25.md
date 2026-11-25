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

The fallback alone does not identify the ingress type. Subsequent read-only
inspection found four failed native command exchanges, including 02:56:01 UTC
(10:56 Asia/Taipei): assistant transcript messages use `model: "command"` and
command-reply keys containing `slash:<user>` and ending in `:before-dispatch`.
The earlier conclusion that registration was missing was incorrect.

The pinned runtime invokes `before_dispatch` before plugin command execution.
Agent Crew's generic Designer-channel guard therefore intercepted the native
command before its handler could search. The runtime hook did not expose trusted
command ownership, so a text-prefix bypass would also allow ordinary messages.

The external App manifest is now represented by
[`slack-app-manifest.example.json`](../../../infra/local-dev/openclaw/slack-app-manifest.example.json).
It records the required Slack settings; missing registration was not the cause
of these failed exchanges.

### Native ingress correction

`patch-openclaw-native-ingress.mjs` checks the pinned dispatcher hash and a
unique anchor before adding `nativePluginCommand` to the host hook context.
The value is present only for an authorized native turn with a prepared plugin
dispatch. Agent Crew defers `/grill` to its registered handler using that field;
the handler retains its channel/user authorization and readiness checks.

The Designer fixture now replays the actual runtime hook projection before
command dispatch. Against the original dispatcher it fails with the reported
fallback; against the patched copy it reaches search once without starting a
Designer turn. Ordinary message/text commands, unauthorized native turns,
non-plugin dispatch and other command names remain intercepted. The Docker
checks target requires this runtime-source fixture, and image builds apply the
hash-checked patch. These are local regression results; the running Gateway has
not been rebuilt for this correction and live Slack acceptance remains pending.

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

## Live authorization correction — 2026-11-25 11:42 Asia/Taipei

The diagnostic command handler received `channel: slack`, `channelId: slack`,
`from: slack:channel:C0CCRN11318`, canonical channel session key,
`senderId: u0au1qth04t`, and `isAuthorizedSender: true`. The derived channel
matched configuration, while the uppercase configured user did not match the
lowercase sender. This explains the configured-user/channel refusal.

Authenticated user IDs are now validated and canonicalized to uppercase at
command, interactive and task-thread ingress. Both Designer and coding thread
replies share this normalization. Identity still comes from host context; event
and context identities must match after normalization. Temporary diagnostic
logging was removed. The registered handler replays the actual lowercase
command context; button and thread fixtures cover the same variation. The
button regression failed before the correction; focused Designer and task-reply
fixtures, build and lint pass afterward. Live Slack acceptance remains pending.

The corrected image was deployed with base, setup and Slack Compose overlays.
Gateway health is healthy and Slack Socket Mode reconnected at
2026-11-25 11:45:44 Asia/Taipei. Real `/grill search intake` acceptance remains
pending a new user command after this reconnection.

## Retained Designer state TTL correction — 2026-11-25

The first live search succeeded, but selecting a result failed while creating
the Designer thread binding. `designer-intake` is opened with
`retention: "retained"`; OpenClaw rejects per-write `ttlMs` for retained
namespaces. Removed TTL options from initial binding writes and conditional
updates. The WBS6.5 contract now describes the state as retained and explicitly
prohibits TTL options. Focused fixtures check initial issue selection and search
result selection write retained state without TTL options. Live button acceptance
remains pending deployment and retest.

The no-TTL correction was deployed with the base, setup and Slack overlays.
Gateway became healthy and Slack Socket Mode reconnected at 2026-11-25
11:54:19 Asia/Taipei. The prior failed button action may have posted an
unbound channel thread root before the binding write failed; start a fresh
thread from the search result after this deployment.

## Designer Agent API idempotency correction — 2026-11-25

The latest Gateway log showed the Designer `agent` request rejected during
parameter validation: `idempotencyKey` is required. The startup handler then
marked the binding `needs-inspection`; the model turn was not dispatched.
`runDesignerTurn` now sends a distinct key scoped to the retained request and
operation: initial start, proposal continuation, issue-change review, or Slack
message timestamp. The focused Designer fixture rejects calls without a
correctly scoped key. Build, fixture and lint pass. Deployment/live acceptance
was pending when this note was written.

The idempotency-key correction was deployed with all local Compose overlays.
Gateway health is healthy and Slack Socket Mode reconnected at 2026-11-25
12:09:39 Asia/Taipei. The retained binding for
`C0CCRN11318:1795579465.248659` is still `needs-inspection`; its Gateway
request failed schema validation before dispatch because the key was absent.
Start a fresh thread from the search result after this deployment.

The original #10 thread was recovered through the operator-admin retry method
after the Gateway log confirmed pre-dispatch schema rejection and the issue body
was re-read unchanged. Retained state recorded the inspection note and returned
to `active`; the original Designer session then completed successfully in that
same thread. Its first question asks which end-to-end intake behaviors and pass
criteria the issue should require. No replacement Slack thread was created.
