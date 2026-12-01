# WBS6.5 — Slack issue grilling with Designer

## Goal

Let an authorized person explicitly name an issue in Slack, discuss and refine
that issue with the configured Designer agent, and publish the agreed task
definition back to that issue. This is a user-started intake conversation, not
issue discovery or coding-task dispatch.

The [root SPEC](../../SPEC.md) remains the requirements source. This package
does not change the existing coding lifecycle or automatically admit an issue
for coding.

## Entry conditions

- WBS4.5 supplies the configured repository, Designer agent, Slack channel,
  authorized user list and GitHub App credential delivery.
- WBS6 has established Slack operation and reporting behavior used by the
  configured Gateway.
- The configured GitHub App has issue read/write access for the selected
  repository. Actual write results must be qualified separately from granted
  permissions.

## 6.5.1 Start grilling for an issue

**Work:** Register `/grill` as a Slack native slash command and accept the
`/grill <issue-number>` and `/grill search <query>` forms. Configure the Slack
App to deliver slash command events to the Gateway through its supported Socket
Mode integration. The Gateway's pinned Slack plugin must also be qualified for
receiving and acknowledging button interaction events; do not treat Slack
platform support alone as plugin qualification.

When a Designer channel is applied, preserve the Slack account's existing
settings while adding the configured coding/Designer channels to the Slack
allowlist with their configured users. Enable native commands only when
Designer intake is configured. Install `/grill` in the Slack App manifest and
route its Socket Mode command events to the Gateway; App manifest registration
is an operator step and is not performed by Apply.

The repository ships
[`slack-app-manifest.example.json`](../../infra/local-dev/openclaw/slack-app-manifest.example.json)
with the `/grill` slash-command registration. Slack App manifest updates are
performed by an authorized Slack App administrator. The manifest must retain
the existing bot OAuth scopes and Socket Mode app-level token; updating a
different app or team is unsafe. Subscribe to `message.channels` and
`message.groups` so authorized ordinary thread replies reach the Controller.

Keep the configured Designer agent's tool policy read-only with no general
tools; the Controller supplies the bound issue and repository guidance as
untrusted context and owns all GitHub effects. The local OpenClaw example
denies the Designer agent all tools.

Add a Controller path for these user-started requests. Derive the Slack user,
channel and command identity from authenticated host context, then bind the
configured repository and selected issue to a newly created Slack thread. Later
thread messages and button actions resolve that retained binding; Designer
input cannot choose or change the repository, issue or Slack identity. Keep
 these retained thread bindings separate from coding jobs and worktrees. Retained
 plugin state has no TTL; keep its writes free of TTL options and rely on the
 explicit request lifecycle and operator controls for cleanup.

Accept commands only from an authorized Slack user in the configured Designer
channel. Resolve the repository from active Controller configuration; do not
accept a caller-selected repository, agent, channel or user identity from
command text. For `/grill <issue-number>`, validate and read that issue through
the Controller before starting the Designer turn. Every explicit issue command
starts a new independent grilling request, even when that issue has another
grilling thread. Post a root acknowledgement in the channel and continue the
conversation in its thread. Retain trusted context binding later messages to
the request. Every native `agent` request must include a unique idempotency key
scoped to the request and turn, as required by the pinned Gateway API.
An operator may retry a `needs-inspection` startup in its original thread only
after recording an inspection note, confirming the binding has no proposal and
the issue body is unchanged, and rechecking Slack and Designer readiness. Keep
the retry behind the operator-admin `agent-crew.designer.retry-start` method;
any failed retry returns the binding to `needs-inspection`.

`/grill status` is available inside the bound Slack thread to its authorized
starter or configured Designer operator. In threads these are ordinary
messages whose text starts with `/grill`; plain `status` is not a control
command. The command reports the bound issue, retained thread state and
inspection note without starting a Designer turn. For `needs-inspection`, it
explicitly directs the user not to resend the prior message or restart the turn.
Configure retry operators separately in `slack.designer.operatorUserIds`; they
must also be authorized Designer users. In the bound thread,
`/grill resume <inspection-note>` requires at least 20 characters. The
Controller rechecks operator identity, thread state, unchanged issue body,
Slack connection and Designer policy before retrying. It also requires the
original Designer session to be absent; an existing or unreadable session
remains in `needs-inspection` for local operator inspection. The Slack recovery
path requires no external Gateway access.

