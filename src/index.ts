import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import type { DesignerThreadBinding } from "./designer-binding.js";
import { createRuntimeGatewayClient } from "./gateway-transport.js";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { assignedIssueFromSession, trustedSessionKey } from "./assignment.js";
import { parseConfig } from "./config.mjs";
import { IssueDiscovery } from "./discovery.js";
import { GitHubIssueError, OctokitGitHubIssueProvider, type GitHubIssue } from "./github-issues.js";
import { GitHubAppClient, GitHubAppError } from "./github-app.js";
import {
  GitHubPullRequestError, OctokitGitHubPullRequestProvider,
  pullRequestUrlMatches, type GitHubPullRequest,
} from "./github-pulls.js";
import {
  cloneRepository, prepareTaskBase, verifyTaskWorkspace, commitTaskDelivery, verifyTaskPublication,
  inspectTaskRemoteHead, pushTaskBranch, TaskBaseError, TaskPushError,
} from "./repository-clone.js";
import { codingPrompt } from "./coding-prompt.js";
import { normalizeCodingValidation, isCodingDelivery, normalizeCodingUsage, isCodingUsage, addCodingUsage, parseTokenBudget, type CodingUsage, type CodingDelivery } from "./coding-result.js";
import { validateCheckout, type ConnectionCheck } from "./repository-validation.js";
import { connectionConfig } from "./setup-config.js";
import { draftSlackSettings, validateSlackSettings } from "./slack-settings.js";
import { authorizesSlackTaskReply, isReplyAfterSlackConnection, normalizeSlackUserId, parseSlackTaskReply, type SlackTaskReply } from "./slack-task-reply.js";
import { isSlackTaskThread, postTaskSlackMessage, type SlackTaskDelivery, type SlackTaskThread } from "./slack-task-thread.js";
import { slackCredentialStatus } from "./slack-credentials.js";
import {
  designerIssuePrompt, isCurrentDesignerProposal, isDesignerButtonAuthorized,
  normalizeDesignerIssueSearch, parseDesignerButton, parseDesignerCommand, parseDesignerProposal,
  parseNaturalDesignerIssueSearch, parseSlackCommandChannel, parseSlackThreadRoute,
} from "./designer-intake.js";
import {
  postDesignerProposal, postDesignerSearchResults, postDesignerThreadReply, postDesignerThreadRoot,
  getDesignerThreadPermalink,
  type DesignerSlackBlock,
} from "./slack-designer-intake.js";

const NAMESPACE = "agent-crew-job";
const TASK_ACTIVE_LIMIT_MS = 1_200_000;
const JOB_STATUSES = ["starting", "active", "waiting", "completed", "needs-inspection", "retry-approved", "abandoned"] as const;
const WORKFLOW_STATUSES = ["ok", "needs_approval", "needs_input", "cancelled"] as const;
const PUBLICATION_STATUSES = ["published", "needs-inspection", "failed", "abandoned"] as const;
type JobStatus = typeof JOB_STATUSES[number];
type WorkflowStatus = typeof WORKFLOW_STATUSES[number];
const LOCKED = new Set(["starting", "active", "waiting", "completed", "needs-inspection", "abandoned"]);
const DRAFT_FIELDS = [
  "githubAppId", "repository", "installationId", "repositoryPath", "codingAgentId", "designerAgentId",
  "codingChannelId", "designerChannelId", "codingUserIds", "designerUserIds", "designerOperatorUserIds", "pollIntervalMs", "tokenBudget",
] as const;
const DRAFT_FIELD_SET = new Set<string>(DRAFT_FIELDS);
type SetupDraft = Omit<Record<typeof DRAFT_FIELDS[number], string>, "installationId"> & { installationId?: string };

function parseSetupDraft(value: unknown): SetupDraft {
  if (!isRecord(value) || Object.keys(value).some((key) => !DRAFT_FIELD_SET.has(key)) ||
      Object.keys(value).length < DRAFT_FIELDS.length - 3 || Object.keys(value).length > DRAFT_FIELDS.length) {
    throw new Error("Invalid setup draft");
  }
  const { githubAppId, repository, repositoryPath, codingAgentId, designerAgentId,
    codingChannelId, designerChannelId, codingUserIds, designerUserIds, tokenBudget } = value;
  const designerOperatorUserIds = Object.hasOwn(value, "designerOperatorUserIds") ? value.designerOperatorUserIds : "";
  const installationId = Object.hasOwn(value, "installationId") ? value.installationId : "";
  const pollIntervalMs = Object.hasOwn(value, "pollIntervalMs") ? value.pollIntervalMs : "60000";
  if (typeof githubAppId !== "string" || typeof repository !== "string" || typeof installationId !== "string" ||
      typeof repositoryPath !== "string" || typeof codingAgentId !== "string" ||
      typeof designerAgentId !== "string" || typeof codingChannelId !== "string" ||
      typeof designerChannelId !== "string" || typeof codingUserIds !== "string" ||
      typeof designerUserIds !== "string" || typeof designerOperatorUserIds !== "string" || typeof pollIntervalMs !== "string" ||
      typeof tokenBudget !== "string" ||
      DRAFT_FIELDS.some((field) => (field !== "installationId" && field !== "pollIntervalMs" &&
        field !== "designerOperatorUserIds" && typeof value[field] !== "string") ||
        (typeof value[field] === "string" && value[field].length > 1024)) || designerOperatorUserIds.length > 1024) {
    throw new Error("Invalid setup draft");
  }
  return {
    githubAppId, repository, ...(Object.hasOwn(value, "installationId") ? { installationId } : {}),
    repositoryPath, codingAgentId, designerAgentId,
    codingChannelId, designerChannelId, codingUserIds, designerUserIds, designerOperatorUserIds, pollIntervalMs, tokenBudget,
  };
}

function parsePollIntervalMs(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error("Polling interval must be a positive integer.");
  const interval = Number(value);
  if (!Number.isSafeInteger(interval) || interval < 10_000 || interval > 3_600_000) {
    throw new Error("Polling interval must be between 10000 and 3600000 milliseconds.");
  }
  return interval;
}

function isJobStatus(value: unknown): value is JobStatus {
  return JOB_STATUSES.some((status) => status === value);
}

function isWorkflowStatus(value: unknown): value is WorkflowStatus {
  return WORKFLOW_STATUSES.some((status) => status === value);
}

function isPublicPublicationStatus(value: unknown): value is PublicPublicationResult["status"] {
  return PUBLICATION_STATUSES.some((status) => status === value);
}

type Issue = { repository: string; number: number };
type PublicationPushOperation = {
  operationId: string;
  status: "writing" | "needs-inspection" | "confirmed" | "retry-approved" | "failed" | "abandoned";
  repository: string;
  ref: string;
  headCommit: string;
  updatedAt: string;
  reason?: string;
  decision?: string;
};
type PublicationPrOperation = {
  operationId: string;
  status: "writing" | "needs-inspection" | "confirmed" | "retry-approved" | "failed" | "abandoned";
  repository: string;
  issueNumber: number;
  baseRef: "main";
  headRef: string;
  headCommit: string;
  titleHash: string;
  bodyHash: string;
  updatedAt: string;
  reason?: string;
  decision?: string;
  pullRequest?: GitHubPullRequest;
};
type Job = Issue & {
  jobId: string;
  sessionKey: string;
  status: JobStatus;
  bootId: string;
  updatedAt: string;
  workflowRef?: string;
  workflowStatus?: WorkflowStatus;
  codingRunId?: string;
  codingRunStatus?: string;
  codingSummary?: string;
  codingUsage?: CodingUsage;
  taskTokenUsage?: CodingUsage;
  tokenBudget?: number;
  inputRequest?: string;
  slackThread?: SlackTaskThread;
  activeMs?: number;
  activeTimeUncertain?: boolean;
  codingSessionId?: string;
  connection?: { agentId: string; repositoryPath: string };
  workspacePath?: string;
  workspaceBranch?: string;
  baseCommit?: string;
  codingDelivery?: CodingDelivery;
  error?: string;
  decision?: string;
  issueUpdate?: {
    status: "writing" | "needs-inspection" | "retry-approved" | "confirmed" | "abandoned";
    operationId: string;
    bodyHash: string;
    updatedAt: string;
    decision?: string;
  };
  publication?: {
    pushOperations: PublicationPushOperation[];
    prOperations?: PublicationPrOperation[];
  };
};

type PublicationAcceptance = {
  repository: string;
  issueNumber: number;
  jobId: string;
  sessionKey: string;
  codingRunId: string;
  workspacePath: string;
  workspaceBranch: string;
  baseCommit: string;
  headCommit: string;
  validation: CodingDelivery["validation"];
};

