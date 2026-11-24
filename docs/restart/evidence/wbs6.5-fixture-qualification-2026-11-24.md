# WBS6.5 fixture qualification — 2026-11-24

This records synthetic Controller and Slack-boundary coverage. It is separate
from live Slack or GitHub acceptance.

## Commands

- `npm run build`
- `node scripts/check-designer-intake.mjs`
- `node scripts/check-dispatcher-boundaries.mjs`
- `node scripts/check-coding-boundaries.mjs`
- `npm run lint`
- `npm run typecheck`
- `npm run check:lint`
- `./scripts/check-all.sh`

The targeted fixtures and all static/container fixtures passed. The final
disposable Gateway start did not run because a shared environment process
already owned `127.0.0.1:18789`; the existing listener was not stopped.

## Covered behavior

The Designer fixture exercises:

- authorized and malformed slash-command ingress, configured-repository reads,
  and independent explicit issue selections;
- repository-qualified issue search, the ten-result cap, ephemeral delivery,
  and no Designer start from search alone;
- authorized search-result button routing to the selected issue;
- untrusted Designer prompt material and proposal marker parsing;
- proposal replacement, `Continue discussion`, stale buttons and no GitHub
  mutation for rejected or revised proposals;
- authenticated confirm/continue buttons and duplicate/writing-state delivery;
- pre-write issue-body change detection and return to grilling without
  overwrite;
- uncertain write and readback mismatch retention as `needs-inspection`;
- verified body-only writeback, title preservation, explicit human
  `ready for agent` handoff, and no coding, label or publication call;
- preserved Slack channel settings and native command enablement only while
  Designer intake is configured.

## Pinned Slack interaction review

The `2026.11.3` Slack package already installed in the checks image was read
without modifying it. Its block-action handler:

1. acknowledges the Socket Mode action before dispatch;
2. combines an `action_id` of `agent-crew` with the button `value` as
   `agent-crew:<payload>`;
3. resolves the `agent-crew` plugin interactive namespace;
4. supplies `interaction.payload`, authenticated sender/channel context and the
   thread ID to the registered handler.

This qualifies the pinned package's local dispatch contract for the fixture
shape. It does not prove live Slack App registration, Socket Mode delivery,
button acknowledgement at the Slack service, or thread routing.

## Remaining live qualification

Deploy the feature branch to a safe Gateway, apply Designer Slack/channel and
all-tools-denied agent configuration, register `/grill`, and exercise one
disposable issue through Slack interaction, explicit confirmation, body-only
write and GitHub readback. Record that result separately; fixture success does
not satisfy the live handoff gate.