For `/grill search <query>`, search only the configured repository using
GitHub issue search syntax, including ordinary keywords and supported
qualifiers such as `label:`, `assignee:`, `author:`, `is:open` and `is:closed`.
Restrict results to issues, excluding pull requests. Default to open issues;
allow an explicit `is:closed` query. Return up to 10 matching issues to the
requesting user as an ephemeral response, with issue number, title, labels and
link. If more than 10 issues match, ask the user to narrow the query. Search
alone does not start a Designer conversation. The user may start grilling by
explicitly invoking `/grill <issue-number>` or clicking `Grill this issue` on a
search result.

Do not scan GitHub for issues, poll for work, start coding, create a worktree,
or create a publication job as part of Designer intake. An explicitly named
issue that cannot be read or is outside the configured repository receives a
clear error and does not start the conversation.

**Done when:** An authorized Slack request starts a Designer conversation for
the named issue and posts a root acknowledgement with the conversation in a
thread. Unauthorized, malformed, unreadable and cross-repository requests do
not invoke the Designer or access another issue. Search returns only
configured-repository issues, caps the ephemeral
result list at 10, and does not start grilling until an explicit issue command
or the selected result's `Grill this issue` button is used. The registered
native command reaches the Gateway through Socket Mode; ordinary messages
beginning with `/grill` do not serve as a fallback trigger.

### 6.5.1a Restart an active grilling discussion

An authorized starter or configured Designer operator can send `/grill restart`
in an active bound thread to start a fresh thread for the same repository and
issue. Re-read the issue first. Use the latest title and body for the new
context, disclose content changes in the new thread, allow a closed but readable
issue, and abort without changing the old thread if the issue is missing or
unreadable. Permit restart only from `active` and when no Designer turn or issue
writeback is in flight. Reject restart from `needs-inspection` and `confirmed`;
invalidate any proposal without writing it back. Query the exact bound Designer
session with `sessions.describe`; require confirmed idle state (`hasActiveRun`
false, with no active run IDs or in-flight run). An absent session is idle; a
missing, malformed or active session blocks restart.

Create the replacement thread and its retained binding before marking the old
binding `superseded`. If the replacement thread cannot be established, preserve
the old thread as active. The restart initiator owns the replacement thread.
Keep the old history, but prevent further Designer turns and issue writes from
the superseded binding; stale proposal buttons must fail. Retain the replacement
thread reference, post its link in the old thread, and have later messages,
`/grill status` and `/grill restart` there return the same link without creating
another thread. If dispatch to the replacement Designer session is uncertain,
mark the replacement `needs-inspection`, supersede the old thread, and make the
link response state that operator inspection is required. `/grill restart` is
explicit consent and requires no additional confirmation.

**Done when:** An authorized restart creates a distinct bound thread for the
same issue, while the old thread cannot write back or dispatch more Designer
turns and reliably directs its participants to the replacement.

## 6.5.2 Grill and settle the issue

**Work:** Give Designer the bound issue title/body and repository development
guidance as untrusted task material, and let it ask focused questions in the
Slack thread until the human settles the scope and acceptance criteria. Keep
Controller authorization separate from issue content and repository guidance.
Designer may read the bound issue and prepare a proposed issue update; it cannot
change the repository, start coding, apply labels or publish a PR.

Show the proposed settled task definition as a complete issue body to the
authorized human in the same thread. Preserve the current issue title. Provide
`Confirm and write back` and `Continue discussion` buttons. Bind the confirmation
button to the exact proposed body version; any revision invalidates prior
buttons. A rejected or revised proposal returns to grilling and does not mutate
the issue. Keep conversational messages and button values as task input, never
as authorization.

**Done when:** The conversation can gather missing requirements, present a
reviewable final issue update, and wait for explicit human confirmation before
any GitHub write.

## 6.5.3 Write back and hand off