type PublicPublicationResult = {
  repository: string;
  issueNumber: number;
  status: "published" | "needs-inspection" | "failed" | "abandoned";
  branch: string;
  headCommit: string;
  validation: {
    status: CodingDelivery["validation"]["status"];
    summary?: string;
  };
  inspectionReason?: string;
  pullRequest?: {
    number: number;
    url: string;
    state: "open";
    draft: true;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDesignerThreadBinding(value: unknown): value is DesignerThreadBinding {
  return isRecord(value) && typeof value.requestId === "string" && /^[0-9a-f-]{36}$/.test(value.requestId) &&
    typeof value.repository === "string" && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(value.repository) &&
    Number.isSafeInteger(value.issueNumber) && Number(value.issueNumber) > 0 &&
    typeof value.issueTitle === "string" && value.issueTitle.length <= 256 &&
    typeof value.issueBodyHash === "string" && /^[a-f0-9]{64}$/.test(value.issueBodyHash) &&
    typeof value.agentId === "string" && /^[a-z][a-z0-9_-]*$/.test(value.agentId) &&
    typeof value.channelId === "string" && /^[CG][A-Z0-9]+$/.test(value.channelId) &&
    typeof value.accountId === "string" && value.accountId.length > 0 && value.accountId.length <= 128 &&
    typeof value.threadTs === "string" && /^\d{1,20}\.\d{1,9}$/.test(value.threadTs) &&
    typeof value.startedBy === "string" && /^[UW][A-Z0-9]+$/.test(value.startedBy) &&
    ["active", "writing", "confirmed", "needs-inspection", "superseded"].includes(String(value.status)) &&
    (value.replacementThreadTs === undefined || (typeof value.replacementThreadTs === "string" &&
      /^\d{1,20}\.\d{1,9}$/.test(value.replacementThreadTs))) &&
    (value.replacementPermalink === undefined || (typeof value.replacementPermalink === "string" &&
      value.replacementPermalink.startsWith("https://") && value.replacementPermalink.length <= 2_000)) &&
    (value.acceptedReplyTs === undefined || (typeof value.acceptedReplyTs === "string" &&
      /^\d{1,20}\.\d{1,9}$/.test(value.acceptedReplyTs))) &&
    (value.status !== "superseded" || typeof value.replacementThreadTs === "string") &&
    (value.proposal === undefined || (isRecord(value.proposal) && typeof value.proposal.proposalId === "string" &&
      /^[0-9a-f-]{36}$/.test(value.proposal.proposalId) && typeof value.proposal.body === "string" &&
      value.proposal.body.length <= 64_000 && typeof value.proposal.bodyHash === "string" && /^[a-f0-9]{64}$/.test(value.proposal.bodyHash))) &&
    typeof value.createdAt === "string" && !Number.isNaN(Date.parse(value.createdAt)) &&
    typeof value.updatedAt === "string" && !Number.isNaN(Date.parse(value.updatedAt));
}

function isJob(value: unknown): value is Job {
  if (!isRecord(value) || typeof value.repository !== "string" ||
      typeof value.number !== "number" || !Number.isSafeInteger(value.number) || value.number < 1 ||
      typeof value.jobId !== "string" || typeof value.sessionKey !== "string" ||
      typeof value.bootId !== "string" || typeof value.updatedAt !== "string" ||
      !isJobStatus(value.status) ||
      (value.workflowRef !== undefined && typeof value.workflowRef !== "string") ||
      (value.workflowStatus !== undefined && !isWorkflowStatus(value.workflowStatus)) ||
      (value.codingRunId !== undefined && typeof value.codingRunId !== "string") ||
      (value.codingRunStatus !== undefined && typeof value.codingRunStatus !== "string") ||
      (value.codingUsage !== undefined && !isCodingUsage(value.codingUsage)) ||
      (value.taskTokenUsage !== undefined && !isCodingUsage(value.taskTokenUsage)) ||
      (value.tokenBudget !== undefined && (typeof value.tokenBudget !== "number" || !Number.isSafeInteger(value.tokenBudget) || value.tokenBudget < 1)) ||
      (value.codingSessionId !== undefined && (typeof value.codingSessionId !== "string" || !value.codingSessionId)) ||
      (value.activeTimeUncertain !== undefined && typeof value.activeTimeUncertain !== "boolean") ||
      (value.activeMs !== undefined && (typeof value.activeMs !== "number" || !Number.isSafeInteger(value.activeMs) || value.activeMs < 0)) ||
      (value.connection !== undefined && (!isRecord(value.connection) || typeof value.connection.agentId !== "string" || typeof value.connection.repositoryPath !== "string")) ||
      (value.slackThread !== undefined && !isSlackTaskThread(value.slackThread)) ||
      (value.inputRequest !== undefined && (typeof value.inputRequest !== "string" || !value.inputRequest.trim() || value.inputRequest.length > 4_000)) ||
      (value.status === "waiting" && (typeof value.inputRequest !== "string" || value.codingRunStatus !== "ok" ||
        typeof value.codingRunId !== "string" || !value.codingRunId || typeof value.workspacePath !== "string" ||
        typeof value.workspaceBranch !== "string" || typeof value.baseCommit !== "string")) ||
      (value.codingSummary !== undefined && typeof value.codingSummary !== "string") ||
      (value.workspacePath !== undefined && typeof value.workspacePath !== "string") ||
      (value.workspaceBranch !== undefined && typeof value.workspaceBranch !== "string") ||
      (value.baseCommit !== undefined && (typeof value.baseCommit !== "string" || !/^[a-f0-9]{40,64}$/.test(value.baseCommit))) ||
      (value.codingDelivery !== undefined && !isCodingDelivery(value.codingDelivery)) ||
      (value.error !== undefined && typeof value.error !== "string") ||
      (value.decision !== undefined && typeof value.decision !== "string")) return false;
  if (value.issueUpdate !== undefined) {
    const update = value.issueUpdate;
    if (!isRecord(update) ||
        !["writing", "needs-inspection", "retry-approved", "confirmed", "abandoned"].includes(String(update.status)) ||
        typeof update.operationId !== "string" || typeof update.bodyHash !== "string" ||
        typeof update.updatedAt !== "string" ||
        (update.decision !== undefined && typeof update.decision !== "string")) return false;
  }
  if (value.publication === undefined) return true;
  if (!isRecord(value.publication) || !Array.isArray(value.publication.pushOperations) ||
      value.publication.pushOperations.length === 0 || value.publication.pushOperations.length > 100) return false;
  if (!value.publication.pushOperations.every((operation) => isRecord(operation) &&
    ["writing", "needs-inspection", "confirmed", "retry-approved", "failed", "abandoned"].includes(String(operation.status)) &&
    typeof operation.operationId === "string" && typeof operation.repository === "string" &&
    typeof operation.ref === "string" && /^refs\/heads\/openclaw\/agent-crew-issue-[1-9][0-9]*$/.test(operation.ref) &&
    typeof operation.headCommit === "string" && /^[a-f0-9]{40,64}$/.test(operation.headCommit) &&
    typeof operation.updatedAt === "string" &&
    (operation.reason === undefined || typeof operation.reason === "string") &&
    (operation.decision === undefined || typeof operation.decision === "string"))) return false;
  if (value.publication.prOperations === undefined) return true;
  if (!Array.isArray(value.publication.prOperations) || value.publication.prOperations.length === 0 ||
      value.publication.prOperations.length > 100) return false;
  return value.publication.prOperations.every((operation) => isRecord(operation) &&
    ["writing", "needs-inspection", "confirmed", "retry-approved", "failed", "abandoned"].includes(String(operation.status)) &&
    typeof operation.operationId === "string" && typeof operation.repository === "string" &&
    typeof operation.issueNumber === "number" && Number.isSafeInteger(operation.issueNumber) &&
    operation.issueNumber > 0 && operation.baseRef === "main" &&
    typeof operation.headRef === "string" &&
    /^openclaw\/agent-crew-issue-[1-9][0-9]*$/.test(operation.headRef) &&
    typeof operation.headCommit === "string" && /^[a-f0-9]{40,64}$/.test(operation.headCommit) &&
    typeof operation.titleHash === "string" && /^[a-f0-9]{64}$/.test(operation.titleHash) &&
    typeof operation.bodyHash === "string" && /^[a-f0-9]{64}$/.test(operation.bodyHash) &&
    typeof operation.updatedAt === "string" &&
    (operation.reason === undefined || typeof operation.reason === "string") &&
    (operation.decision === undefined || typeof operation.decision === "string") &&
    (operation.pullRequest === undefined || isRecord(operation.pullRequest) &&
      typeof operation.pullRequest.repository === "string" &&
      typeof operation.pullRequest.id === "number" && Number.isSafeInteger(operation.pullRequest.id) &&
      operation.pullRequest.id > 0 &&
      typeof operation.pullRequest.number === "number" && Number.isSafeInteger(operation.pullRequest.number) &&
      operation.pullRequest.number > 0 &&
      typeof operation.pullRequest.url === "string" && typeof operation.pullRequest.title === "string" &&
      operation.pullRequest.title.length <= 256 &&
      (operation.pullRequest.body === null ||
        typeof operation.pullRequest.body === "string" && operation.pullRequest.body.length <= 64_000) &&
      ["open", "closed"].includes(String(operation.pullRequest.state)) &&
      typeof operation.pullRequest.draft === "boolean" && typeof operation.pullRequest.merged === "boolean" &&
      typeof operation.pullRequest.baseRef === "string" && typeof operation.pullRequest.headRef === "string" &&
      typeof operation.pullRequest.headCommit === "string") &&
    (operation.status === "confirmed" ? operation.pullRequest !== undefined : operation.pullRequest === undefined));
}

function publicPublicationResult(job: Job): PublicPublicationResult | undefined {
  if (job.codingDelivery?.status !== "ready" || !job.workspaceBranch) return undefined;
  const push = job.publication?.pushOperations.at(-1);
  const pullRequest = job.publication?.prOperations?.at(-1);
  const confirmedPull = pullRequest?.status === "confirmed" ? pullRequest.pullRequest : undefined;
  const published = push?.status === "confirmed" && pullRequest?.status === "confirmed" &&
    confirmedPull?.state === "open" && confirmedPull.draft && !confirmedPull.merged &&
    confirmedPull.repository === job.repository &&
    confirmedPull.headRef === job.workspaceBranch &&
    confirmedPull.headCommit === job.codingDelivery.headCommit &&
    confirmedPull.baseRef === "main" &&
    pullRequestUrlMatches(confirmedPull.url, job.repository, confirmedPull.number);
  const abandoned = push?.status === "abandoned" || pullRequest?.status === "abandoned";
  const failed = push?.status === "failed" || pullRequest?.status === "failed";
  const resultStatus = published
    ? "published"
    : abandoned
      ? "abandoned"
      : failed
        ? "failed"
        : "needs-inspection";
  const reason = pullRequest?.reason ?? push?.reason ??
    (push === undefined
      ? "Publication has not started."
      : push.status !== "confirmed"
        ? `Branch publication is ${push.status}.`
        : pullRequest === undefined
          ? "Branch is confirmed, but pull request publication has not started."
          : `Pull request publication is ${pullRequest.status}.`);
  return {
    repository: job.repository,
    issueNumber: job.number,
    status: resultStatus,
    branch: job.workspaceBranch,
    headCommit: job.codingDelivery.headCommit,
    validation: {
      status: job.codingDelivery.validation.status,
      ...(job.codingDelivery.validation.summary !== undefined
        ? { summary: boundedPublicationSummary(job.codingDelivery.validation.summary, 1_000) }
        : {}),
    },
    ...(resultStatus === "published" ? {
      pullRequest: {
        number: confirmedPull!.number,
        url: confirmedPull!.url,
        state: "open" as const,
        draft: true as const,
      },
    } : { inspectionReason: boundedPublicationSummary(reason, 1_000) }),
  };
}

// Explicit output boundary: continuation credentials stay in session metadata.
function publicJob(job: Job) {
  return {
    repository: job.repository, number: job.number, jobId: job.jobId,
    sessionKey: job.sessionKey, status: job.status, bootId: job.bootId,
    updatedAt: job.updatedAt,
    ...(job.workflowStatus !== undefined ? { workflowStatus: job.workflowStatus } : {}),
    ...(job.codingRunId !== undefined ? { codingRunId: job.codingRunId } : {}),
    ...(job.codingRunStatus !== undefined ? { codingRunStatus: job.codingRunStatus } : {}),
    ...(job.codingUsage !== undefined ? { codingUsage: normalizeCodingUsage(job.codingUsage) } : {}),
    ...(job.taskTokenUsage !== undefined ? { taskTokenUsage: normalizeCodingUsage(job.taskTokenUsage) } : {}),
    ...(job.tokenBudget !== undefined ? { tokenBudget: job.tokenBudget } : {}),
    ...(job.activeTimeUncertain !== undefined ? { activeTimeUncertain: job.activeTimeUncertain } : {}),
    ...(job.activeMs !== undefined ? { activeMs: job.activeMs, activeTimeLimitMs: TASK_ACTIVE_LIMIT_MS } : {}),
    ...(job.slackThread !== undefined ? { slackThread: job.slackThread } : {}),
    ...(job.inputRequest !== undefined ? { inputRequest: job.inputRequest } : {}),
    ...(job.codingSummary !== undefined ? { codingSummary: job.codingSummary } : {}),
    ...(job.workspacePath !== undefined ? { workspacePath: job.workspacePath } : {}),
    ...(job.workspaceBranch !== undefined ? { workspaceBranch: job.workspaceBranch } : {}),
    ...(job.baseCommit !== undefined ? { baseCommit: job.baseCommit } : {}),
    ...(job.codingDelivery !== undefined ? { codingDelivery: job.codingDelivery } : {}),
    ...(job.error !== undefined ? { error: "Workflow outcome requires inspection" } : {}),
    ...(job.decision !== undefined ? { decision: job.decision } : {}),
    ...(job.issueUpdate !== undefined ? { issueUpdate: job.issueUpdate } : {}),
    ...(publicPublicationResult(job) !== undefined ? { publication: publicPublicationResult(job) } : {}),
  };
}

function parseIssue(repository: unknown, number: unknown): Issue {
  if (typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("repository must use owner/name format");
  }
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    throw new Error("issue number must be a positive integer");
  }
  return { repository: repository.toLowerCase(), number };
}

function sessionKey(issue: Issue, agentId: string): string {
  const digest = createHash("sha256").update(`${issue.repository}#${issue.number}`).digest("hex");
  return `agent:${agentId}:agent-crew-${digest.slice(0, 32)}`;
}

function boundedPublicationSummary(value: string | undefined, maximum = 4_000): string {
  if (!value) return "No summary reported.";
  return value.length > maximum ? `${value.slice(0, maximum - 3)}...` : value;
}

export default definePluginEntry({
  id: "agent-crew",
  name: "Agent Crew",
  description: "Synthetic Agent Crew issue dispatcher and status",
  register(api) {
    const config = parseConfig(api.pluginConfig);
    const issueSessionKey = (issue: Issue) => sessionKey(issue, config.coding?.agentId ?? "coding");
    const bootId = randomUUID();
    let queue = Promise.resolve();
    let startingJobId: string | undefined;
    const admittingSessions = new Set<string>();
    let pendingDispatches = 0;
    let setupApplying = false;
    let pollingReady = config.github?.appId === undefined;
    let initialConnectionCheckPending = false;
    let pollingReason = config.github ? "Connection checks pending" : "No active repository connection";
    let pollingInspectionRequired = false;
    let activationPending = false;
    let admissionEpoch = 0;
    let discovery: IssueDiscovery | undefined;
    let issueUpdateQueue = Promise.resolve();
    let metadataQueue = Promise.resolve();
    let publicationQueue = Promise.resolve();
    const activeIssueUpdates = new Set<string>();
    const activePublicationPushes = new Set<string>();
    const activePublicationPrs = new Set<string>();
    api.session.state.registerSessionExtension({ namespace: NAMESPACE, description: "Issue admission and workflow status" });
    const { call, designerSessions, listCodingSessions } = createRuntimeGatewayClient();
    const githubApp = new GitHubAppClient({
      readPrivateKey: async () => readFile("/run/secrets/agent-crew-github-app-private-key", "utf8"),
    });
    const issueProvider = new OctokitGitHubIssueProvider({
      getInstallationToken: async () => config.github?.appId !== undefined
        ? githubApp.issueTokenForRepository(config.github.appId, config.github.installationId, config.github.repository)
        : readFile("/run/secrets/agent-crew-github-installation-token", "utf8"),
    });
    const pullRequestProvider = new OctokitGitHubPullRequestProvider({
      getInstallationToken: async () => config.github?.appId !== undefined
        ? githubApp.pullRequestTokenForRepository(config.github.appId, config.github.installationId, config.github.repository)
        : readFile("/run/secrets/agent-crew-github-installation-token", "utf8"),
    });
    const designerThreads = api.runtime.state.openKeyedStoreV2<DesignerThreadBinding>({
      namespace: "designer-intake", retention: "retained",
    });
    const designerThreadKey = (channelId: string, threadTs: string) => `${channelId}:${threadTs}`;
    const readDesignerThread = async (channelId: string, threadTs: string): Promise<DesignerThreadBinding | undefined> => {
      const value: unknown = await designerThreads.lookup(designerThreadKey(channelId, threadTs));
      if (value === undefined) return undefined;
      if (!isDesignerThreadBinding(value) || value.channelId !== channelId || value.threadTs !== threadTs) {
        throw new Error("Designer thread binding is invalid; operator inspection is required.");
      }
      return value;
    };
    const writeDesignerThread = (binding: DesignerThreadBinding) =>
      designerThreads.register(designerThreadKey(binding.channelId, binding.threadTs), binding);
    const replaceDesignerThread = async (binding: DesignerThreadBinding, previous: DesignerThreadBinding): Promise<boolean> => {
      const key = designerThreadKey(binding.channelId, binding.threadTs);
      const observed = await designerThreads.observe(key);
      if (!observed.value || !isDesignerThreadBinding(observed.value) ||
          observed.value.requestId !== previous.requestId || observed.value.updatedAt !== previous.updatedAt) return false;
      const result = await designerThreads.compareAndApply(key, observed.comparison,
        { operation: "update", action: "set", value: binding }, { conditions: [] });
      return result.status !== "conflict";
    };
    const validateDesignerSlack = async () => {
      const setting = config.slack?.designer;
      if (!setting) return false;
      try {
        const checks = await validateSlackSettings({ designer: setting }, (path) => readFile(path, "utf8"));
        return checks.length > 0 && checks.every((check) => check.status === "passed");
      } catch {
        return false;
      }
    };
    const validateDesignerAgent = async (): Promise<boolean> => {
      const agentId = config.slack?.designer?.agentId;
      if (!agentId) return false;
      try {
        const snapshot: unknown = await call("config.get", {});
        const root = isRecord(snapshot) && isRecord(snapshot.config) ? snapshot.config : undefined;
        const agents = root && isRecord(root.agents) ? root.agents : undefined;
        const entries = agents && isRecord(agents.entries) ? agents.entries : undefined;
        const entry = entries && isRecord(entries[agentId]) ? entries[agentId] : undefined;
        const tools = entry && isRecord(entry.tools) ? entry.tools : undefined;
        return Array.isArray(tools?.deny) && tools.deny.includes("*");
      } catch {
        return false;
      }
    };
    const runDesignerTurn = async (binding: DesignerThreadBinding, message: string, operationId: string): Promise<void> => {
      if (!await validateDesignerSlack() || !await validateDesignerAgent()) {
        api.logger.warn(`[designer] turn rejected issue=${binding.repository}#${String(binding.issueNumber)} operation=${operationId.split(":", 1)[0]} reason=readiness`);
        throw new Error("Designer readiness changed; the turn was not dispatched.");
      }
      const operation = operationId.split(":", 1)[0];
      api.logger.info(`[designer] turn started issue=${binding.repository}#${String(binding.issueNumber)} operation=${operation} thread=${binding.threadTs}`);
      try {
        await designerSessions.run(binding, message, operationId);
        api.logger.info(`[designer] turn completed issue=${binding.repository}#${String(binding.issueNumber)} operation=${operation} thread=${binding.threadTs}`);
      } catch (error) {
        api.logger.error(`[designer] turn failed issue=${binding.repository}#${String(binding.issueNumber)} operation=${operation} thread=${binding.threadTs} error=${error instanceof Error ? error.name : "unknown"}`);
        throw error;
      }
    };
    const claimedDesignerThreads = new Set<string>();
    const repositoryGuidance = async (): Promise<string> => {
      if (!config.coding?.repositoryPath) throw new Error("Repository development guidance is unavailable.");
      try {
        const guidance = await readFile(join(config.coding.repositoryPath, "AGENTS.md"), "utf8");
        if (guidance.length > 32_000) throw new Error("Repository development guidance exceeds the supported size.");
        return guidance;
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") return "No root AGENTS.md is present.";
        throw new Error("Repository development guidance is unavailable.", { cause: error });
      }
    };
    const createGrillingThread = async (issue: GitHubIssue, channelId: string, userId: string, accountId: string,
      rootText?: string, initialStatus: DesignerThreadBinding["status"] = "active") => {
      const setting = config.slack?.designer;
      if (!setting || !config.github || !setting.userIds.includes(userId) || setting.channelId !== channelId) {
        throw new Error("Designer intake is unavailable for this Slack user or channel.");
      }
      const guidance = await repositoryGuidance();
      const root = rootText ?? `<@${userId}> started grilling for <https://github.com/${issue.repository}/issues/${String(issue.number)}|${issue.repository}#${String(issue.number)}>. Continue the requirements discussion in this thread.`;
      const threadTs = await postDesignerThreadRoot(channelId, root, (path) => readFile(path, "utf8"));
      const timestamp = new Date().toISOString();
      const binding: DesignerThreadBinding = {
        requestId: randomUUID(), repository: issue.repository, issueNumber: issue.number, issueTitle: issue.title,
        issueBodyHash: createHash("sha256").update(issue.body ?? "").digest("hex"),
        agentId: setting.agentId, channelId, accountId, threadTs, startedBy: userId,
        status: initialStatus, createdAt: timestamp, updatedAt: timestamp,
      };
      await writeDesignerThread(binding);
      return { binding, guidance };
    };
    const startGrilling = async (issue: GitHubIssue, channelId: string, userId: string, accountId: string) => {
      const { binding, guidance } = await createGrillingThread(issue, channelId, userId, accountId);
      const key = designerThreadKey(binding.channelId, binding.threadTs);
      claimedDesignerThreads.add(key);
      try {
        await runDesignerTurn(binding, designerIssuePrompt(issue, guidance), "start");
      } catch {
        const needsInspection = { ...binding, status: "needs-inspection" as const, updatedAt: new Date().toISOString() };
        await writeDesignerThread(needsInspection);
        try {
          await postDesignerThreadReply(channelId, binding.threadTs,
            "Designer startup outcome needs operator inspection. Check this thread before trying again.",
            (path) => readFile(path, "utf8"));
        } catch {
          // The retained inspection state is authoritative even if reporting also fails.
        }
        throw new Error("Designer startup needs inspection; check the Slack thread before retrying.");
      } finally {
        claimedDesignerThreads.delete(key);
      }
      return { channelId, threadTs: binding.threadTs, issueNumber: issue.number };
    };
    const validateSlackTransport = async (): Promise<boolean> => {
      const transport: unknown = await call("channels.status", { probe: false });
      const accounts = isRecord(transport) && isRecord(transport.channelAccounts) &&
        Array.isArray(transport.channelAccounts.slack) ? transport.channelAccounts.slack as unknown[] : [];
      const defaults = accounts.filter((account) => isRecord(account) && account.accountId === "default");
      const account = defaults[0];
      return defaults.length === 1 && isRecord(account) &&
        account.running === true && account.connected === true;
    };
    const codingSlackRuntimeReady = async (): Promise<boolean> => {
      const settings = config.slack?.coding;
      if (!config.coding || !settings || settings.agentId !== config.coding.agentId) return false;
      try {
        const readSecret = (path: string) => readFile(path, "utf8");
        const [credentials, settingsChecks, transportReady] = await Promise.all([
          slackCredentialStatus(readSecret),
          validateSlackSettings({ coding: settings }, readSecret),
          validateSlackTransport(),
        ]);
        return credentials.botToken === "available" && credentials.appToken === "available" &&
          settingsChecks.length > 0 && settingsChecks.every((check) => check.status === "passed") && transportReady;
      } catch {
        return false;
      }
    };
    const describe = async (issue: Issue) => {
      const response: unknown = await call("sessions.describe", { key: issueSessionKey(issue) });
      const session = isRecord(response) ? response.session : undefined;
      if (session === null) return null;
      if (!isRecord(session)) {
        throw new Error("Invalid Gateway session response; operator inspection required");
      }
      const extensions = session.pluginExtensions;
      if (extensions !== undefined && !Array.isArray(extensions)) {
        throw new Error("Invalid session extensions; operator inspection required");
      }
      const items = (extensions ?? []) as unknown[];
      return { session, extensions: items.map((item: unknown) => {
        if (!isRecord(item) || typeof item.pluginId !== "string" || typeof item.namespace !== "string") {
          throw new Error("Invalid session extensions; operator inspection required");
        }
        return { pluginId: item.pluginId, namespace: item.namespace, value: item.value };
      }) };
    };
    const writeJob = async (issue: Issue, job: Job): Promise<void> => {
      await call("sessions.pluginPatch", {
        key: issueSessionKey(issue), pluginId: "agent-crew", namespace: NAMESPACE, value: job,
      });
    };

    const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = queue.then(operation, operation);
      queue = result.then(() => undefined, () => undefined);
      return result;
    };

    const serializeIssueUpdate = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = issueUpdateQueue.then(operation, operation);
      issueUpdateQueue = result.then(() => undefined, () => undefined);
      return result;
    };

    const serializePublication = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = publicationQueue.then(operation, operation);
      publicationQueue = result.then(() => undefined, () => undefined);
      return result;
    };

    const patchJob = (issue: Issue, update: (job: Job) => Job): Promise<Job> => {
      const result = metadataQueue.then(async () => {
        const current = await readJob(issue);
        if (!current) throw new Error("Issue admission metadata is missing; operator inspection is required");
        const updated = update(current);
        await writeJob(issue, updated);
        return updated;
      });
      metadataQueue = result.then(() => undefined, () => undefined);
      return result;
    };

    const readJob = async (issue: Issue, session = describe(issue)): Promise<Job | undefined> => {
      const view = await session;
      const matches = view?.extensions.filter((item) => item.pluginId === "agent-crew" && item.namespace === NAMESPACE) ?? [];
      if (matches.length === 0) {
        if (!view || !config.coding) return undefined;
        const worktree = view.session.worktree;
        const workspace = isRecord(worktree) && worktree.repoRoot === config.coding.repositoryPath &&
          typeof worktree.branch === "string" && typeof view.session.sessionRoot === "string"
          ? { workspacePath: view.session.sessionRoot, workspaceBranch: worktree.branch } : {};
        return {
          ...issue,
          jobId: `unrecorded-${createHash("sha256").update(issueSessionKey(issue)).digest("hex").slice(0, 32)}`,
          sessionKey: issueSessionKey(issue), status: "needs-inspection", bootId: "unrecorded",
          updatedAt: new Date().toISOString(),
          ...workspace,
        };
      }
      const value = matches[0]?.value;
      if (matches.length !== 1 || value === undefined) {
        throw new Error("Invalid issue admission metadata; operator inspection required");
      }
      if (!isJob(value) || value.repository !== issue.repository || value.number !== issue.number ||
          value.sessionKey !== issueSessionKey(issue)) {
        throw new Error("Invalid issue admission metadata; operator inspection required");
      }
      const job = value;
      if (job.repository !== issue.repository || job.number !== issue.number ||
          job.sessionKey !== issueSessionKey(issue) || typeof job.jobId !== "string" ||
          typeof job.bootId !== "string" || !(LOCKED.has(job.status) || job.status === "retry-approved")) {
        throw new Error("Invalid issue admission metadata; operator inspection required");
      }
      if (job.issueUpdate !== undefined && (!job.issueUpdate ||
          !["writing", "needs-inspection", "retry-approved", "confirmed", "abandoned"].includes(job.issueUpdate.status) ||
          typeof job.issueUpdate.operationId !== "string" || typeof job.issueUpdate.bodyHash !== "string" ||
          typeof job.issueUpdate.updatedAt !== "string")) {
        throw new Error("Invalid issue update metadata; operator inspection required");
      }
      const pushOperations = job.publication?.pushOperations;
      if (pushOperations !== undefined && (
          pushOperations.length === 0 ||
          pushOperations.some((operation) => operation.repository !== job.repository ||
            operation.ref !== `refs/heads/${job.workspaceBranch}` ||
            job.codingDelivery?.status !== "ready" ||
            operation.headCommit !== job.codingDelivery.headCommit))) {
        throw new Error("Invalid publication metadata; operator inspection required");
      }
      const prOperations = job.publication?.prOperations;
      if (prOperations !== undefined && (
          pushOperations === undefined ||
          prOperations.some((operation) =>
            operation.repository !== job.repository ||
            operation.issueNumber !== job.number ||
            operation.headRef !== job.workspaceBranch ||
            job.codingDelivery?.status !== "ready" ||
            operation.headCommit !== job.codingDelivery.headCommit ||
            operation.pullRequest !== undefined && (
              operation.pullRequest.repository !== job.repository ||
              operation.pullRequest.headRef !== operation.headRef ||
              operation.pullRequest.headCommit !== operation.headCommit ||
              operation.pullRequest.baseRef !== "main" ||
              operation.pullRequest.state !== "open" ||
              !operation.pullRequest.draft || operation.pullRequest.merged ||
              !pullRequestUrlMatches(
                operation.pullRequest.url,
                operation.repository,
                operation.pullRequest.number,
              ) ||
              createHash("sha256").update(operation.pullRequest.title).digest("hex") !== operation.titleHash ||
              !new RegExp(`(?:^|\\n)Fixes #${String(operation.issueNumber)}(?:\\s|$)`)
                .test(operation.pullRequest.body ?? "")
            )))) {
        throw new Error("Invalid pull request publication metadata; operator inspection required");
      }
      // Read-only normalization avoids a status request racing an operator reset.
      const currentPush = pushOperations?.at(-1);
      const currentPr = prOperations?.at(-1);
      return {
        ...job,
        ...(job.status === "starting" && (job.bootId !== bootId || (job.jobId !== startingJobId && !admittingSessions.has(job.sessionKey)))
          ? { status: "needs-inspection" as const } : {}),
        ...(job.issueUpdate?.status === "writing" && !activeIssueUpdates.has(job.issueUpdate.operationId)
          ? { issueUpdate: { ...job.issueUpdate, status: "needs-inspection" as const } }
          : {}),
        ...(currentPush?.status === "writing" && !activePublicationPushes.has(currentPush.operationId)
          ? {
            publication: {
              pushOperations: [
                ...pushOperations!.slice(0, -1),
                {
                  ...currentPush,
                  status: "needs-inspection" as const,
                  reason: "Push was unfinished when the Gateway stopped; inspect the remote branch.",
                  updatedAt: new Date().toISOString(),
                },
              ],
              ...(prOperations !== undefined ? { prOperations } : {}),
            },
          }
          : {}),
        ...(currentPr?.status === "writing" && !activePublicationPrs.has(currentPr.operationId)
          ? {
            publication: {
              pushOperations: pushOperations!,
              prOperations: [
                ...prOperations!.slice(0, -1),
                {
                  ...currentPr,
                  status: "needs-inspection" as const,
                  reason: "Pull request creation was unfinished when the Gateway stopped; inspect GitHub.",
                  updatedAt: new Date().toISOString(),
                },
              ],
            },
          }
          : {}),
      };
    };
    const publicationAcceptance = (job: Job): PublicationAcceptance => {
      if (job.status !== "completed") {
        throw new Error("Coding job must be completed before publication.");
      }
      if (job.codingRunStatus !== "ok") {
        throw new Error("Coding run status must be ok before publication.");
      }
      if (!job.codingDelivery || job.codingDelivery.status !== "ready") {
        throw new Error("Retained coding delivery is not ready for publication.");
      }
      if (job.codingDelivery.validation.status !== "ok") {
        throw new Error("Retained coding validation must be ok before publication.");
      }
      if (!job.workspacePath || !job.workspaceBranch || !job.baseCommit || !job.codingRunId) {
        throw new Error("Retained task binding is incomplete for publication.");
      }
      if (job.workspaceBranch !== `openclaw/agent-crew-issue-${job.number}` ||
          !config.coding || !config.github ||
          job.repository !== config.github.repository ||
          job.connection?.agentId !== config.coding.agentId ||
          job.connection.repositoryPath !== config.coding.repositoryPath) {
        throw new Error("Publication task binding no longer matches the active repository connection.");
      }
      return {
        repository: job.repository,
        issueNumber: job.number,
        jobId: job.jobId,
        sessionKey: job.sessionKey,
        codingRunId: job.codingRunId,
        workspacePath: job.workspacePath,
        workspaceBranch: job.workspaceBranch,
        baseCommit: job.baseCommit,
        headCommit: job.codingDelivery.headCommit,
        validation: job.codingDelivery.validation,
      };
    };
    const latestPublicationPush = (job: Job): PublicationPushOperation | undefined =>
      job.publication?.pushOperations.at(-1);
    const latestPublicationPr = (job: Job): PublicationPrOperation | undefined =>
      job.publication?.prOperations?.at(-1);
    const updatePublicationPush = async (
      issue: Issue,
      operation: PublicationPushOperation,
    ): Promise<Job> => patchJob(issue, (current) => {
      const operations = current.publication?.pushOperations ?? [];
      const existing = operations.findIndex((candidate) => candidate.operationId === operation.operationId);
      const pushOperations = existing < 0
        ? [...operations, operation]
        : operations.map((candidate) => candidate.operationId === operation.operationId ? operation : candidate);
      if (pushOperations.length > 100) throw new Error("Publication operation history requires inspection.");
      const prOperations = current.publication?.prOperations;
      return {
        ...current,
        publication: { pushOperations, ...(prOperations !== undefined ? { prOperations } : {}) },
        updatedAt: new Date().toISOString(),
      };
    });
    const updatePublicationPr = async (
      issue: Issue,
      operation: PublicationPrOperation,
    ): Promise<Job> => patchJob(issue, (current) => {
      const pushOperations = current.publication?.pushOperations;
      if (!pushOperations || latestPublicationPush(current)?.status !== "confirmed") {
        throw new Error("Pull request publication requires a confirmed task branch push.");
      }
      const operations = current.publication?.prOperations ?? [];
      const existing = operations.findIndex((candidate) => candidate.operationId === operation.operationId);
      const prOperations = existing < 0
        ? [...operations, operation]
        : operations.map((candidate) => candidate.operationId === operation.operationId ? operation : candidate);
      if (prOperations.length > 100) throw new Error("Pull request operation history requires inspection.");
      return {
        ...current,
        publication: { pushOperations, prOperations },
        updatedAt: new Date().toISOString(),
      };
    });
    const ensurePublicationPr = async (
      issue: Issue,
      accepted: PublicationAcceptance,
      job: Job,
      assertCurrent: () => void,
    ): Promise<PublicationPrOperation> => {
      const confirmedPush = latestPublicationPush(job);
      if (!confirmedPush || confirmedPush.status !== "confirmed") {
        throw new Error("Pull request publication requires a confirmed task branch push.");
      }
      const previous = latestPublicationPr(job);
      if (previous?.status === "writing") {
        if (activePublicationPrs.has(previous.operationId)) {
          throw new Error("Draft pull request creation is already in progress.");
        }
        const inspection: PublicationPrOperation = {
          ...previous,
          status: "needs-inspection",
          reason: "Pull request creation was unfinished when the Gateway stopped; inspect GitHub.",
          updatedAt: new Date().toISOString(),
        };
        await updatePublicationPr(issue, inspection);
        return inspection;
      }
      if (previous?.status === "confirmed") {
        const operation = previous;
        try {
          assertCurrent();
          const assignedIssue = await issueProvider.readIssue(issue.repository, issue.number);
          assertCurrent();
          if (assignedIssue.number !== issue.number || assignedIssue.repository !== issue.repository ||
              assignedIssue.state !== "open" ||
              createHash("sha256").update(assignedIssue.title).digest("hex") !== operation.titleHash) {
            throw new GitHubPullRequestError(
              "GITHUB_PULL_REQUEST_MISMATCH",
              "Retained pull request identity no longer matches the assigned issue.",
            );
          }
          const existing = await pullRequestProvider.findExisting({
            repository: accepted.repository,
            issueNumber: issue.number,
            issueTitle: assignedIssue.title,
            headRef: accepted.workspaceBranch,
            headCommit: accepted.headCommit,
            baseRef: "main",
          });
          if (!existing) {
            throw new GitHubPullRequestError(
              "GITHUB_PULL_REQUEST_MISMATCH",
              "The confirmed pull request could not be found.",
            );
          }
          const confirmed: PublicationPrOperation = {
            ...operation,
            pullRequest: existing,
            updatedAt: new Date().toISOString(),
          };
          await updatePublicationPr(issue, confirmed);
          return confirmed;
        } catch {
          const inspection: PublicationPrOperation = {
            ...operation,
            status: "needs-inspection",
            reason: "The retained pull request no longer has a confirmed remote identity; inspect before retrying.",
            updatedAt: new Date().toISOString(),
          };
          delete inspection.pullRequest;
          await updatePublicationPr(issue, inspection);
          return inspection;
        }
      }
      if (previous && previous.status !== "retry-approved") return previous;

      assertCurrent();
      const assignedIssue = await issueProvider.readIssue(issue.repository, issue.number);
      assertCurrent();
      if (assignedIssue.number !== issue.number || assignedIssue.repository !== issue.repository) {
        throw new Error("Assigned issue identity changed during pull request publication.");
      }
      if (assignedIssue.state !== "open") {
        throw new Error("Assigned issue is no longer open; inspect before creating a pull request.");
      }
      const validationSummary = accepted.validation.summary ??
        accepted.validation.checks.map((check) =>
          `${check.command}: ${check.outcome}${check.exitCode === undefined ? "" : ` (exit ${String(check.exitCode)})`}`)
          .join("\n");
      const body = [
        "## Coding summary",
        boundedPublicationSummary(job.codingSummary),
        "## Validation",
        boundedPublicationSummary(validationSummary),
        `Fixes #${String(issue.number)}`,
      ].join("\n\n");
      const operation: PublicationPrOperation = {
        operationId: randomUUID(),
        status: "needs-inspection",
        repository: accepted.repository,
        issueNumber: issue.number,
        baseRef: "main",
        headRef: accepted.workspaceBranch,
        headCommit: accepted.headCommit,
        titleHash: createHash("sha256").update(assignedIssue.title).digest("hex"),
        bodyHash: createHash("sha256").update(body).digest("hex"),
        updatedAt: new Date().toISOString(),
      };
      await updatePublicationPr(issue, operation);
      assertCurrent();
      let existing: GitHubPullRequest | undefined;
      try {
        existing = await pullRequestProvider.findExisting({
          repository: accepted.repository,
          issueNumber: issue.number,
          issueTitle: assignedIssue.title,
          headRef: accepted.workspaceBranch,
          headCommit: accepted.headCommit,
          baseRef: "main",
        });
      } catch (error) {
        const failed = {
          ...operation,
          status: error instanceof GitHubPullRequestError &&
            error.code === "GITHUB_CREDENTIAL_UNAVAILABLE" ? "failed" as const : "needs-inspection" as const,
          reason: error instanceof GitHubPullRequestError && error.code === "GITHUB_CREDENTIAL_UNAVAILABLE"
            ? "GitHub pull request credentials were unavailable."
            : "Existing pull requests could not be proven absent or matching; inspect before creating one.",
          updatedAt: new Date().toISOString(),
        };
        await updatePublicationPr(issue, failed);
        return failed;
      }
      if (existing) {
        const confirmed: PublicationPrOperation = {
          ...operation,
          status: "confirmed",
          pullRequest: existing,
          updatedAt: new Date().toISOString(),
        };
        await updatePublicationPr(issue, confirmed);
        return confirmed;
      }

      const writing: PublicationPrOperation = {
        ...operation,
        status: "writing",
        updatedAt: new Date().toISOString(),
      };
      activePublicationPrs.add(writing.operationId);
      try {
        await updatePublicationPr(issue, writing);
        assertCurrent();
        let created: GitHubPullRequest;
        try {
          created = await pullRequestProvider.create({
            repository: accepted.repository,
            issueNumber: issue.number,
            issueTitle: assignedIssue.title,
            headRef: accepted.workspaceBranch,
            headCommit: accepted.headCommit,
            baseRef: "main",
            body,
            beforeDispatch: assertCurrent,
          });
        } catch (error) {
          const rejected = error instanceof GitHubPullRequestError &&
            error.code === "GITHUB_PULL_REQUEST_CREATE_REJECTED";
          const stopped: PublicationPrOperation = {
            ...writing,
            status: rejected ? "failed" : "needs-inspection",
            reason: rejected
              ? "GitHub definitively rejected draft pull request creation."
              : "Draft pull request creation outcome is uncertain; inspect GitHub before retrying.",
            updatedAt: new Date().toISOString(),
          };
          await updatePublicationPr(issue, stopped);
          return stopped;
        }
        assertCurrent();
        const confirmed: PublicationPrOperation = {
          ...writing,
          status: "confirmed",
          pullRequest: created,
          updatedAt: new Date().toISOString(),
        };
        await updatePublicationPr(issue, confirmed);
        return confirmed;
      } finally {
        activePublicationPrs.delete(writing.operationId);
      }
    };

    const assertNoActiveCodingTasks = async (approvedRetryJobId?: string, resuming = false): Promise<void> => {
      let approvedRetryFound = false;
      for (const row of await listCodingSessions()) {
        if (row.runState !== "idle") {
          throw new Error("An Agent Crew coding run is active or its stopped state cannot be confirmed.");
        }
        const described: unknown = await call("sessions.describe", { key: row.sessionKey });
        if (!isRecord(described) || !isRecord(described.session)) {
          throw new Error("A coding session could not be inspected; repository checkout is blocked.");
        }
        const extensions = described.session.pluginExtensions;
        if (!Array.isArray(extensions)) throw new Error("Coding task state is unavailable; repository checkout is blocked.");
        const entries: unknown[] = extensions;
        const matches = entries.filter((item) => isRecord(item) &&
          item.pluginId === "agent-crew" && item.namespace === NAMESPACE);
        const match = matches[0];
        const jobValue = isRecord(match) ? match.value : undefined;
        if (matches.length !== 1 || !isJob(jobValue)) {
          throw new Error("Coding task state is uncertain; repository checkout is blocked.");
        }
        const job = jobValue;
        const approvedRetry = (job.status === "retry-approved" || (resuming && job.status === "waiting")) && job.jobId === approvedRetryJobId;
        const publicationPush = latestPublicationPush(job);
        const publicationPr = latestPublicationPr(job);
        if (approvedRetry) approvedRetryFound = true;
        const blockingStatuses = resuming ? ["starting", "active", "needs-inspection", "retry-approved"]
          : ["starting", "active", "waiting", "needs-inspection", "retry-approved"];
        if ((!approvedRetry && blockingStatuses.includes(job.status)) ||
            (job.issueUpdate !== undefined && ["writing", "needs-inspection", "retry-approved", "abandoned"].includes(job.issueUpdate.status)) ||
            (publicationPush !== undefined && ["writing", "needs-inspection", "retry-approved", "abandoned"].includes(publicationPush.status)) ||
            (publicationPr !== undefined && ["writing", "needs-inspection", "retry-approved", "abandoned"].includes(publicationPr.status))) {
          throw new Error("An Agent Crew coding task is active or uncertain; repository checkout is blocked.");
        }
      }
      if (approvedRetryJobId !== undefined && !approvedRetryFound) {
        throw new Error("Approved retry is missing from the task inventory; inspect before resuming.");
      }
    };

    const baseJob = (issue: Issue): Job => ({
      ...issue,
      jobId: randomUUID(),
      sessionKey: issueSessionKey(issue),
      status: "starting",
      bootId,
      updatedAt: new Date().toISOString(),
      ...(config.coding ? { activeMs: 0, taskTokenUsage: { status: "reported", total: 0 },
        ...(config.coding.tokenBudget !== undefined ? { tokenBudget: config.coding.tokenBudget } : {}), connection: { agentId: config.coding.agentId, repositoryPath: config.coding.repositoryPath } } : {}),
    });

    const taskSlackThread = async (issue: Issue, job: Job): Promise<SlackTaskThread | undefined> => {
      const setting = config.slack?.coding;
      if (!setting) {
        if (job.slackThread) throw new Error("Task Slack configuration changed; inspect before continuing.");
        return undefined;
      }
      if (setting.agentId !== config.coding?.agentId || (job.slackThread &&
          (job.slackThread.agentId !== setting.agentId || job.slackThread.channelId !== setting.channelId ||
            JSON.stringify(job.slackThread.userIds) !== JSON.stringify(setting.userIds)))) {
        throw new Error("Task Slack binding changed; inspect before continuing.");
      }
      if (job.slackThread) {
        if (job.slackThread.status !== "ready") throw new Error("Task thread creation requires inspection.");
        return job.slackThread;
      }
      const creating: SlackTaskThread = { ...setting, userIds: [...setting.userIds], status: "creating" };
      await patchJob(issue, (current) => ({ ...current, slackThread: creating }));
      let threadTs: string;
      try {
        threadTs = await postTaskSlackMessage(setting.channelId, `Agent Crew task ${job.repository}#${job.number}`, undefined,
          (path) => readFile(path, "utf8"));
      } catch {
        await patchJob(issue, (current) => ({ ...current, slackThread: { ...creating, status: "failed" } }));
        throw new Error("Task Slack thread creation requires inspection.");
      }
      const ready: SlackTaskThread = { ...creating, status: "ready", threadTs };
      await patchJob(issue, (current) => ({ ...current, slackThread: ready }));
      return ready;
    };
    const updateSlackDelivery = async (issue: Issue, operationId: string,
      update: (delivery: SlackTaskDelivery) => SlackTaskDelivery): Promise<Job> => patchJob(issue, (current) => {
      const thread = current.slackThread;
      if (!thread) throw new Error("Task Slack thread is unavailable.");
      const deliveries = thread.deliveries ?? [];
      const index = deliveries.findIndex((delivery) => delivery.operationId === operationId);
      if (index < 0) throw new Error("Task Slack delivery operation is unavailable.");
      const next = [...deliveries];
      next[index] = update(deliveries[index]!);
      const operation = next[index];
      if (!operation) throw new Error("Task Slack delivery operation is unavailable.");
      const input = operation.kind === "input" && current.codingRunId
        ? { runId: current.codingRunId,
          status: operation.status === "sent" ? "sent" as const : operation.status === "failed" ? "failed" as const : "sending" as const,
          ...(operation.messageTs ? { messageTs: operation.messageTs } : {}) }
        : thread.input;
      return { ...current, slackThread: { ...thread, deliveries: next, ...(input ? { input } : {}) } };
    });
    const activeSlackDeliveries = new Map<string, Promise<Job>>();
    const deliverSlackOperation = async (issue: Issue, operationId: string): Promise<Job> => {
      const active = activeSlackDeliveries.get(operationId);
      if (active) return active;
      const attempt = (async () => {
        let job = await readJob(issue);
        for (;;) {
          const thread = job?.slackThread;
          const operation = thread?.deliveries?.find((delivery) => delivery.operationId === operationId);
          if (!job) throw new Error("Task Slack delivery job is unavailable.");
          if (!thread || !operation || operation.status === "sent" || operation.attempts >= 4) return job;
          const sending = await updateSlackDelivery(issue, operationId, (current) => ({
            ...current, attempts: current.attempts + 1, status: "sending",
          }));
          const pending = sending.slackThread?.deliveries?.find((delivery) => delivery.operationId === operationId);
          if (!pending) return sending;
          let messageTs: string;
          try {
            messageTs = await postTaskSlackMessage(pending.channelId, pending.text, pending.threadTs,
              (path) => readFile(path, "utf8"));
          } catch {
            job = await updateSlackDelivery(issue, operationId, (current) => ({
              ...current, status: current.attempts >= 4 ? "failed" : "pending",
            }));
            if (job.slackThread?.deliveries?.find((delivery) => delivery.operationId === operationId)?.status === "failed") return job;
            continue;
          }
          return updateSlackDelivery(issue, operationId, (current) => ({ ...current, status: "sent", messageTs }));
        }
      })();
      activeSlackDeliveries.set(operationId, attempt);
      try { return await attempt; }
      finally { activeSlackDeliveries.delete(operationId); }
    };
    const createSlackDelivery = async (issue: Issue, job: Job, kind: SlackTaskDelivery["kind"],
      phase: string, text: string): Promise<Job> => {
      const thread = job.slackThread;
      if (!thread || thread.status !== "ready" || !thread.threadTs) return job;
      const deliveries = thread.deliveries ?? [];
      const previous = kind === "progress" ? deliveries.find((delivery) => delivery.kind === kind && delivery.phase === phase) : undefined;
      if (previous) return job;
      if (deliveries.length >= 64) throw new Error("Task Slack delivery history is full; inspect before continuing.");
      const operation: SlackTaskDelivery = { operationId: randomUUID(), kind, phase,
        channelId: thread.channelId, threadTs: thread.threadTs, text, attempts: 0, status: "pending" };
      await patchJob(issue, (current) => ({ ...current,
        slackThread: { ...current.slackThread!, deliveries: [...(current.slackThread?.deliveries ?? []), operation] } }));
      return deliverSlackOperation(issue, operation.operationId);
    };
    const deliverInputRequest = async (issue: Issue, job: Job): Promise<Job> => {
      const thread = job.slackThread;
      if (!thread || thread.status !== "ready" || !job.inputRequest || !job.codingRunId) return job;
      const existing = thread.deliveries?.find((delivery) => delivery.kind === "input" && delivery.phase === job.codingRunId);
      if (existing) return job;
      return createSlackDelivery(issue, job, "input", job.codingRunId, job.inputRequest);
    };
    const reportSlackProgress = async (issue: Issue, job: Job, phase: string, text: string): Promise<Job> => {
      try { return await createSlackDelivery(issue, job, "progress", phase, text); }
      catch { return job; }
    };
    const stoppedCodingSession = async (
      job: Job,
      runId: string,
    ): Promise<string> => {
      const stopped: unknown = await call("sessions.describe", { key: job.sessionKey });
      const session = isRecord(stopped) ? stopped.session : undefined;
      if (!isRecord(session) || session.key !== job.sessionKey ||
          session.lastRunId !== runId || session.hasActiveRun !== false ||
          typeof session.sessionId !== "string" || !session.sessionId ||
          (Array.isArray(session.activeRunIds) && session.activeRunIds.length > 0) ||
          (job.codingSessionId !== undefined && job.codingSessionId !== session.sessionId)) {
        throw new Error("Coding run stopped state or native session binding could not be confirmed.");
      }
      return session.sessionId;
    };
    const runPublicationWorkflow = async (issue: Issue, job: Job): Promise<Job> => {
      if (!config.github || !config.coding || !job.codingSessionId ||
          job.status !== "completed" || job.codingRunStatus !== "ok" ||
          job.codingDelivery?.status !== "ready") return job;
      try {
        const response: unknown = await call("tools.invoke", {
          name: "lobster",
          args: {
            action: "run",
            pipeline: "workflows/publication-issue.lobster",
            cwd: ".",
            timeoutMs: 120_000,
            argsJson: JSON.stringify({
              sessionKey: job.sessionKey,
              agentId: config.coding.agentId,
            }),
          },
          sessionKey: "agent:main:main",
        });
        const details = isRecord(response) && isRecord(response.output) &&
          isRecord(response.output.details) ? response.output.details : undefined;
        const publication = Array.isArray(details?.output)
          ? details.output[details.output.length - 1] as unknown
          : undefined;
        if (!isRecord(response) || response.ok !== true || details?.ok !== true ||
            details.status !== "ok" || !isRecord(publication) ||
            !isPublicPublicationStatus(publication.status) ||
            publication.repository !== job.repository ||
            publication.issueNumber !== job.number ||
            publication.branch !== job.workspaceBranch ||
            publication.headCommit !== job.codingDelivery.headCommit ||
            !isRecord(publication.validation) ||
            publication.validation.status !== job.codingDelivery.validation.status ||
            (publication.status === "published" && (
              !isRecord(publication.pullRequest) ||
              !pullRequestUrlMatches(
                publication.pullRequest.url,
                job.repository,
                typeof publication.pullRequest.number === "number"
                  ? publication.pullRequest.number
                  : 0,
              ) ||
              publication.pullRequest.state !== "open" ||
              publication.pullRequest.draft !== true
            )) ||
            (publication.status !== "published" && publication.pullRequest !== undefined)) {
          throw new Error("Lobster publication result was invalid.");
        }
        return await readJob(issue) ?? job;
      } catch {
        api.logger.error(`Publication workflow requires inspection for ${issue.repository}#${issue.number}.`);
        return job;
      }
    };

    const dispatchIssue = (issue: Issue, operatorRetry = false, resume?: { expectedRunId: string; input: string; slackReply?: SlackTaskReply; onAdmitted?: () => void }): Promise<Job> => {
      const requestedEpoch = admissionEpoch;
      const admissionWasOpen = !setupApplying && pollingReady;
      pendingDispatches += 1;
      return serialize(async () => {
      if (setupApplying || activationPending || pollingInspectionRequired || requestedEpoch !== admissionEpoch) {
        throw new Error("Issue admission is paused while repository settings are being applied.");
      }
      if (initialConnectionCheckPending) throw new Error("Issue admission is paused while connection checks are pending.");
      if (config.github && config.coding && !await codingSlackRuntimeReady()) {
        throw new Error("Coding Slack settings or mounted credentials are not ready.");
      }
      const session = describe(issue);
      const existing = await readJob(issue, session);
      const approvedRetry = operatorRetry && existing?.status === "retry-approved";
      if (resume) {
        if (!existing || existing.status !== "waiting" || existing.codingRunId !== resume.expectedRunId ||
            !config.coding || !config.github || issue.repository !== config.github.repository ||
            existing.connection?.agentId !== config.coding.agentId || existing.connection.repositoryPath !== config.coding.repositoryPath ||
            existing.activeMs === undefined || existing.activeTimeUncertain === true) throw new Error("Waiting task binding or elapsed usage requires inspection.");
        if (resume.slackReply && (!existing.slackThread ||
            !authorizesSlackTaskReply(existing.slackThread, resume.slackReply, resume.expectedRunId))) {
          throw new Error("Slack reply no longer matches the authorized waiting question.");
        }
        const view = await session;
        if (!view || !existing.codingSessionId || view.session.sessionId !== existing.codingSessionId ||
            view.session.lastRunId !== resume.expectedRunId || view.session.hasActiveRun !== false ||
            (Array.isArray(view.session.activeRunIds) && view.session.activeRunIds.length > 0) ||
            (view.session.workspaceDir ?? view.session.sessionRoot) !== existing.workspacePath) {
          throw new Error("Native session changed or stopped state is unknown; inspect before resuming.");
        }
        await assertNoActiveCodingTasks(existing.jobId, true);
      }
      if ((!admissionWasOpen || !pollingReady) && !approvedRetry && !resume) {
        throw new Error("Issue admission is paused while repository settings are being applied.");
      }
      if (approvedRetry && config.coding) {
        if (existing.activeTimeUncertain === true) throw new Error("Interrupted active time is unknown; inspect usage before retrying.");
        await assertNoActiveCodingTasks(existing.jobId);
      }
      if (existing && LOCKED.has(existing.status) && !resume) {
        return existing.status === "completed"
          ? runPublicationWorkflow(issue, existing)
          : existing;
      }
      let workspace: { path: string; branch: string } | undefined;
      let baseCommit = existing?.baseCommit;
      if ((await session) === null) {
        if (config.coding) {
          if (!config.github) throw new Error("Coding requires a configured GitHub repository.");
          const branch = `openclaw/agent-crew-issue-${issue.number}`;
          const token = config.github.appId !== undefined
            ? await githubApp.installationTokenForRepository(config.github.appId, config.github.installationId, issue.repository)
            : (await readFile("/run/secrets/agent-crew-github-installation-token", "utf8")).trim();
          baseCommit = await prepareTaskBase({
            repository: issue.repository, repositoryPath: config.coding.repositoryPath, branch, token,
          });
          const created: unknown = await call("sessions.create", {
            key: issueSessionKey(issue),
            cwd: config.coding.repositoryPath,
            worktree: true,
            worktreeName: `agent-crew-issue-${issue.number}`,
            worktreeBaseRef: baseCommit,
          });
          let worktree = isRecord(created) && isRecord(created.worktree) ? created.worktree : undefined;
          if (!worktree) {
            const described: unknown = await call("sessions.describe", { key: issueSessionKey(issue) });
            const sessionValue = isRecord(described) && isRecord(described.session) ? described.session : undefined;
            worktree = sessionValue && isRecord(sessionValue.worktree)
              ? { ...sessionValue.worktree, path: sessionValue.sessionRoot } : undefined;
          }
          if (!worktree || typeof worktree.path !== "string" || typeof worktree.branch !== "string") {
            throw new Error("Coding workspace was not created; operator inspection is required");
          }
          if (worktree.branch !== branch) throw new Error("Created worktree branch differs from the assigned branch.");
          workspace = { path: worktree.path, branch: worktree.branch };
          await verifyTaskWorkspace({
            repositoryPath: config.coding.repositoryPath, workspacePath: workspace.path,
            branch, baseCommit, newlyCreated: true,
          });
        } else {
          await call("sessions.create", { key: issueSessionKey(issue) });
        }
      } else if (config.coding) {
        if (existing?.workspacePath && existing.workspaceBranch && baseCommit) {
          if (existing.workspaceBranch !== `openclaw/agent-crew-issue-${issue.number}`) {
            throw new Error("Recorded task branch differs from the assigned issue; operator inspection is required.");
          }
          workspace = { path: existing.workspacePath, branch: existing.workspaceBranch };
          await verifyTaskWorkspace({
            repositoryPath: config.coding.repositoryPath, workspacePath: workspace.path,
            branch: workspace.branch, baseCommit, newlyCreated: false,
          });
        } else {
          throw new Error("Coding session lacks a recorded workspace or base commit; operator inspection is required");
        }
      }
      const priorUsage: CodingUsage = existing ? normalizeCodingUsage(existing.taskTokenUsage) : { status: "reported", total: 0 };
      const tokenBudget = existing ? existing.tokenBudget : config.coding?.tokenBudget;
      if (config.coding && existing && (tokenBudget !== config.coding.tokenBudget ||
          (tokenBudget !== undefined && (priorUsage.status === "unknown" || priorUsage.total >= tokenBudget)))) {
        return patchJob(issue, current => ({ ...current, status: "needs-inspection", error: "Task token budget reached, changed or usage unknown.", updatedAt: new Date().toISOString() }));
      }
      const usedMs = existing?.activeMs ?? 0;
      const remainingSeconds = Math.floor((TASK_ACTIVE_LIMIT_MS - usedMs) / 1000);
      if (config.coding && remainingSeconds < 1) {
        if (!existing) throw new Error("Task active-time budget is exhausted.");
        return patchJob(issue, (current) => ({ ...current, status: "needs-inspection", error: "Task active-time limit reached", updatedAt: new Date().toISOString() }));
      }
      let job: Job;
      admittingSessions.add(issueSessionKey(issue));
      try {
        job = existing
          ? await patchJob(issue, (current) => ({
            ...baseJob(issue),
            ...(resume ? { jobId: current.jobId, codingSessionId: current.codingSessionId } : {}),
            ...(config.coding ? { activeMs: usedMs, activeTimeUncertain: true, taskTokenUsage: { status: "unknown" },
              ...(tokenBudget !== undefined ? { tokenBudget } : {}) } : {}),
            ...(workspace && baseCommit ? { workspacePath: workspace.path, workspaceBranch: workspace.branch, baseCommit } : {}),
            ...(current.slackThread ? { slackThread: { ...current.slackThread,
              ...(resume?.slackReply ? { acceptedReplyTs: resume.slackReply.messageTs } : {}) } } : {}),
            ...(current.decision ? { decision: current.decision } : {}),
            ...(current.issueUpdate ? { issueUpdate: current.issueUpdate } : {}),
          }))
          : { ...baseJob(issue), ...(workspace && baseCommit ? { workspacePath: workspace.path, workspaceBranch: workspace.branch, baseCommit } : {}) };
        startingJobId = job.jobId;
        if (!existing) await writeJob(issue, config.coding ? { ...job, activeTimeUncertain: true, taskTokenUsage: { status: "unknown" } } : job);
      } catch (error) {
        startingJobId = undefined;
        throw error;
      } finally {
        admittingSessions.delete(issueSessionKey(issue));
      }
      resume?.onAdmitted?.();
      let turnStartedAt: number | undefined;
      let activeMs = usedMs;
      let turnSubmitted = false;
      try {
        let workflowArgs: string | undefined;
        let pipeline = "workflows/synthetic-issue.lobster";
        if (config.github && config.coding) {
          const assignedIssue = await issueProvider.readIssue(issue.repository, issue.number);
          if (assignedIssue.state !== "open" || !assignedIssue.labels.includes("ready for agent")) {
            throw new Error("Assigned issue is no longer ready for coding");
          }
          const slackThread = await taskSlackThread(issue, job);
          if (slackThread) job = { ...job, slackThread };
          job = await reportSlackProgress(issue, job, "coding-started", "Coding started.");
          workflowArgs = JSON.stringify({
            sessionKey: job.sessionKey,
            agentId: config.coding.agentId,
            workspacePath: job.workspacePath ?? "",
            workspaceBranch: job.workspaceBranch ?? "",
            prompt: codingPrompt({
              repository: job.repository, number: job.number,
              workspacePath: job.workspacePath ?? "", branch: job.workspaceBranch ?? "",
              title: assignedIssue.title, body: assignedIssue.body,
              ...(resume ? { humanInput: resume.input } : {}),
            }),
            timeoutSeconds: String(remainingSeconds),
          });
          pipeline = "workflows/coding-issue.lobster";
        }
        turnStartedAt = performance.now();
        turnSubmitted = true;
        const response: unknown = await call("tools.invoke", {
          name: "lobster",
          args: {
            action: "run",
            pipeline,
            cwd: ".",
            timeoutMs: remainingSeconds * 1000,
            ...(workflowArgs ? { argsJson: workflowArgs } : {}),
          },
          sessionKey: "agent:main:main",
        });
        activeMs += Math.ceil(performance.now() - turnStartedAt);
        turnStartedAt = undefined;
        if (!Number.isSafeInteger(activeMs) || activeMs < usedMs || activeMs >= TASK_ACTIVE_LIMIT_MS) throw new Error("Task active-time limit reached or unknown.");
        const output = isRecord(response) && isRecord(response.output) ? response.output : undefined;
        const workflow = output && isRecord(output.details) ? output.details : undefined;
        const workflowStatus = workflow?.status;
        const continuationValue = workflowStatus === "needs_approval"
          ? workflow?.requiresApproval
          : workflowStatus === "needs_input" ? workflow?.requiresInput : undefined;
        const continuation = isRecord(continuationValue) ? continuationValue : undefined;
        if (!isRecord(response) || response.ok !== true || workflow?.ok !== true ||
            !isWorkflowStatus(workflowStatus) ||
            ((workflowStatus === "needs_approval" || workflowStatus === "needs_input") &&
              (typeof continuation?.resumeToken !== "string" || !continuation.resumeToken))) {
          throw new Error("Lobster did not return a recognized successful response; inspect the Gateway workflow logs");
        }
        if (config.coding) {
          job = await reportSlackProgress(issue, job, "coding-workflow-returned",
            "The coding workflow returned; the Controller is processing its result.");
        }
        const resultValue: unknown = Array.isArray(workflow.output)
          ? workflow.output[workflow.output.length - 1] as unknown
          : undefined;
        let taskTokenUsage: CodingUsage = { status: "unknown" };
        let tokenBlocked = false;
        let codingResult: Record<string, unknown> | undefined;
        let codingDelivery: CodingDelivery | undefined;
        let inputRequest: string | undefined;
        let codingSessionId: string | undefined;
        if (config.coding) {
          if (!isRecord(resultValue)) {
            throw new Error("Coding result was missing; operator inspection is required");
          }
          if (typeof resultValue.runId !== "string" || !resultValue.runId ||
              typeof resultValue.status !== "string" || !resultValue.status ||
              typeof resultValue.text !== "string" || resultValue.text.length > 16_000 ||
              resultValue.workspacePath !== job.workspacePath ||
              resultValue.workspaceBranch !== job.workspaceBranch) {
            throw new Error("Coding result was invalid; operator inspection is required");
          }
          codingResult = resultValue;
          taskTokenUsage = addCodingUsage(priorUsage, normalizeCodingUsage(resultValue.usage));
          tokenBlocked = tokenBudget !== undefined && (taskTokenUsage.status === "unknown" || taskTokenUsage.total >= tokenBudget);
          if (workflowStatus === "ok" && !tokenBlocked) {
            codingSessionId = await stoppedCodingSession(job, resultValue.runId);
          }
          if (resultValue.requestInput !== undefined && !tokenBlocked) {
            if (typeof resultValue.requestInput !== "string" || !resultValue.requestInput.trim() ||
                resultValue.requestInput.length > 4_000 || workflowStatus !== "ok" || codingResult.status !== "ok") {
              throw new Error("Coding input request is invalid or the turn did not finish successfully.");
            }
            inputRequest = resultValue.requestInput.trim();
          }
          if (workflowStatus === "ok" && inputRequest === undefined && !tokenBlocked) {
            const validation = normalizeCodingValidation(resultValue.validation);
            codingDelivery = {
              status: "needs-inspection", validation,
              reason: codingResult.status !== "ok" ? "coding-failed"
                : validation.status === "failed" ? "validation-failed"
                  : validation.status === "unknown" ? "validation-unknown" : "worktree-unverified",
            };
            if (codingResult.status === "ok" && validation.status === "ok" &&
                job.workspacePath && job.workspaceBranch && job.baseCommit) {
              try {
                const headCommit = await commitTaskDelivery({
                  repositoryPath: config.coding.repositoryPath, workspacePath: job.workspacePath,
                  branch: job.workspaceBranch, baseCommit: job.baseCommit, issueNumber: job.number,
                });
                codingDelivery = { status: "ready", validation, headCommit };
              } catch {
                // Keep the run and validation evidence, but never mark an unverified delivery ready.
              }
            }
            job = await reportSlackProgress(issue, job, "validation-result",
              `Validation result: ${validation.status}.`);
          }
        }
        const completed = await patchJob(issue, (current) => {
          const next = { ...current };
          delete next.inputRequest;
          delete next.codingUsage;
          delete next.codingDelivery;
          delete next.workflowRef;
          delete next.error;
          return {
            ...next,
            status: tokenBlocked ? "needs-inspection" : inputRequest !== undefined ? "waiting" : workflowStatus === "ok" && (!config.coding || codingDelivery?.status === "ready")
              ? "completed" : workflowStatus === "cancelled" || (config.coding && codingResult?.status !== "ok")
                || codingDelivery?.status === "needs-inspection"
                ? "needs-inspection" : "active",
            workflowStatus,
            ...(config.coding ? { activeMs, activeTimeUncertain: false } : {}),
            ...(inputRequest !== undefined ? { inputRequest } : {}),
            ...(codingSessionId !== undefined ? { codingSessionId } : {}),
            ...(codingResult && typeof codingResult.runId === "string" ? { codingRunId: codingResult.runId } : {}),
            ...(codingResult && typeof codingResult.status === "string" ? { codingRunStatus: codingResult.status } : {}),
            ...(config.coding ? { codingUsage: normalizeCodingUsage(codingResult?.usage), taskTokenUsage } : {}),
            ...(tokenBlocked ? { error: "Task token budget reached or usage unknown." } : {}),
            ...(codingResult && typeof codingResult.text === "string" ? { codingSummary: codingResult.text } : {}),
            ...(codingDelivery ? { codingDelivery } : {}),
            ...(typeof continuation?.resumeToken === "string" ? { workflowRef: continuation.resumeToken } : {}),
            updatedAt: new Date().toISOString(),
          };
        });
        let retained = completed;
        if (retained.status === "waiting") {
          retained = await reportSlackProgress(issue, retained, "waiting", "The task is waiting for your input.");
          retained = await deliverInputRequest(issue, retained);
        } else if (retained.status === "completed") {
          retained = await runPublicationWorkflow(issue, retained);
          const publication = publicPublicationResult(retained);
          const publicationMessage = publication?.status === "published" && publication.pullRequest
            ? `Issue ${issue.repository}#${issue.number} completed. Draft PR: ${publication.pullRequest.url}`
            : `Issue ${issue.repository}#${issue.number} completed; publication status: ${publication?.status ?? "needs-inspection"}.`;
          retained = await reportSlackProgress(issue, retained,
            `publication-${publication?.status ?? "needs-inspection"}`, publicationMessage);
        } else if (retained.status === "needs-inspection") {
          retained = await reportSlackProgress(issue, retained, "needs-inspection",
            "The task requires operator inspection; check Agent Crew status for details.");
        }
        return retained;
      } catch {
        const retained = await readJob(issue);
        if (retained?.status === "waiting") return retained;
        if (turnStartedAt !== undefined) activeMs += Math.ceil(performance.now() - turnStartedAt);
        const uncertain = await patchJob(issue, (current) => ({
          ...current,
          status: "needs-inspection",
          ...(Number.isSafeInteger(activeMs) && activeMs >= usedMs && config.coding ? { activeMs, activeTimeUncertain: turnSubmitted } : {}),
          error: "Workflow outcome requires inspection",
          updatedAt: new Date().toISOString(),
        }));
        return await reportSlackProgress(issue, uncertain, "needs-inspection",
          "The task requires operator inspection; check Agent Crew status for details.");
      } finally {
        startingJobId = undefined;
      }
      }).finally(() => { pendingDispatches -= 1; });
    };

    const statusTool = {
      name: "agent_crew_status",
      label: "Agent Crew status",
      description: "Read synthetic Agent Crew issue workflow status",
      parameters: Type.Object({
        repository: Type.String(),
        issueNumber: Type.Integer({ minimum: 1 }),
      }, { additionalProperties: false }),
      outputSchema: Type.Object({ status: Type.String(), job: Type.Optional(Type.Unknown()) }, { additionalProperties: false }),
      async execute(_id: string, params: { repository: string; issueNumber: number }) {
        const issue = parseIssue(params.repository, params.issueNumber);
        const job = await readJob(issue);
        const details = { status: job?.status ?? "not-started", ...(job ? { job: publicJob(job) } : {}) };
        return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
      },
    };
    api.registerTool(statusTool);

    const designerCommandReply = (text: string) => ({ text, suppressReply: true });
    const sendDesignerIssueSearch = async (channelId: string, userId: string, query: string): Promise<string> => {
      if (!await validateDesignerSlack()) return "Designer Slack readiness checks failed; no issue was read.";
      if (!await validateDesignerAgent()) return "Designer agent must have all tools denied before issue search can run.";
      const results = await issueProvider.searchIssues(
        config.github!.repository,
        normalizeDesignerIssueSearch(query),
      );
      if (results.totalCount === 0) return "No matching issues were found in the configured repository.";
      if (results.totalCount > 10 || results.issues.length > 10) {
        return "More than 10 issues match. Narrow the search query and try again.";
      }
      const escapeSlack = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const blocks: DesignerSlackBlock[] = results.issues.flatMap((issue) => {
        const title = escapeSlack(issue.title);
        const labels = issue.labels.slice(0, 8).map(escapeSlack);
        const labelText = labels.length > 0 ? `\nLabels: ${labels.join(", ")}` : "";
        return [
          { type: "section", text: { type: "mrkdwn", text: `*<https://github.com/${issue.repository}/issues/${String(issue.number)}|#${String(issue.number)} ${title}>*${labelText}` } },
          { type: "actions", elements: [{ type: "button", action_id: "agent-crew", value: `start:${String(issue.number)}`, text: { type: "plain_text", text: "Grill this issue", emoji: true } }] },
        ];
      });
      await postDesignerSearchResults(channelId, userId,
        `Found ${String(results.totalCount)} issue${results.totalCount === 1 ? "" : "s"}. Choose one to start an independent grilling thread.`,
        blocks, (path) => readFile(path, "utf8"));
      return "Issue search results were sent ephemerally.";
    };
    api.registerCommand({
      name: "grill",
      description: "Start a Designer issue clarification thread",
      channels: ["slack"],
      acceptsArgs: true,
      requireAuth: true,
      handler: async (context) => {
        const channelId = parseSlackCommandChannel(context.channelId) ??
          parseSlackCommandChannel(context.from) ??
          parseSlackThreadRoute(context.sessionKey)?.channelId;
        const userId = normalizeSlackUserId(context.senderId);
        const setting = config.slack?.designer;
        if (!setting || !config.github || context.channel !== "slack" || context.isAuthorizedSender !== true || !channelId ||
            channelId !== setting.channelId || typeof userId !== "string" || !setting.userIds.includes(userId)) {
          return designerCommandReply("Designer intake is available only to configured users in its configured Slack channel.");
        }
        try {
          const command = parseDesignerCommand(context.args ?? "");
          if (command.kind === "status" || command.kind === "resume") {
            return designerCommandReply("Send /grill status or /grill resume <inspection-note> as a message in the bound Designer thread.");
          }
          if (command.kind === "restart") {
            return designerCommandReply("Send /grill restart as a message in the bound Designer thread.");
          }
          if (!await validateDesignerSlack()) {
            return designerCommandReply("Designer Slack readiness checks failed; no issue was read or conversation started.");
          }
          if (!await validateDesignerAgent()) return designerCommandReply("Designer agent must have all tools denied before intake can start.");
          if (command.kind === "issue") {
            const issue = await issueProvider.readIssue(config.github.repository, command.issueNumber);
            await startGrilling(issue, channelId, userId, context.accountId ?? "default");
            return designerCommandReply(`Started a new grilling thread for ${issue.repository}#${String(issue.number)}.`);
          }
          if (command.kind !== "search") return designerCommandReply("Unsupported Designer command.");
          const reply = await sendDesignerIssueSearch(channelId, userId, command.query);
          return designerCommandReply(reply);
        } catch (error) {
          return designerCommandReply(error instanceof Error ? error.message : "Designer intake could not start; inspect before retrying.");
        }
      },
    });

    const replacementThreadReply = async (binding: DesignerThreadBinding): Promise<string> => {
      const threadTs = binding.replacementThreadTs;
      if (!threadTs) return "This Designer thread was superseded, but its replacement link is unavailable; contact a configured operator.";
      let permalink = binding.replacementPermalink;
      if (!permalink) {
        try {
          permalink = await getDesignerThreadPermalink(binding.channelId, threadTs, (path) => readFile(path, "utf8"));
          const current = await readDesignerThread(binding.channelId, binding.threadTs);
          if (current?.status === "superseded" && current.replacementThreadTs === threadTs) {
            await replaceDesignerThread({ ...current, replacementPermalink: permalink,
              updatedAt: new Date().toISOString() }, current);
          }
        } catch {
          // The replacement reference is durable; a later status request retries only link lookup.
        }
      }
      const replacement = await readDesignerThread(binding.channelId, threadTs);
      const inspection = replacement?.status === "needs-inspection"
        ? " The new thread needs operator inspection; Designer dispatch is not confirmed."
        : " Continue the requirements discussion there.";
      const target = permalink ? `<${permalink}|the new grilling thread>`
        : `the new grilling thread (${threadTs}); its link is temporarily unavailable. Use /grill status here to retry link lookup`;
      return `Designer status: superseded. Discussion moved to ${target}.${inspection}`;
    };
    api.registerInteractiveHandler({
      channel: "slack",
      namespace: "agent-crew",
      handler: async (value: unknown) => {
        if (!isRecord(value)) return { handled: true };
        const interaction = isRecord(value.interaction) ? value.interaction : undefined;
        const auth = isRecord(value.auth) ? value.auth : undefined;
        const payload = interaction?.payload;
        const userId = normalizeSlackUserId(value.senderId);
        const conversationId = value.conversationId;
        const channelMatch = typeof conversationId === "string" ? /(?:^|:)([CG][A-Z0-9]+)$/.exec(conversationId) : undefined;
        const settingForResponse = config.slack?.designer;
        const respond = async (text: string) => {
          if (!settingForResponse || typeof userId !== "string" || !settingForResponse.userIds.includes(userId) ||
              channelMatch?.[1] !== settingForResponse.channelId) return;
          if (typeof value.threadId === "string" && /^\d{1,20}\.\d{1,9}$/.test(value.threadId)) {
            await postDesignerThreadReply(channelMatch[1], value.threadId, text, (path) => readFile(path, "utf8"));
            return;
          }
          await postDesignerSearchResults(channelMatch[1], userId, text,
            [{ type: "section", text: { type: "plain_text", text, emoji: false } }], (path) => readFile(path, "utf8"));
        };
        const action = parseDesignerButton(payload);
        const selection = action?.kind === "start" ? action : undefined;
        const decision = action && action.kind !== "start" ? action : undefined;
        const issueNumber = selection?.issueNumber ?? Number.NaN;
        const setting = config.slack?.designer;
        if (!setting || !config.github || interaction?.kind !== "button" || (!selection && !decision) ||
            (selection && (!Number.isSafeInteger(issueNumber) || issueNumber < 1)) ||
            !isDesignerButtonAuthorized({ userId, isAuthorizedSender: auth?.isAuthorizedSender,
              channelId: channelMatch?.[1], configuredChannelId: setting.channelId, authorizedUserIds: setting.userIds })) {
          await respond("This issue selection is invalid or no longer authorized.");
          return { handled: true };
        }
        let claimedKey: string | undefined;
        try {
          if (!await validateDesignerSlack()) throw new Error("Designer Slack readiness checks failed; no conversation was started.");
          if (!await validateDesignerAgent()) throw new Error("Designer agent must have all tools denied before intake can start.");
          if (selection && typeof userId === "string") {
            const issue = await issueProvider.readIssue(config.github.repository, issueNumber);
            await startGrilling(issue, setting.channelId, userId, typeof value.accountId === "string" ? value.accountId : "default");
            await respond(`Started a new grilling thread for ${issue.repository}#${String(issue.number)}.`);
          } else if (decision && typeof value.threadId === "string") {
            const key = designerThreadKey(setting.channelId, value.threadId);
            if (claimedDesignerThreads.has(key)) throw new Error("Designer thread is busy; retry after its current operation settles.");
            claimedDesignerThreads.add(key);
            claimedKey = key;
            const binding = await readDesignerThread(setting.channelId, value.threadId);
            if (!binding) throw new Error("This Designer thread is no longer available.");
            if (binding.status === "writing") throw new Error("This proposal is already being processed; inspect the issue before retrying.");
            if (binding.status === "needs-inspection") throw new Error("This Designer thread requires operator inspection before retrying.");
            if (!isCurrentDesignerProposal(binding, decision.proposalId)) {
              throw new Error("This proposal is stale or no longer available.");
            }
            if (decision.kind === "continue") {
              api.logger.info(`[designer] proposal decision issue=${binding.repository}#${String(binding.issueNumber)} decision=continue thread=${binding.threadTs}`);
              const continued = { ...binding };
              delete continued.proposal;
              continued.updatedAt = new Date().toISOString();
              if (!await replaceDesignerThread(continued, binding)) throw new Error("Proposal changed; retry from the latest thread message.");
              try {
                await runDesignerTurn(continued, "The human chose Continue discussion. Continue grilling; do not write the issue. If requirements are settled, present a new complete proposal using the required proposal markers.", `continue:${decision.proposalId}`);
              } catch {
                await writeDesignerThread({ ...continued, status: "needs-inspection", updatedAt: new Date().toISOString() });
                throw new Error("Designer continuation outcome needs operator inspection.");
              }
              await respond("Continuing the discussion in this thread.");
            } else {
              api.logger.info(`[designer] proposal decision issue=${binding.repository}#${String(binding.issueNumber)} decision=confirm thread=${binding.threadTs}`);
              const observed = await designerThreads.observe(designerThreadKey(binding.channelId, binding.threadTs));
              if (!observed.value || observed.value.updatedAt !== binding.updatedAt) throw new Error("Proposal changed; review the latest version.");
              const writing = { ...binding, status: "writing" as const, updatedAt: new Date().toISOString() };
              const claim = await designerThreads.compareAndApply(designerThreadKey(binding.channelId, binding.threadTs), observed.comparison,
                { operation: "update", action: "set", value: writing }, { conditions: [] });
              if (claim.status === "conflict") throw new Error("This proposal is already being processed.");
              try {
                const current = await issueProvider.readIssue(binding.repository, binding.issueNumber);
                const currentHash = createHash("sha256").update(current.body ?? "").digest("hex");
                if (currentHash !== binding.issueBodyHash) {
                  api.logger.warn(`[designer] writeback stopped issue=${binding.repository}#${String(binding.issueNumber)} reason=issue_body_changed thread=${binding.threadTs}`);
                  const refreshed = { ...writing, status: "active" as const, issueBodyHash: currentHash, issueTitle: current.title };
                  delete refreshed.proposal;
                  refreshed.updatedAt = new Date().toISOString();
                  await writeDesignerThread(refreshed);
                  try {
                    await runDesignerTurn(refreshed, `The issue body changed since grilling began. Do not overwrite it. Here is the current issue; discuss changes and prepare a new complete proposal only after review:\n${JSON.stringify({ title: current.title, body: current.body })}`, `issue-changed:${randomUUID()}`);
                  } catch {
                    await writeDesignerThread({ ...refreshed, status: "needs-inspection", updatedAt: new Date().toISOString() });
                    throw new Error("Issue refresh outcome needs operator inspection.");
                  }
                  await respond("The issue changed during grilling. Its current body was returned to the discussion for review; the prior proposal was not written.");
                  return { handled: true };
                }
                const proposalBody = binding.proposal?.body;
                if (typeof proposalBody !== "string") throw new Error("Approved proposal body is unavailable.");
                const titleBeforeWrite = current.title;
                api.logger.info(`[designer] writeback started issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs}`);
                await issueProvider.updateIssueBody(binding.repository, binding.issueNumber, proposalBody);
                const readBack = await issueProvider.readIssue(binding.repository, binding.issueNumber);
                if (readBack.body !== proposalBody || readBack.title !== titleBeforeWrite) throw new Error("GitHub read-back did not match the approved issue update.");
                const confirmed = { ...writing, status: "confirmed" as const };
                delete confirmed.proposal;
                confirmed.updatedAt = new Date().toISOString();
                await writeDesignerThread(confirmed);
                api.logger.info(`[designer] writeback confirmed issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs}`);
                await postDesignerThreadReply(binding.channelId, binding.threadTs,
                  `Issue body updated and verified: <https://github.com/${binding.repository}/issues/${String(binding.issueNumber)}|${binding.repository}#${String(binding.issueNumber)}>. It is ready for human review; apply the ready-for-agent label separately to admit coding.`,
                  (path) => readFile(path, "utf8"));
                await respond("Issue body update was verified.");
              } catch (error) {
                await writeDesignerThread({ ...writing, status: "needs-inspection", updatedAt: new Date().toISOString() });
                api.logger.error(`[designer] writeback needs inspection issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs} error=${error instanceof Error ? error.name : "unknown"}`);
                throw error;
              }
            }
          } else {
            throw new Error("Button action is missing its Slack thread context.");
          }
        } catch (error) {
          api.logger.warn(`[designer] interaction failed issue=${config.github?.repository ?? "unknown"} issueNumber=${Number.isSafeInteger(issueNumber) ? String(issueNumber) : "unknown"} error=${error instanceof Error ? error.name : "unknown"}`);
          await respond(error instanceof Error ? error.message : "Designer intake could not start; inspect before retrying.");
        } finally {
          if (claimedKey) claimedDesignerThreads.delete(claimedKey);
        }
        return { handled: true };
      },
    });

    api.on("message_sending", async (event, context) => {
      if (context.channelId !== "slack" || typeof context.sessionKey !== "string" ||
          !isRecord(event) || typeof event.content !== "string") return;
      const route = parseSlackThreadRoute(context.sessionKey);
      if (!route?.threadTs || route.channelId !== config.slack?.designer?.channelId ||
          route.agentId !== config.slack.designer.agentId) return;
      const proposalBody = parseDesignerProposal(event.content);
      if (proposalBody === undefined) return;
      const binding = await readDesignerThread(route.channelId, route.threadTs);
      const firstRestartTurnInFlight = claimedDesignerThreads.has(designerThreadKey(route.channelId, route.threadTs));
      if (!binding || (binding.status !== "active" && !(binding.status === "needs-inspection" && firstRestartTurnInFlight)) ||
          binding.agentId !== config.slack?.designer?.agentId ||
          binding.repository !== config.github?.repository) {
        api.logger.warn(`[designer] proposal ignored thread=${route.threadTs} reason=unbound_or_inactive`);
        return;
      }
      const proposalId = randomUUID();
      const updated: DesignerThreadBinding = { ...binding, proposal: { proposalId, body: proposalBody,
        bodyHash: createHash("sha256").update(proposalBody).digest("hex") }, updatedAt: new Date().toISOString() };
      if (!await replaceDesignerThread(updated, binding)) {
        api.logger.warn(`[designer] proposal ignored issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs} reason=state_conflict`);
        return;
      }
      api.logger.info(`[designer] proposal saved issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs}`);
      await postDesignerProposal(binding.channelId, binding.threadTs, proposalId, proposalBody,
        (path) => readFile(path, "utf8"));
      return { cancel: true, cancelReason: "Designer proposal was delivered with an explicit approval control." };
    });

    api.registerGatewayMethod("agent-crew.setup.slack.credentials", async ({ respond }) => {
      respond(true, await slackCredentialStatus((path) => readFile(path, "utf8")));
    }, { scope: "operator.admin" });

    // A draft is not an active configuration and cannot initiate a restart.
    api.registerGatewayMethod("agent-crew.setup.draft.get", async ({ respond }) => {
      try {
        const store = api.runtime.state.openKeyedStoreV2<SetupDraft>({
          namespace: "setup-draft", retention: "retained",
        });
        const value = await store.lookup("current");
        respond(true, {
          draft: value === undefined ? null : parseSetupDraft(value),
          current: {
            githubAppId: config.github?.appId ?? "",
            installationId: config.github?.installationId?.toString() ?? "",
            repository: config.github?.repository ?? "",
            repositoryPath: config.coding?.repositoryPath ?? "",
            codingAgentId: config.coding?.agentId ?? "",
            pollIntervalMs: config.github?.pollIntervalMs.toString() ?? "60000",
            tokenBudget: config.coding?.tokenBudget?.toString() ?? "",
            codingChannelId: config.slack?.coding?.channelId ?? "",
            codingUserIds: config.slack?.coding?.userIds.join(", ") ?? "",
            designerAgentId: config.slack?.designer?.agentId ?? "",
            designerChannelId: config.slack?.designer?.channelId ?? "",
            designerUserIds: config.slack?.designer?.userIds.join(", ") ?? "",
            designerOperatorUserIds: config.slack?.designer?.operatorUserIds?.join(", ") ?? "",
          },
        });
      } catch {
        respond(false, undefined, { code: "SETUP_DRAFT_UNAVAILABLE", message: "Setup draft is unavailable" });
      }
    }, { scope: "operator.admin" });

    api.registerGatewayMethod("agent-crew.setup.draft.save", async ({ params, respond }) => {
      try {
        if (!isRecord(params)) throw new Error("Invalid setup draft");
        const draft = parseSetupDraft(params.draft);
        const store = api.runtime.state.openKeyedStoreV2<SetupDraft>({
          namespace: "setup-draft", retention: "retained",
        });
        await store.register("current", draft);
        respond(true, { saved: true });
      } catch {
        respond(false, undefined, { code: "SETUP_DRAFT_SAVE_FAILED", message: "Setup draft could not be saved" });
      }
    }, { scope: "operator.admin" });

    const readSetupDraft = async () => {
      const store = api.runtime.state.openKeyedStoreV2<SetupDraft>({ namespace: "setup-draft", retention: "retained" });
      return parseSetupDraft(await store.lookup("current"));
    };
    const validateSetupDraft = async (draft: SetupDraft) => {
        const checks: ConnectionCheck[] = [];
        try {
          parsePollIntervalMs(draft.pollIntervalMs);
          checks.push({ id: "poll-interval", status: "passed", message: "Polling interval is valid." });
        } catch {
          checks.push({ id: "poll-interval", status: "failed", message: "Polling interval must be between 10000 and 3600000 milliseconds." });
        }
        try {
          parseTokenBudget(draft.tokenBudget);
          checks.push({ id: "token-budget", status: "passed", message: draft.tokenBudget ? "Token budget is valid; checked between coding turns." : "No token limit configured." });
        } catch {
          checks.push({ id: "token-budget", status: "failed", message: "Token budget must be a positive safe integer or empty." });
        }
        try {
          const access = await githubApp.repositoryAccess(draft.githubAppId, Number(draft.installationId), draft.repository);
          checks.push({ id: "repository", status: "passed", message: "GitHub App credentials and repository read access verified." });
          for (const [permission, required] of [["contents", "write"], ["issues", "write"], ["pull_requests", "write"]] as const) {
            const granted = access.permissions[permission];
            checks.push({
              id: permission,
              status: granted === undefined ? "unverified" : granted === required ? "passed" : "failed",
              message: `${permission}: granted ${granted ?? "unknown"}; required ${required}. Actual writes have not been tested.`,
            });
          }
        } catch (error) {
          checks.push({ id: "repository", status: "failed", message: error instanceof GitHubAppError ? error.message : "Repository access validation failed." });
        }
        checks.push(await validateCheckout(draft.repository, draft.repositoryPath));
        const roster: unknown = await call("agents.list", {});
        const agents: unknown[] = isRecord(roster) && Array.isArray(roster.agents) ? roster.agents : [];
        for (const [id, agentId] of [["coding-agent", draft.codingAgentId], ["designer-agent", draft.designerAgentId]] as const) {
          if (id === "designer-agent" && agentId === "") continue;
          const exists = agents.some((agent) => isRecord(agent) && agent.id === agentId);
          checks.push({ id, status: exists ? "passed" : "failed", message: exists ? `Agent ${agentId} is configured.` : "Select an available agent." });
        }
        try {
          const configuredSlack = draftSlackSettings(draft);
          if (!configuredSlack.coding) {
            checks.push({ id: "coding-slack", status: "failed", message: "Configure the coding Slack channel and authorized users." });
          } else if (configuredSlack.coding.agentId !== draft.codingAgentId) {
            checks.push({ id: "coding-slack-agent", status: "failed", message: "Coding Slack agent must match the coding agent." });
          }
          checks.push(...await validateSlackSettings(configuredSlack, (path) => readFile(path, "utf8")));
        } catch {
          checks.push({ id: "slack-settings", status: "failed", message: "Each Slack role requires an agent, channel ID and authorized user IDs." });
        }
        const credentials = await slackCredentialStatus((path) => readFile(path, "utf8"));
        checks.push({ id: "slack-credentials", status: credentials.botToken === "available" && credentials.appToken === "available"
          ? "passed" : "failed", message: credentials.botToken === "available" && credentials.appToken === "available"
          ? "Slack bot and app credentials are readable with the expected token types."
          : `Slack credentials are not ready (bot: ${credentials.botToken}; app: ${credentials.appToken}).` });
        try {
          const transportReady = await validateSlackTransport();
          checks.push({ id: "slack-transport", status: transportReady ? "passed" : "failed",
            message: transportReady
              ? "Slack Socket Mode transport is running and connected."
              : "Slack Socket Mode transport is not running or connected." });
        } catch {
          checks.push({ id: "slack-transport", status: "failed",
            message: "Slack Socket Mode transport status is unavailable." });
        }
        checks.push({ id: "writes", status: "unverified", message: "Push, issue writes and PR creation require separate live qualification." });
        return { checks, draftHash: createHash("sha256").update(JSON.stringify(draft)).digest("hex"),
          valid: !checks.some((check) => check.status === "failed" || (check.status === "unverified" && check.id !== "writes")) };
    };
    api.registerGatewayMethod("agent-crew.setup.validate", async ({ respond }) => {
      try {
        respond(true, await validateSetupDraft(await readSetupDraft()));
      } catch {
        respond(false, undefined, { code: "SETUP_VALIDATION_FAILED", message: "Save a complete draft before validation; verify Gateway access." });
      }
    }, { scope: "operator.admin" });

    const resumePolling = async () => {
      const epoch = admissionEpoch;
      if (setupApplying || pendingDispatches > 0) {
        throw new Error("Repository setup or task dispatch is already in progress.");
      }
      if (activationPending) throw new Error("Saved settings await runtime activation; restart Gateway if they remain pending.");
      if (!config.github || !config.coding) throw new Error("No active repository connection.");
      await assertNoActiveCodingTasks();
      const checkout = await validateCheckout(config.github.repository, config.coding.repositoryPath);
      if (checkout.status !== "passed") throw new Error("Active repository checkout is not ready.");
      if (config.github.appId !== undefined) {
        await githubApp.repositoryAccess(config.github.appId, config.github.installationId, config.github.repository);
      }
      if (!await codingSlackRuntimeReady()) {
        throw new Error("Active coding Slack settings or mounted credentials are not ready.");
      }
      if (setupApplying || epoch !== admissionEpoch) throw new Error("Repository settings changed during polling checks.");
      pollingReady = true;
      initialConnectionCheckPending = false;
      pollingInspectionRequired = false;
      pollingReason = "";
      discovery?.resume();
    };
    api.registerGatewayMethod("agent-crew.setup.polling.status", ({ respond }) => {
      respond(true, { running: Boolean(config.github) && pollingReady && !initialConnectionCheckPending && !setupApplying,
        reason: pollingReason, activationPending });
    }, { scope: "operator.admin" });
    api.registerGatewayMethod("agent-crew.setup.polling.resume", async ({ respond }) => {
      if (setupApplying || pendingDispatches > 0) {
        respond(false, undefined, { code: "POLLING_BLOCKED", message: "Polling is blocked; verify the connection and resolve active or uncertain tasks." });
        return;
      }
      try {
        await serialize(resumePolling);
        respond(true, { running: true });
      } catch {
        respond(false, undefined, { code: "POLLING_BLOCKED", message: "Polling is blocked; verify the connection and resolve active or uncertain tasks." });
      }
    }, { scope: "operator.admin" });
    api.registerGatewayMethod("agent-crew.setup.apply", async ({ params, respond }) => {
      if (setupApplying || pendingDispatches > 0) {
        respond(false, undefined, { code: "SETUP_APPLY_BLOCKED", message: "Repository setup or task dispatch is already in progress." });
        return;
      }
      setupApplying = true;
      admissionEpoch += 1;
      discovery?.pause();
      const previouslyReady = pollingReady && !initialConnectionCheckPending;
      pollingReady = false;
      pollingReason = "Applying repository settings";
      let committing = false;
      let unchanged = false;
      try {
        await assertNoActiveCodingTasks();
        await serialize(async () => {
          await assertNoActiveCodingTasks();
          const draft = await readSetupDraft();
          const validation = await validateSetupDraft(draft);
          if (!validation.valid) throw new Error("Saved connection validation failed.");
          if (!isRecord(params) || params.draftHash !== validation.draftHash) throw new Error("Saved draft changed; validate it again before Apply.");
          const snapshot: unknown = await call("config.get", {});
          const replacement = connectionConfig(snapshot, {
            repository: draft.repository, appId: draft.githubAppId, installationId: Number(draft.installationId),
            agentId: draft.codingAgentId, repositoryPath: draft.repositoryPath,
            pollIntervalMs: parsePollIntervalMs(draft.pollIntervalMs),
            tokenBudget: parseTokenBudget(draft.tokenBudget), slack: draftSlackSettings(draft),
          });
          const token = await githubApp.installationTokenForRepository(draft.githubAppId, Number(draft.installationId), draft.repository);
          await cloneRepository({ repository: draft.repository, repositoryPath: draft.repositoryPath, token });
          if (JSON.stringify(await readSetupDraft()) !== JSON.stringify(draft)) throw new Error("Draft changed during Apply; validate and apply again.");
          unchanged = config.github?.appId === draft.githubAppId && config.github.installationId === Number(draft.installationId) &&
            config.github.repository === draft.repository && config.coding?.agentId === draft.codingAgentId && config.coding.repositoryPath === draft.repositoryPath &&
            config.github.pollIntervalMs === parsePollIntervalMs(draft.pollIntervalMs) &&
            config.coding?.tokenBudget === parseTokenBudget(draft.tokenBudget) &&
            JSON.stringify(config.slack ?? {}) === JSON.stringify(draftSlackSettings(draft));
          if (unchanged) return;
          committing = true;
          await call("config.set", replacement);
          activationPending = true;
          pollingInspectionRequired = true;
          pollingReason = "Connection saved; runtime activation pending. Restart Gateway if it stays inactive.";
        });
        if (unchanged) {
          setupApplying = false;
          await serialize(resumePolling);
        }
        respond(true, { saved: true, activationPending: !unchanged, message: unchanged
          ? "Connection is already active; scheduling checks passed."
          : "Connection saved. Runtime activation and scheduling checks are pending; restart Gateway if settings stay inactive." });
      } catch {
        if (!committing) {
          pollingReady = previouslyReady;
          pollingReason = previouslyReady ? "" : "Connection is not ready";
          if (previouslyReady) discovery?.resume();
        } else {
          pollingInspectionRequired = true;
          pollingReason = "Configuration outcome requires inspection; verify runtime settings before resuming polling.";
        }
        respond(false, undefined, { code: "SETUP_APPLY_FAILED", message: committing
          ? "Configuration application was not acknowledged. Inspect Gateway settings before retrying or resuming polling."
          : "Apply blocked or failed before changing active configuration. Check validation and active or uncertain tasks." });
      } finally {
        setupApplying = false;
      }
    }, { scope: "operator.admin" });

    api.registerGatewayMethod("agent-crew.setup.repositories.list", async ({ params, respond }) => {
      try {
        if (!isRecord(params)) throw new Error("Invalid repository discovery request");
        const repositories = await githubApp.listAccessibleRepositories(params.appId);
        respond(true, { repositories });
      } catch (error) {
        const code = error instanceof GitHubAppError ? error.code : "GITHUB_REPOSITORY_DISCOVERY_FAILED";
        const message = error instanceof GitHubAppError ? error.message : "Repository discovery failed.";
        respond(false, undefined, { code, message });
      }
    }, { scope: "operator.admin" });

    api.registerGatewayMethod("agent-crew.setup.repository.clone", async ({ params, respond }) => {
      if (setupApplying || pendingDispatches > 0) {
        respond(false, undefined, { code: "SETUP_APPLY_IN_PROGRESS", message: "Repository setup is already being applied." });
        return;
      }
      setupApplying = true;
      admissionEpoch += 1;
      discovery?.pause();
      try {
        if (!isRecord(params)) throw new Error("Invalid repository clone request");
        const { repository, installationId, repositoryPath } = params;
        if (typeof repository !== "string" || typeof repositoryPath !== "string") {
          throw new Error("Repository selection is invalid.");
        }
        const result = await serialize(async () => {
          await assertNoActiveCodingTasks();
          const token = await githubApp.installationTokenForRepository(params.appId, installationId, repository);
          return cloneRepository({ repository, repositoryPath, token });
        });
        respond(true, result);
      } catch (error) {
        const code = error instanceof GitHubAppError ? error.code : "GITHUB_REPOSITORY_CLONE_FAILED";
        const message = error instanceof Error ? error.message : "Repository clone failed.";
        respond(false, undefined, { code, message });
      } finally {
        setupApplying = false;
        discovery?.resume();
      }
    }, { scope: "operator.admin" });

    api.registerGatewayMethod("agent-crew.dispatch", async ({ params, respond }) => {
      try {
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("dispatch parameters are required");
        const values = params as { repository?: unknown; issueNumber?: unknown };
        const issue = parseIssue(values.repository, values.issueNumber);
        const job = publicJob(await dispatchIssue(issue, true));
        respond(true, { status: job.status, job });
      } catch (error) {
        respond(false, undefined, {
          code: "ISSUE_DISPATCH_FAILED",
          message: error instanceof Error ? error.message : "issue dispatch failed",
        });
      }
    }, { scope: "operator.admin" });

    // Claim before queueing: later replies must receive busy, never become steering.
    const pendingResumes = new Set<string>();
    const resumeTask = async (issue: Issue, expectedRunId: string, input: string, slackReply?: SlackTaskReply, onAdmitted?: () => void): Promise<Job> => {
      const key = issueSessionKey(issue);
      if (pendingResumes.has(key)) throw new Error("Task is busy; wait for another input request.");
      pendingResumes.add(key);
      try { return await dispatchIssue(issue, false, { expectedRunId, input, ...(slackReply ? { slackReply } : {}), ...(onAdmitted ? { onAdmitted } : {}) }); }
      finally { pendingResumes.delete(key); }
    };
    api.registerGatewayMethod("agent-crew.resume", async ({ params, respond }) => {
      try {
        if (!isRecord(params) || typeof params.expectedRunId !== "string" || !params.expectedRunId || params.expectedRunId.length > 200 ||
            typeof params.input !== "string" || !params.input.trim() || params.input.length > 16_000) {
          throw new Error("Resume requires the waiting run ID and bounded human input.");
        }
        const issue = parseIssue(params.repository, params.issueNumber);
        const job = await resumeTask(issue, params.expectedRunId, params.input);
        respond(true, { status: job.status, job: publicJob(job) });
      } catch (error) {
        respond(false, undefined, { code: "TASK_RESUME_BLOCKED", message: error instanceof Error ? error.message : "Task resume requires inspection." });
      }
    }, { scope: "operator.admin" });
    api.registerGatewayMethod("agent-crew.slack.delivery.retry", async ({ params, respond }) => {
      try {
        if (!isRecord(params) || typeof params.operationId !== "string" || !/^[0-9a-f-]{36}$/.test(params.operationId)) {
          throw new Error("Slack delivery retry requires a retained operation ID.");
        }
        const issue = parseIssue(params.repository, params.issueNumber);
        const job = await readJob(issue);
        const delivery = job?.slackThread?.deliveries?.find((item) => item.operationId === params.operationId);
        if (!delivery || delivery.status === "sent" || delivery.attempts >= 4) {
          throw new Error("Slack delivery has no safe retry remaining.");
        }
        const retried = await serialize(() => deliverSlackOperation(issue, delivery.operationId));
        respond(true, { status: retried.status, job: publicJob(retried) });
      } catch (error) {
        respond(false, undefined, { code: "SLACK_DELIVERY_RETRY_BLOCKED",
          message: error instanceof Error ? error.message : "Slack delivery retry requires inspection." });
      }
    }, { scope: "operator.admin" });
    api.registerGatewayMethod("agent-crew.publication.accept", async ({ respond, sessionAccessAuthority }) => {
      try {
        if (!sessionAccessAuthority) {
          throw new Error("Publication acceptance requires an authenticated task session.");
        }
        await serializePublication(async () => {
          sessionAccessAuthority.assertCurrent();
          const target = sessionAccessAuthority.target;
          const response: unknown = await call("sessions.describe", { key: target.sessionKey });
          const session = isRecord(response) ? response.session : undefined;
          if (!isRecord(session) || !Array.isArray(session.pluginExtensions)) {
            throw new Error("Publication task session metadata is unavailable.");
          }
          const extensions = session.pluginExtensions;
          const matches = extensions.filter((item: unknown) => isRecord(item) &&
            item.pluginId === "agent-crew" && item.namespace === NAMESPACE);
          const retained: unknown = matches.length === 1 && isRecord(matches[0]) ? matches[0].value : undefined;
          sessionAccessAuthority.assertCurrent();
          if (!isJob(retained) || retained.sessionKey !== target.sessionKey ||
              retained.sessionKey !== issueSessionKey(retained) ||
              retained.repository !== config.github?.repository) {
            throw new Error("Publication request does not match the retained task binding.");
          }
          if (!retained.codingSessionId ||
              target.sessionId !== retained.codingSessionId ||
              session.sessionId !== retained.codingSessionId) {
            throw new Error("Publication request does not match the retained native coding session.");
          }
          const accepted = publicationAcceptance(retained);
          const issue = { repository: retained.repository, number: retained.number };
          const previous = latestPublicationPush(retained);
          const respondPublication = async (job: Job) => {
            const result = publicPublicationResult(job);
            if (!result) throw new Error("Retained publication result is incomplete.");
            const message = result.status === "published" && result.pullRequest
              ? `Issue ${issue.repository}#${issue.number} published as draft PR: ${result.pullRequest.url}`
              : `Issue ${issue.repository}#${issue.number} publication status: ${result.status}.`;
            await reportSlackProgress(issue, job, `publication-${result.status}`, message);
            respond(true, result);
          };
          const respondAfterConfirmedPush = async (job: Job) => {
            await ensurePublicationPr(
              issue, accepted, job, () => sessionAccessAuthority.assertCurrent(),
            );
            const current = await readJob(issue);
            if (!current) throw new Error("Retained publication result is unavailable.");
            await respondPublication(current);
          };
          if (previous?.status === "writing") {
            if (activePublicationPushes.has(previous.operationId)) {
              throw new Error("Task branch publication is already in progress.");
            }
            const inspection: PublicationPushOperation = {
              ...previous,
              status: "needs-inspection",
              reason: "Push was unfinished when the Gateway stopped; inspect the remote branch.",
              updatedAt: new Date().toISOString(),
            };
            await respondPublication(await updatePublicationPush(retained, inspection));
            return;
          }
          if (previous && previous.status !== "retry-approved") {
            if (previous.status === "confirmed") {
              await respondAfterConfirmedPush(retained);
            } else {
              await respondPublication(retained);
            }
            return;
          }
          const operation: PublicationPushOperation = {
            operationId: randomUUID(),
            status: "needs-inspection",
            repository: accepted.repository,
            ref: `refs/heads/${accepted.workspaceBranch}`,
            headCommit: accepted.headCommit,
            updatedAt: new Date().toISOString(),
          };
          try {
            await verifyTaskPublication({
              repository: accepted.repository,
              repositoryPath: config.coding!.repositoryPath,
              workspacePath: accepted.workspacePath,
              branch: accepted.workspaceBranch,
              baseCommit: accepted.baseCommit,
              expectedHead: accepted.headCommit,
            });
          } catch {
            const blocked = {
              ...operation,
              reason: "Worktree, branch, base ancestry, clean state or exact head verification failed.",
            };
            await respondPublication(await updatePublicationPush(retained, blocked));
            return;
          }
          sessionAccessAuthority.assertCurrent();
          let token: string;
          try {
            token = config.github?.appId !== undefined
              ? await githubApp.publicationTokenForRepository(
                config.github.appId, config.github.installationId, accepted.repository,
              )
              : (await readFile("/run/secrets/agent-crew-github-installation-token", "utf8")).trim();
            if (!token) throw new Error("Publication token is empty.");
          } catch {
            const failed: PublicationPushOperation = {
              ...operation,
              status: "failed",
              reason: "GitHub publication credentials were unavailable.",
            };
            await respondPublication(await updatePublicationPush(retained, failed));
            return;
          }
          sessionAccessAuthority.assertCurrent();
          let remoteHead: string | undefined;
          try {
            remoteHead = await inspectTaskRemoteHead({
              repository: accepted.repository,
              token,
              workspacePath: accepted.workspacePath,
              branch: accepted.workspaceBranch,
            });
          } catch {
            const inspection = {
              ...operation,
              reason: "Existing remote task branch could not be inspected unambiguously.",
            };
            await respondPublication(await updatePublicationPush(retained, inspection));
            return;
          }
          sessionAccessAuthority.assertCurrent();
          if (remoteHead !== undefined) {
            const matching: PublicationPushOperation = remoteHead === accepted.headCommit
              ? { ...operation, status: "confirmed", updatedAt: new Date().toISOString() }
              : {
                ...operation,
                reason: `Remote task branch has incompatible head ${remoteHead}.`,
              };
            const matchingJob = await updatePublicationPush(retained, matching);
            if (matching.status === "confirmed") {
              await respondAfterConfirmedPush(matchingJob);
            } else {
              await respondPublication(matchingJob);
            }
            return;
          }
          const writing: PublicationPushOperation = {
            ...operation,
            status: "writing",
            updatedAt: new Date().toISOString(),
          };
          activePublicationPushes.add(writing.operationId);
          try {
            await updatePublicationPush(retained, writing);
            sessionAccessAuthority.assertCurrent();
            let dispatchStarted = false;
            try {
              await verifyTaskPublication({
                repository: accepted.repository,
                repositoryPath: config.coding!.repositoryPath,
                workspacePath: accepted.workspacePath,
                branch: accepted.workspaceBranch,
                baseCommit: accepted.baseCommit,
                expectedHead: accepted.headCommit,
              });
              sessionAccessAuthority.assertCurrent();
              dispatchStarted = true;
              await pushTaskBranch({
                repository: accepted.repository,
                token,
                workspacePath: accepted.workspacePath,
                branch: accepted.workspaceBranch,
                expectedHead: accepted.headCommit,
                ...(remoteHead !== undefined ? { previousRemoteHead: remoteHead } : {}),
              });
            } catch (error) {
              const rejected = error instanceof TaskPushError && error.code === "PUSH_REJECTED";
              const failed = {
                ...writing,
                status: rejected ? "failed" as const : "needs-inspection" as const,
                reason: !dispatchStarted
                  ? "Publication binding changed during final worktree verification; no push was dispatched."
                  : rejected
                    ? "GitHub definitively rejected the branch push without a confirmed remote effect."
                    : "Branch push outcome is uncertain or the remote branch changed; inspect before retrying.",
                updatedAt: new Date().toISOString(),
              };
              await respondPublication(await updatePublicationPush(retained, failed));
              return;
            }
            sessionAccessAuthority.assertCurrent();
            const confirmed: PublicationPushOperation = {
              ...writing,
              status: "confirmed",
              updatedAt: new Date().toISOString(),
            };
            const confirmedJob = await updatePublicationPush(retained, confirmed);
            await respondAfterConfirmedPush(confirmedJob);
          } finally {
            activePublicationPushes.delete(writing.operationId);
          }
        });
      } catch (error) {
        respond(false, undefined, {
          code: "PUBLICATION_ACCEPTANCE_BLOCKED",
          message: error instanceof Error ? error.message : "Publication acceptance requires inspection.",
        });
      }
    }, { scope: "operator.write", sessionAccess: { mode: "write" } });

    const claimedSlackThreads = new Map<string, symbol>();

    api.registerGatewayMethod("agent-crew.designer.retry-start", async ({ params, respond }) => {
      let claimedKey: string | undefined;
      try {
        if (!isRecord(params) || typeof params.channelId !== "string" || typeof params.threadTs !== "string" ||
            typeof params.inspectionNote !== "string" || params.inspectionNote.trim().length < 20 ||
            params.inspectionNote.length > 2_000 || typeof params.operatorUserId !== "string") {
          throw new Error("An authorized operator, inspection note, channel ID and thread timestamp are required.");
        }
        const setting = config.slack?.designer;
        if (!setting?.operatorUserIds?.includes(params.operatorUserId) ||
            !setting.userIds.includes(params.operatorUserId)) throw new Error("Designer operator is not configured.");
        if (!setting || !config.github || params.channelId !== setting.channelId ||
            !/^\d{1,20}\.\d{1,9}$/.test(params.threadTs)) throw new Error("Designer retry route is invalid.");
        const binding = await readDesignerThread(params.channelId, params.threadTs);
        if (!binding || binding.status !== "needs-inspection" || binding.proposal ||
            binding.repository !== config.github.repository || binding.agentId !== setting.agentId ||
            binding.accountId !== "default") throw new Error("Only an inspected Designer startup can be retried.");
        const key = designerThreadKey(binding.channelId, binding.threadTs);
        if (claimedDesignerThreads.has(key)) throw new Error("Designer thread is busy; retry after its current operation settles.");
        claimedDesignerThreads.add(key);
        claimedKey = key;
        if (!await validateDesignerSlack() || !await validateDesignerAgent() || !await validateSlackTransport()) {
          throw new Error("Designer readiness checks failed; startup was not retried.");
        }
        if ((await designerSessions.inspect(binding)).status !== "absent") {
          throw new Error("A Designer session exists or its state is unavailable; inspect the Gateway locally before retrying.");
        }
        const issue = await issueProvider.readIssue(binding.repository, binding.issueNumber);
        const issueBodyHash = createHash("sha256").update(issue.body ?? "").digest("hex");
        if (issueBodyHash !== binding.issueBodyHash) throw new Error("Issue body changed; inspect the issue before retrying this thread.");
        const active: DesignerThreadBinding = {
          ...binding,
          issueTitle: issue.title,
          status: "active",
          inspectionNote: params.inspectionNote.trim(),
          updatedAt: new Date().toISOString(),
        };
        if (!await replaceDesignerThread(active, binding)) throw new Error("Designer thread state changed; inspect before retrying.");
        try {
          await runDesignerTurn(active, designerIssuePrompt(issue, await repositoryGuidance()), `operator-retry:${randomUUID()}`);
        } catch (error) {
          await writeDesignerThread({ ...active, status: "needs-inspection", updatedAt: new Date().toISOString() });
          throw error;
        }
        respond(true, { retried: true, channelId: binding.channelId, threadTs: binding.threadTs });
      } catch (error) {
        respond(false, undefined, {
          code: "DESIGNER_RETRY_FAILED",
          message: error instanceof Error ? error.message : "Designer startup retry failed; inspect the thread.",
        });
      } finally {
        if (claimedKey) claimedDesignerThreads.delete(claimedKey);
      }
    }, { scope: "operator.admin" });

    api.on("before_dispatch", async (event, context) => {
      if (context.channelId !== "slack") return;
      // Supplied by the pinned runtime patch, never inferred from message text.
      // The registered handler owns channel/user authorization for this command.
      const ingressContext: unknown = context;
      if (isRecord(ingressContext) && ingressContext.nativePluginCommand === "grill") return;
      const route = parseSlackThreadRoute(context.sessionKey);
      const codingSetting = config.slack?.coding;
      const designerSetting = config.slack?.designer;
      if (!codingSetting && !designerSetting) return;

      if (route && designerSetting && route.channelId === designerSetting.channelId && route.threadTs) {
        const threadKey = designerThreadKey(route.channelId, route.threadTs);
        let releaseDesignerClaim = false;
        try {
          if (claimedDesignerThreads.has(threadKey)) {
            return { handled: true, text: "Designer is busy with another reply; send this message again when the thread is ready." };
          }
          claimedDesignerThreads.add(threadKey);
          releaseDesignerClaim = true;
          const binding = await readDesignerThread(route.channelId, route.threadTs);
          if (binding) {
            if (route.agentId !== designerSetting.agentId) return { handled: true };
            if (!event || typeof event !== "object" || typeof event.content !== "string" ||
                !designerSetting.userIds.includes(normalizeSlackUserId(context.senderId) ?? "")) {
              return { handled: true };
            }
            const reply = parseSlackTaskReply(event, context);
            if (!reply || reply.channelId !== binding.channelId || reply.threadTs !== binding.threadTs ||
                event.content.startsWith("Slack interaction: ")) return { handled: true };
            if (binding.repository !== config.github?.repository || binding.agentId !== designerSetting.agentId ||
                binding.accountId !== (context.accountId ?? "default")) {
              return { handled: true, text: "This Designer thread requires operator inspection." };
            }
            if (binding.status === "superseded") {
              return { handled: true, text: await replacementThreadReply(binding) };
            }
            const text = reply.text.trim();
            if (/^\/grill(?:\s|$)/i.test(text)) {
              let command;
              try { command = parseDesignerCommand(text); } catch {
                return { handled: true, text: "In a bound Designer thread, use /grill status, /grill resume <inspection-note> or /grill restart." };
              }
              if (command.kind === "status") {
                if (binding.startedBy !== reply.userId && !designerSetting.operatorUserIds?.includes(reply.userId)) {
                  return { handled: true, text: "No Designer thread binding was found for this request." };
                }
                const issueUrl = `https://github.com/${binding.repository}/issues/${String(binding.issueNumber)}`;
                const state = binding.status === "needs-inspection"
                  ? "Needs operator inspection. Do not resend or restart blindly. A configured operator may send /grill resume <inspection-note>; the original Designer session must be absent."
                  : binding.status === "writing" ? "Writing the approved issue body; verify GitHub if the result is unclear."
                    : binding.status === "confirmed" ? "Issue body update was confirmed. Apply the ready-for-agent label separately if appropriate."
                      : binding.proposal ? "Active; a proposal is awaiting your decision in this thread."
                        : "Active; continue the requirements discussion in this thread.";
                const inspection = binding.status === "needs-inspection" && binding.inspectionNote
                  ? ` Inspection note: ${binding.inspectionNote}` : "";
                return { handled: true, text: `Designer status: ${binding.status}. <${issueUrl}|${binding.repository}#${String(binding.issueNumber)}>. ${state}${inspection}` };
              }
              if (command.kind === "restart") {
                if (binding.startedBy !== reply.userId && !designerSetting.operatorUserIds?.includes(reply.userId)) {
                  return { handled: true, text: "Only the thread starter or a configured Designer operator can restart this discussion." };
                }
                if (binding.status !== "active") {
                  return { handled: true, text: `This Designer thread cannot be restarted from state ${binding.status}.` };
                }
                let supersededBinding: DesignerThreadBinding | undefined;
                try {
                  if (!await validateDesignerSlack() || !await validateDesignerAgent()) {
                    api.logger.warn(`[designer] restart blocked issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs} reason=readiness`);
                    return { handled: true, text: "Designer readiness checks failed; the current thread remains active." };
                  }
                  const session = await designerSessions.inspect(binding);
                  if (session.status === "blocked") {
                    api.logger.warn(`[designer] restart blocked issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs} reason=${session.reasons.join(",")}`);
                    return { handled: true, text: "The Designer session is active or its idle state could not be confirmed; the current thread remains active." };
                  }
                  const issue = await issueProvider.readIssue(binding.repository, binding.issueNumber);
                  if (issue.repository !== config.github?.repository) {
                    return { handled: true, text: "The bound issue is outside the configured repository; the current thread remains active." };
                  }
                  const latestBodyHash = createHash("sha256").update(issue.body ?? "").digest("hex");
                  const changed = latestBodyHash !== binding.issueBodyHash || issue.title !== binding.issueTitle;
                  const rootText = `<@${reply.userId}> restarted grilling for <https://github.com/${issue.repository}/issues/${String(issue.number)}|${issue.repository}#${String(issue.number)}>.${changed ? " The issue title or body changed since the previous discussion; this thread uses the latest version." : ""} Continue in this fresh thread.`;
                  api.logger.info(`[designer] restart creating replacement issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs} issueChanged=${String(changed)}`);
                  const prepared = await createGrillingThread(issue, binding.channelId, reply.userId, binding.accountId,
                    rootText, "needs-inspection");
                  const currentOld = await readDesignerThread(binding.channelId, binding.threadTs);
                  if (!currentOld || currentOld.status !== "active") {
                    throw new Error("The original Designer thread changed while restarting; inspect both threads before continuing.");
                  }
                  const superseded: DesignerThreadBinding = {
                    ...currentOld,
                    status: "superseded",
                    replacementThreadTs: prepared.binding.threadTs,
                    updatedAt: new Date().toISOString(),
                  };
                  delete superseded.proposal;
                  if (!await replaceDesignerThread(superseded, currentOld)) {
                    throw new Error("The original Designer thread changed while restarting; inspect both threads before continuing.");
                  }
                  supersededBinding = superseded;
                  api.logger.info(`[designer] restart superseded oldThread=${binding.threadTs} newThread=${prepared.binding.threadTs} issue=${binding.repository}#${String(binding.issueNumber)}`);
                  const newThreadKey = designerThreadKey(prepared.binding.channelId, prepared.binding.threadTs);
                  let claimedNewThread = false;
                  try {
                    if (claimedDesignerThreads.has(newThreadKey)) throw new Error("The new Designer thread is busy; operator inspection is required.");
                    claimedDesignerThreads.add(newThreadKey);
                    claimedNewThread = true;
                    await runDesignerTurn(prepared.binding, designerIssuePrompt(issue, prepared.guidance), `restart:${binding.requestId}`);
                    const dispatched = await readDesignerThread(prepared.binding.channelId, prepared.binding.threadTs);
                    if (!dispatched || dispatched.status !== "needs-inspection") {
                      throw new Error("The new Designer thread state changed after dispatch.");
                    }
                    const active: DesignerThreadBinding = { ...dispatched, status: "active", updatedAt: new Date().toISOString() };
                    delete active.inspectionNote;
                    if (!await replaceDesignerThread(active, dispatched)) {
                      throw new Error("The new Designer thread state changed after dispatch.");
                    }
                  } catch (error) {
                    const currentNew = await readDesignerThread(prepared.binding.channelId, prepared.binding.threadTs);
                    if (currentNew?.status === "needs-inspection") {
                      const inspection: DesignerThreadBinding = {
                        ...currentNew,
                        inspectionNote: error instanceof Error ? error.message.slice(0, 1_000) : "Designer dispatch outcome is uncertain.",
                        updatedAt: new Date().toISOString(),
                      };
                      delete inspection.proposal;
                      if (await replaceDesignerThread(inspection, currentNew)) {
                        try {
                          await postDesignerThreadReply(inspection.channelId, inspection.threadTs,
                            "Designer dispatch outcome needs operator inspection. Do not resend the prior message.",
                            (path) => readFile(path, "utf8"));
                        } catch {
                          // The retained inspection state remains authoritative.
                        }
                      }
                    }
                  } finally {
                    if (claimedNewThread) claimedDesignerThreads.delete(newThreadKey);
                  }
                  return { handled: true, text: await replacementThreadReply(superseded) };
                } catch (error) {
                  if (supersededBinding) {
                    api.logger.error(`[designer] restart outcome needs inspection issue=${binding.repository}#${String(binding.issueNumber)} oldThread=${binding.threadTs} newThread=${supersededBinding.replacementThreadTs} error=${error instanceof Error ? error.name : "unknown"}`);
                    return { handled: true, text: `Designer status: superseded. Replacement thread: ${supersededBinding.replacementThreadTs}. Its state could not be read; operator inspection is required.` };
                  }
                  api.logger.warn(`[designer] restart failed issue=${binding.repository}#${String(binding.issueNumber)} thread=${binding.threadTs} error=${error instanceof Error ? error.name : "unknown"}`);
                  return { handled: true, text: `Restart did not replace this thread: ${error instanceof Error ? error.message : "issue or Slack state could not be verified"}. The original thread remains active.` };
                }
              }
              if (command.kind !== "resume") {
                return { handled: true, text: "In a bound Designer thread, use /grill status, /grill resume <inspection-note> or /grill restart." };
              }
              if (!designerSetting.operatorUserIds?.includes(reply.userId)) {
                return { handled: true, text: "Only configured Designer operators can retry an inspected thread." };
              }
              claimedDesignerThreads.delete(threadKey);
              releaseDesignerClaim = false;
              try {
                await call("agent-crew.designer.retry-start", {
                  channelId: binding.channelId, threadTs: binding.threadTs,
                  inspectionNote: command.inspectionNote, operatorUserId: reply.userId,
                });
                return { handled: true, text: "Inspected Designer startup was retried in this thread." };
              } catch {
                return { handled: true, text: "Designer recovery failed; inspect this thread before retrying." };
              }
            }
            if (binding.status !== "active" || binding.repository !== config.github?.repository ||
                binding.agentId !== designerSetting.agentId || binding.channelId !== designerSetting.channelId ||
                binding.accountId !== (context.accountId ?? "default")) {
              return { handled: true, text: "This Designer thread requires operator inspection." };
            }
            if (!await validateDesignerSlack()) {
              return { handled: true, text: "Designer Slack readiness checks failed; the reply was not sent to the Designer." };
            }
            const replyOrder = (value: string) => {
              const [seconds = "", fraction = ""] = value.split(".");
              return BigInt(seconds) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
            };
            if (binding.acceptedReplyTs && replyOrder(reply.messageTs) <= replyOrder(binding.acceptedReplyTs)) {
              return { handled: true };
            }
            const revised = { ...binding, acceptedReplyTs: reply.messageTs, updatedAt: new Date().toISOString() };
            delete revised.proposal;
            if (!await replaceDesignerThread(revised, binding)) {
              return { handled: true, text: "Designer thread changed; resend this message." };
            }
            try {
              await runDesignerTurn(revised, reply.text, `reply:${reply.messageTs}`);
            } catch {
              await writeDesignerThread({ ...revised, status: "needs-inspection", updatedAt: new Date().toISOString() });
              return { handled: true, text: "Designer reply outcome needs operator inspection; do not resend it automatically." };
            }
            return { handled: true };
          }
        } catch {
          return { handled: true, text: "Designer thread state is unavailable; operator inspection is required." };
        } finally {
          if (releaseDesignerClaim) claimedDesignerThreads.delete(threadKey);
        }
      }

      if (route && designerSetting && route.channelId === designerSetting.channelId &&
          route.channelId !== codingSetting?.channelId) {
        const text = typeof event?.content === "string" ? event.content.trim() : "";
        const userId = normalizeSlackUserId(context.senderId);
        const naturalQuery = parseNaturalDesignerIssueSearch(text);
        if (route.threadTs === undefined && naturalQuery &&
            context.channelId === "slack" && typeof userId === "string" &&
            designerSetting.userIds.includes(userId)) {
          try {
            const reply = await sendDesignerIssueSearch(route.channelId, userId, naturalQuery);
            return { handled: true, ...(reply === "Issue search results were sent ephemerally." ? {} : { text: reply }) };
          } catch (error) {
            api.logger.error(error instanceof Error ? error.message : "Natural-language Designer issue search failed.");
            return { handled: true, text: "Designer issue search could not start; inspect before retrying." };
          }
        }
        return { handled: true, text: "Start issue clarification with /grill <issue-number> or /grill search <query>." };
      }
      if (!codingSetting || !route || route.channelId !== codingSetting.channelId ||
          (route.agentId !== "main" && route.agentId !== codingSetting.agentId)) return { handled: true };
      // This installation owns Slack task input. Never fall through to an ordinary model turn.
      let releaseClaim: (() => void) | undefined;
      try {
        const reply = parseSlackTaskReply(event, context);
        const setting = codingSetting;
        if (!reply || reply.channelId !== setting.channelId || !setting.userIds.includes(reply.userId)) return { handled: true };
        const threadKey = `${reply.channelId}:${reply.threadTs}`;
        if (claimedSlackThreads.has(threadKey)) return { handled: true, text: "Task is busy; wait for another input request." };
        const claimToken = Symbol();
        claimedSlackThreads.set(threadKey, claimToken);
        const release = () => { if (claimedSlackThreads.get(threadKey) === claimToken) claimedSlackThreads.delete(threadKey); };
        releaseClaim = release;
        const transport: unknown = await call("channels.status", { probe: false });
        const accounts = isRecord(transport) && isRecord(transport.channelAccounts) && Array.isArray(transport.channelAccounts.slack)
          ? transport.channelAccounts.slack as unknown[] : [];
        const defaults = accounts.filter(account => isRecord(account) && account.accountId === "default");
        const account = defaults[0];
        if (defaults.length !== 1 || !isRecord(account) || account.running !== true || account.connected !== true ||
            !isReplyAfterSlackConnection(reply, account.lastConnectedAt)) return { handled: true };
        const matches: Job[] = [];
        for (const row of await listCodingSessions()) {
          const described: unknown = await call("sessions.describe", { key: row.sessionKey });
          if (!isRecord(described) || !isRecord(described.session) || !Array.isArray(described.session.pluginExtensions)) throw new Error("Unknown task state");
          const extensions: unknown[] = described.session.pluginExtensions;
          const entries = extensions.filter(value => isRecord(value) && value.pluginId === "agent-crew" && value.namespace === NAMESPACE);
          if (entries.length !== 1 || !isRecord(entries[0]) || !isJob(entries[0].value)) throw new Error("Unknown task binding");
          const job = entries[0].value;
          if (job.slackThread?.channelId === reply.channelId && job.slackThread.threadTs === reply.threadTs) {
            if (job.slackThread.agentId !== codingSetting.agentId ||
                job.sessionKey !== row.sessionKey || job.sessionKey !== issueSessionKey(job) ||
                job.repository !== config.github?.repository) throw new Error("Task identity changed");
            matches.push(job);
          }
        }
        if (matches.length > 1) throw new Error("Ambiguous task thread binding");
        if (matches.length === 0) return { handled: true };
        const job = matches[0];
        if (!job || !job.slackThread || !job.codingRunId) return { handled: true };
        if (pendingResumes.has(job.sessionKey) || job.status === "starting" || job.status === "active") {
          return { handled: true, text: "Task is busy; wait for another input request." };
        }
        if (job.status !== "waiting" || !authorizesSlackTaskReply(job.slackThread, reply, job.codingRunId)) return { handled: true };
        let accept: () => void = () => {};
        const admitted = new Promise<"accepted">((resolve) => { accept = () => resolve("accepted"); });
        const execution = resumeTask(job, job.codingRunId, reply.text, reply, accept);
        // The durable starting marker owns recovery if this process stops after acceptance.
        const settled = execution.then(() => "settled" as const, () => "failed" as const)
          .finally(release);
        const outcome = await Promise.race([admitted, settled]);
        if (outcome !== "accepted") return { handled: true, text: "Task reply requires operator inspection; no automatic retry was started." };
        releaseClaim = undefined; // The background execution owns the claim until it settles.
        return { handled: true };
      } catch {
        return { handled: true, text: "Task reply requires operator inspection; no automatic retry was started." };
      } finally {
        releaseClaim?.();
      }
    });

    api.registerGatewayMethod("agent-crew.resolve", async ({ params, respond }) => {
        try {
          if (typeof params !== "object" || params === null) throw new Error("resolution parameters are required");
          const values = params as { repository?: unknown; issueNumber?: unknown; target?: unknown; decision?: unknown; note?: unknown };
          if (typeof values.note !== "string" || values.note.trim() === "") throw new Error("resolution requires an inspection note");
          const note = values.note;
          const issue = parseIssue(values.repository, values.issueNumber);
          const updated = values.target === "issue-update"
            ? await patchJob(issue, (existing) => {
              if (!existing.issueUpdate || existing.issueUpdate.status !== "needs-inspection" ||
                  !["confirm", "retry", "abandon"].includes(String(values.decision))) {
                throw new Error("issue update is not awaiting a valid operator decision");
              }
              return {
                ...existing,
                issueUpdate: {
                  ...existing.issueUpdate,
                  status: values.decision === "confirm" ? "confirmed" : values.decision === "retry" ? "retry-approved" : "abandoned",
                  decision: `${String(values.decision)}: ${note}`,
                  updatedAt: new Date().toISOString(),
                },
              };
            })
            : values.target === "publication-push"
              ? await serializePublication(async () => patchJob(issue, (existing) => {
                const current = latestPublicationPush(existing);
                if (!current || (current.status !== "needs-inspection" && current.status !== "failed") ||
                    (values.decision !== "retry" && values.decision !== "abandon")) {
                  throw new Error("publication push is not awaiting a valid operator decision");
                }
                const resolved: PublicationPushOperation = {
                  ...current,
                  status: values.decision === "retry" ? "retry-approved" : "abandoned",
                  decision: `${values.decision}: ${note}`,
                  updatedAt: new Date().toISOString(),
                };
                return {
                  ...existing,
                  publication: {
                    pushOperations: [
                      ...existing.publication!.pushOperations.slice(0, -1),
                      resolved,
                    ],
                  },
                  updatedAt: new Date().toISOString(),
                };
              }))
            : values.target === "publication-pr"
              ? await serializePublication(async () => patchJob(issue, (existing) => {
                const current = latestPublicationPr(existing);
                if (!current || (current.status !== "needs-inspection" && current.status !== "failed") ||
                    (values.decision !== "retry" && values.decision !== "abandon")) {
                  throw new Error("publication pull request is not awaiting a valid operator decision");
                }
                const resolved: PublicationPrOperation = {
                  ...current,
                  status: values.decision === "retry" ? "retry-approved" : "abandoned",
                  decision: `${values.decision}: ${note}`,
                  updatedAt: new Date().toISOString(),
                };
                return {
                  ...existing,
                  publication: {
                    pushOperations: existing.publication!.pushOperations,
                    prOperations: [
                      ...existing.publication!.prOperations!.slice(0, -1),
                      resolved,
                    ],
                  },
                  updatedAt: new Date().toISOString(),
                };
              }))
            : await serialize(() => patchJob(issue, (existing) => {
            if (values.target !== undefined && values.target !== "workflow") {
              throw new Error("target must be workflow, issue-update, publication-push or publication-pr");
            }
            if ((values.decision !== "retry" && values.decision !== "abandon") || !existing || existing.status !== "needs-inspection") {
              throw new Error("workflow is not awaiting a valid operator decision");
            }
            const decision = values.decision;
            const next: Job = {
              ...existing,
              status: decision === "retry" ? "retry-approved" : "abandoned",
              bootId,
              decision: `${decision}: ${note}`,
              updatedAt: new Date().toISOString(),
            };
            return next;
          }));
          respond(true, { job: publicJob(updated) });
        } catch (error) {
          respond(false, undefined, {
            code: "INVALID_OPERATOR_RESOLUTION",
            message: error instanceof Error ? error.message : "operator resolution failed",
          });
        }
      }, { scope: "operator.admin" });

    if (config.github) {
      const repository = config.github.repository;
      const pollIntervalMs = config.github.pollIntervalMs;
      const issueDiscovery = new IssueDiscovery({
        repository,
        listReadyIssues: (configuredRepository) => issueProvider.listReadyIssues(configuredRepository),
        dispatch: (issue) => dispatchIssue(issue),
        onComplete: (count) => api.logger.info(count === 0
          ? "GitHub issue discovery completed; no ready issues found."
          : `GitHub issue discovery completed; processed ${count} ready issue(s).`),
        onFailure: (error, phase) => {
          pollingReady = false;
          pollingReason = phase === "dispatch"
            ? error instanceof TaskBaseError
              ? `Task preparation blocked [${error.code}]: ${error.message}`
              : "Task dispatch failed; inspect the source checkout and retained task state."
            : "GitHub issue query failed; verify repository access and credentials.";
          issueDiscovery.pause();
          api.logger.error(pollingReason);
        },
      });
      discovery = issueDiscovery;
      if (!pollingReady) issueDiscovery.pause();
      const pollWhenReady = async () => {
        if (setupApplying || pollingInspectionRequired) return;
        try {
          if (initialConnectionCheckPending || !pollingReady) await serialize(resumePolling);
          if (!setupApplying && pollingReady) await issueDiscovery.poll();
        } catch {
          pollingReady = false;
          pollingReason = "Polling blocked by connection health or active/uncertain task state.";
          issueDiscovery.pause();
        }
      };
      let pollingTimer: ReturnType<typeof setInterval> | undefined;
      api.registerService({
        id: "agent-crew-github-discovery",
        start() {
          initialConnectionCheckPending = Boolean(config.github);
          void pollWhenReady();
          pollingTimer = setInterval(() => { void pollWhenReady(); }, pollIntervalMs);
        },
        stop() {
          if (pollingTimer !== undefined) clearInterval(pollingTimer);
          pollingTimer = undefined;
        },
      });
    }

    api.registerTool({
        contextVersion: 2,
        create(context) {
          const repository = config.github?.repository;
          const trustedKey = trustedSessionKey(context);
          if (!trustedKey || !repository) return null;
          const assertCurrent = () => {
            context.assertInvocationCurrent();
            context.assertMemoryAudienceCurrent?.();
          };
          const loadAssignment = async () => {
            assertCurrent();
            const response = await call("sessions.describe", { key: trustedKey });
            const session = isRecord(response) ? response.session : undefined;
            const assignment = assignedIssueFromSession(session, trustedKey, repository, bootId);
            const issue = { repository: assignment.repository, number: assignment.number };
            const job = await readJob(issue);
            if (!job || job.jobId !== assignment.jobId) throw new Error("This session's issue assignment changed; operator inspection is required.");
            return { assignment, issue, job };
          };
          const readTool = {
            name: "agent_crew_issue_read",
            label: "Read assigned issue",
            description: "Read the GitHub issue assigned to this session",
            parameters: Type.Object({}, { additionalProperties: false }),
            outputSchema: Type.Object({ issue: Type.Unknown() }, { additionalProperties: false }),
            async execute() {
              const { assignment } = await loadAssignment();
              assertCurrent();
              const issue = await issueProvider.readIssue(assignment.repository, assignment.number);
              assertCurrent();
              const details = { issue };
              return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
            },
          };
          const updateTool = {
            name: "agent_crew_issue_update",
            label: "Update assigned issue body",
            description: "Update the body of the GitHub issue assigned to this session",
            parameters: Type.Object({ body: Type.String({ maxLength: 64_000 }) }, { additionalProperties: false }),
            outputSchema: Type.Object({ status: Type.String(), issue: Type.Optional(Type.Unknown()) }, { additionalProperties: false }),
            async execute(_id: string, params: { body: string }) {
              const result = await serializeIssueUpdate(async () => {
                const { assignment, issue, job } = await loadAssignment();
                const currentUpdate = job.issueUpdate;
                if (currentUpdate?.status === "needs-inspection" || currentUpdate?.status === "writing" ||
                    currentUpdate?.status === "abandoned") {
                  throw new Error("An earlier issue body update needs operator inspection before another write.");
                }
                const pending: NonNullable<Job["issueUpdate"]> = {
                  status: "writing",
                  operationId: randomUUID(),
                  bodyHash: createHash("sha256").update(params.body).digest("hex"),
                  updatedAt: new Date().toISOString(),
                };
                activeIssueUpdates.add(pending.operationId);
                try {
                  await patchJob(issue, (current) => {
                    if (current.jobId !== assignment.jobId ||
                        !(current.status === "active" || (current.status === "starting" && current.bootId === bootId))) {
                      throw new Error("This session has no active Agent Crew issue assignment.");
                    }
                    if (current.issueUpdate?.status === "needs-inspection" || current.issueUpdate?.status === "writing" ||
                        current.issueUpdate?.status === "abandoned") {
                      throw new Error("An earlier issue body update needs operator inspection before another write.");
                    }
                    return { ...current, issueUpdate: pending };
                  });
                  try {
                    const updated = await issueProvider.updateIssueBody(
                      assignment.repository,
                      assignment.number,
                      params.body,
                      assertCurrent,
                    );
                    assertCurrent();
                    await patchJob(issue, (current) => {
                      if (current.issueUpdate?.operationId !== pending.operationId) {
                        throw new Error("Issue update operation changed; operator inspection is required.");
                      }
                      const completed: Job = { ...current, updatedAt: new Date().toISOString() };
                      delete completed.issueUpdate;
                      return completed;
                    });
                    return { status: "updated", issue: updated };
                  } catch (error) {
                    const uncertain = !(error instanceof GitHubIssueError) ||
                      (error instanceof GitHubIssueError && error.code === "GITHUB_WRITE_UNCERTAIN");
                    if (uncertain) {
                      await patchJob(issue, (current) => ({
                        ...current,
                        issueUpdate: { ...pending, status: "needs-inspection", updatedAt: new Date().toISOString() },
                      }));
                      throw new Error("Issue body update outcome is uncertain; operator inspection is required.", { cause: error });
                    }
                    await patchJob(issue, (current) => {
                      if (current.issueUpdate?.operationId !== pending.operationId) return current;
                      const failed: Job = { ...current, updatedAt: new Date().toISOString() };
                      delete failed.issueUpdate;
                      return failed;
                    });
                    throw error;
                  }
                } finally {
                  activeIssueUpdates.delete(pending.operationId);
                }
              });
              const details = result;
              return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
            },
          };
          return [readTool, updateTool];
        },
      }, { names: ["agent_crew_issue_read", "agent_crew_issue_update"] });

    api.registerTool({
      name: "agent_crew_environment",
      label: "Agent Crew environment",
      description: "Read Agent Crew plugin environment",
      parameters: Type.Object({}, { additionalProperties: false }),
      outputSchema: Type.Object({ status: Type.String(), environment: Type.String() }, { additionalProperties: false }),
      execute() {
        const details = { status: "ready", environment: config.environment };
        return Promise.resolve({ content: [{ type: "text" as const, text: JSON.stringify(details) }], details });
      },
    });
  },
});