**Work:** On confirmation, have the Controller first re-read the bound issue and
verify its body has not changed since this grilling thread started. If it has
changed, do not overwrite it; return to grilling with the current issue body for
review. Otherwise update only the bound issue body using its configured
repository-scoped credential, preserving the title. Read the issue back and
verify the saved body before reporting success. A failed or uncertain write
must be reported without claiming the issue was updated; uncertain writes remain
subject to the existing inspection boundary and are not blindly replayed.

After verified writeback, report the issue link and that it is ready for human
review. Do not apply `ready for agent` automatically. The human decides whether
to apply the existing label and thereby enter the coding workflow. Keep Slack
conversation completion separate from coding admission and publication status.

Check for issue-body changes immediately before writeback. Changes during the
conversation do not require a GitHub re-read before every Designer turn; if the
pre-write check detects a change, return the current body to the conversation
and require a newly reviewed proposal before another confirmation.

**Done when:** The confirmed issue definition is read back and reported in the
same Slack thread. A mismatch or uncertain result is visible for inspection,
and no code workflow starts until the human separately applies `ready for agent`.

## 6.5.4 Validate and hand off

Search-result buttons start grilling only for the selected issue, and only when
the click comes from an authorized user in the configured Designer channel.
The `Confirm and write back` button is the approval action; the authorized
human does not need to type `confirm`. Grilling discussion itself remains
ordinary thread messages.

Cover fixtures for:

- Slack authorization, malformed issue references and configured-repository
  binding;
- issue read and Designer prompt boundaries, including untrusted issue content;
- proposal edits and rejection without GitHub mutation;
- confirm/continue button authorization, stale buttons and issue changes since
  the thread started;
- issue write/readback mismatch and uncertain write;
- restart or duplicate Slack delivery without unintended repeated issue writes;
- confirmation that Designer cannot start coding, apply labels or publish;
- pinned Slack plugin button payload receipt, acknowledgement and thread routing.

Qualify one disposable issue through Slack request, human grilling, confirmed
writeback and GitHub readback. Record fixture results separately from live
Slack/GitHub evidence.

Synthetic fixture qualification is recorded in
[wbs6.5-fixture-qualification-2026-11-24.md](evidence/wbs6.5-fixture-qualification-2026-11-24.md).
It covers Controller authorization, proposal/writeback safety and duplicate
delivery boundaries. The pinned Slack package's local dispatch and immediate
acknowledgement contract was reviewed, but that inspection is not a live Slack
qualification.

The `/grill restart` Controller fixture additionally covers latest issue
refresh (including closed issues), active-session refusal, in-flight exclusion,
proposal invalidation, replacement ownership, superseded-thread routing, stale
button refusal and uncertain Designer dispatch. These are synthetic results;
live Slack permalink lookup and restart dispatch remain unqualified.

Designer dispatch waits for the native terminal response and rejects unsuccessful
or unknown outcomes. Regression fixtures exercise this shared behavior for
startup, ordinary replies, Continue, operator recovery and restart. Accepted
Slack reply timestamps are retained before dispatch so duplicate deliveries do
not discard a later proposal. Replacement references survive permalink lookup
failure; repeated status/restart controls retry the lookup without creating
another thread. These checks remain synthetic Controller qualification.

The [2026-11-24 live preflight](evidence/wbs6.5-live-preflight-2026-11-24.md)
found the running Gateway is not ready: native commands are disabled, the
Designer channel is not allowlisted, and the Designer agent does not deny all
tools. It records readiness only; no live request or issue write has been run.

The [2026-11-25 live handoff](evidence/wbs6.5-live-handoff-2026-11-25.md)
deployed the feature, applied the Designer channel/native-command/tool policy,
created a disposable issue and verified `/grill` registration in the running
Gateway. The authorized human was unavailable, so the native Slack invocation
and confirmed issue write remain live acceptance work.

**Done when:** A human can inspect the Slack thread and the matching updated
GitHub issue. Evidence demonstrates the explicit confirmation gate and the
separate human-controlled `ready for agent` handoff.

## Handoff

This package hands a clarified issue back to the existing human-controlled
admission flow. Designer skill-management UI, automatic issue discovery,
automatic label application and coding execution remain outside this package.
