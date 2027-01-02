import fs from 'fs/promises';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'os';

import { ApiClient } from '@/api/api';
import { TrackedSession } from './types';
import { RunnerState, Metadata } from '@/api/types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/rpcTypes';
import { LOG_RETENTION_MS, logger, pruneLogFiles } from '@/ui/logger';
import { authAndSetupMachineIfNeeded } from '@/ui/auth';
import { configuration } from '@/configuration';
import packageJson from '../../package.json';
import { getEnvironmentInfo } from '@/ui/doctor';
import { spawnHappyCLI } from '@/utils/spawnHappyCLI';
import { stripHubProductionEnv } from '@/utils/sanitizeChildEnv';
import { writeRunnerState, RunnerLocallyPersistedState, readRunnerState, acquireRunnerLock, releaseRunnerLock } from '@/persistence';
import { getCliArgs } from '@/utils/cliArgs';
import { getProcessStartMarker, isProcessAlive, isWindows, killProcess, killProcessByChildProcess, killProcessTreeByPid } from '@/utils/process';
import { buildChildExitNotices, type ChildExitNotice } from './childExitNotice';
import {
  buildSystemdScopeConfig,
  detectChildExitOomReason,
  invalidateSystemdScopeProbeCache,
  isSystemdScopeLauncherError,
  probeSystemdUserScope,
  readProcessCgroupPath,
  readProcessSystemdScope,
  stopSystemdScope,
  type SystemdScopeConfig
} from './systemdScope';
import { PERMISSION_MODES } from '@hapi/protocol/modes';
import { RUNNER_CAPABILITIES } from '@hapi/protocol';
import { withRetry } from '@/utils/time';
import { isRetryableConnectionError } from '@/utils/errorUtils';

import { cleanupRunnerState, getInstalledCliMtimeMs, isRunnerRunningCurrentlyInstalledHappyVersion, stopRunner, waitForRunnerHandoff } from './controlClient';
import { startRunnerControlServer } from './controlServer';
import { createWorktree, fetchBaseRef, removeWorktree, teardownWorktree, type WorktreeInfo } from './worktree';
import { loadDugongConfig, type WorktreeSetupResult } from './worktreeSetup';
import {
  clearSecretCache,
  redactSecrets,
  resolvePrimaryRepoKey,
  resolveProjectSecrets
} from './secretResolver';
import { checkWorktreeDiskQuota } from './diskQuota';
import { validateWorkspaceDirectory } from './validateWorkspaceDirectory';
import { join } from 'path';
import { buildMachineMetadata } from '@/agent/sessionFactory';
import { resolveWorkspaceRoots } from '@/utils/workspaceRoot';
import { hashRunnerCliApiToken, hashRunnerExtraHeaders } from './runnerIdentity';
import { scheduleCursorModelsPrewarm } from '@/modules/common/cursorModelsPrewarm';
import { isLinkedGitWorktree } from '@/utils/isLinkedGitWorktree';
import {
  MANAGED_ACCOUNT_ID_ENV,
  prepareManagedAccountForLaunch,
  selectHealthyAccountForLaunch,
  SYSTEM_DEFAULT_ACCOUNT_ID,
  type AccountLaunchSelection,
  type AccountPoolOptions,
  type AccountPoolProvider
} from '@/agent/accountPool';

function logCreatedWorktree(info: WorktreeInfo, setup: WorktreeSetupResult | undefined): void {
  logger.debug(`[RUNNER RUN] Created worktree ${info.worktreePath} (branch ${info.branch})`, {
    sharedDirectories: setup?.sharedDirectories.length ?? 0,
    copiedPaths: setup?.copiedPaths.length ?? 0,
    setupPolicy: setup?.setupPolicy,
    setupOutcome: setup?.setupOutcome
  });
}

type RunnerAccountLaunchResolution =
  | { ok: true; extraEnv: Record<string, string>; selection: AccountLaunchSelection | null }
  | { ok: false; errorMessage: string };

function resolveRunnerAccountLaunchEnv(
  agent: string,
  options: Pick<SpawnSessionOptions, 'token' | 'accountId' | 'excludeAccountId' | 'hotSwapAccount' | 'resumeSessionId'>,
  poolOptions?: AccountPoolOptions
): RunnerAccountLaunchResolution {
  if ((agent !== 'codex' && agent !== 'claude') || options.token) {
    return { ok: true, extraEnv: {}, selection: null };
  }
  const provider: AccountPoolProvider = agent;
  const selection = selectHealthyAccountForLaunch({
    ...poolOptions,
    provider,
    preferredAccountId: options.accountId,
    excludeAccountIds: options.excludeAccountId ? [options.excludeAccountId] : undefined,
    requireHotSwap: options.hotSwapAccount === true
  });

  if (!selection.accountId) {
    if (options.hotSwapAccount === true) {
      return {
        ok: false,
        errorMessage: `No healthy alternate ${provider} account available for hot-swap (${selection.reason})`
      };
    }
    logger.debug(
      `[RUNNER RUN] No healthy ${provider} managed account available (${selection.reason}); falling back to host default`
    );
    return { ok: true, extraEnv: {}, selection };
  }

  if (selection.accountId !== SYSTEM_DEFAULT_ACCOUNT_ID) {
    const prepared = prepareManagedAccountForLaunch({
      ...poolOptions,
      provider,
      accountId: selection.accountId,
      sourceAccountId: selection.hotSwappedFrom ?? options.excludeAccountId ?? null,
      resumeSessionId: options.resumeSessionId ?? null
    });
    if (prepared.mirror?.warning) {
      logger.debug(`[RUNNER RUN] ${prepared.mirror.warning}`);
    }
  }

  if (selection.hotSwappedFrom) {
    logger.debug(
      `[RUNNER RUN] Hot-swapped ${provider} account from ${selection.hotSwappedFrom} to ${selection.accountId}`
    );
  } else if (selection.accountId !== SYSTEM_DEFAULT_ACCOUNT_ID) {
    logger.debug(`[RUNNER RUN] Launching ${provider} session with managed account ${selection.accountId}`);
  }

  return { ok: true, extraEnv: selection.envPatch, selection };
}

export const resolveRunnerAccountLaunchEnvForTests = resolveRunnerAccountLaunchEnv;

const RUNNER_PROTECTED_SECRET_ENV_KEYS = new Set<string>([
  'DUGONG_HOME',
  'DUGONG_API_URL',
  'CLI_API_TOKEN',
  'DUGONG_EXTRA_HEADERS_JSON',
  MANAGED_ACCOUNT_ID_ENV
]);

async function resolveRunnerProjectSecretEnv(
  configDir: string,
  primaryRepoRoot: string | null,
  options?: { baseDir?: string; bypassCache?: boolean }
): Promise<{ secretEnv: Record<string, string>; secretValues: string[] }> {
  const config = await loadDugongConfig(configDir);
  const secretSpecs = config?.secrets;
  if (!secretSpecs || secretSpecs.length === 0) {
    return { secretEnv: {}, secretValues: [] };
  }

  const repoRoot = primaryRepoRoot ?? (await resolvePrimaryRepoKey(configDir));
  const resolved = await resolveProjectSecrets({
    repoRoot,
    secretSpecs,
    ...(options?.baseDir ? { baseDir: options.baseDir } : {}),
    ...(options?.bypassCache ? { bypassCache: options.bypassCache } : {})
  });

  const secretEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(resolved.env)) {
    if (RUNNER_PROTECTED_SECRET_ENV_KEYS.has(key)) {
      logger.warn(`[RUNNER RUN] Ignoring project secret overriding protected runner env key: ${key}`);
      continue;
    }
    secretEnv[key] = value;
  }

  for (const status of resolved.statuses) {
    if (status.status !== 'ready') {
      const detail = status.error ? ` (${status.error})` : '';
      logger.warn(
        `[RUNNER RUN] Project secret ${status.name} is ${status.status}${detail}; run "dugong secrets check" to inspect.`
      );
    }
  }

  return { secretEnv, secretValues: Object.values(secretEnv) };
}

export const resolveRunnerProjectSecretEnvForTests = resolveRunnerProjectSecretEnv;

function appendRedactedStderrTail(
  current: string,
  text: string,
  maxChars: number,
  redactValues?: readonly string[]
): string {
  const rawCombined = current + text;
  const sanitized = redactValues && redactValues.length > 0 ? redactSecrets(rawCombined, redactValues) : rawCombined;
  return sanitized.length > maxChars ? sanitized.slice(-maxChars) : sanitized;
}

/**
 * Deduplicates a preallocated HAPI-row spawn only while its child is alive.
 * A lost acknowledgement can retry safely, but a later resume after that
 * child exits must be allowed to start a new child for the same HAPI row.
 */
export type SpawnDeduplicator = ((options: SpawnSessionOptions) => Promise<SpawnSessionResult>) & {
  recoverChild: (existingSessionId: string, result: SpawnSessionResult) => void
  markChildAlive: (existingSessionId: string) => void
  markChildStopping: (existingSessionId: string) => void
  onChildExited: (existingSessionId: string) => void
}

export function createSpawnDeduplicator(
  spawnOnce: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>
): SpawnDeduplicator {
  const completedOrInFlight = new Map<string, Promise<SpawnSessionResult>>();
  const childState = new Map<string, 'alive' | 'stopping'>();

  const dedupe = async (options: SpawnSessionOptions): Promise<SpawnSessionResult> => {
    const key = options.existingSessionId;
    if (!key) {
      return await spawnOnce(options);
    }
    const existing = completedOrInFlight.get(key);
    if (existing) {
      return await existing;
    }

    const task = spawnOnce(options);
    completedOrInFlight.set(key, task);
    task.then((result) => {
      // A failure before a PID exists can retry immediately. Once startRunner
      // has registered a child PID, keep its result until exit/stale detection
      // confirms that the child is gone.
      if (result.type !== 'success' && !childState.has(key) && completedOrInFlight.get(key) === task) {
        completedOrInFlight.delete(key);
      }
    }, () => {
      if (!childState.has(key) && completedOrInFlight.get(key) === task) {
        completedOrInFlight.delete(key);
      }
    });
    return await task;
  };
  dedupe.recoverChild = (existingSessionId: string, result: SpawnSessionResult) => {
    childState.set(existingSessionId, 'alive');
    completedOrInFlight.set(existingSessionId, Promise.resolve(result));
  };
  dedupe.markChildAlive = (existingSessionId: string) => {
    childState.set(existingSessionId, 'alive');
  };
  dedupe.markChildStopping = (existingSessionId: string) => {
    if (childState.has(existingSessionId)) {
      childState.set(existingSessionId, 'stopping');
    }
  };
  dedupe.onChildExited = (existingSessionId: string) => {
    childState.delete(existingSessionId);
    completedOrInFlight.delete(existingSessionId);
  };
  return dedupe;
}

export function classifyRecoveredProcessGeneration(
  processAlive: boolean,
  currentMarker: string | null,
  persistedMarker: string
): 'verified' | 'quarantined' | 'exited' {
  if (!processAlive) return 'exited';
  if (currentMarker === null) return 'quarantined';
  return currentMarker === persistedMarker ? 'verified' : 'exited';
}

/**
 * Hold a recovered child's spawn result in the dedupe, and remember which PID
 * releases it. The two go together: a dedupe entry with no PID mapping is
 * never released, so once that child exits every later resume of the same
 * session is answered from the stale entry -- "success", with nothing spawned.
 * Fresh spawns persisted at their webhook reach this from the heartbeat, which
 * is how a reopened session came back as "failed to become active".
 */
export function recoverSpawnDedupe(
  pid: number,
  sessionId: string,
  result: SpawnSessionResult,
  existingSessionIdByChildPid: Map<number, string>,
  spawnSession: SpawnDeduplicator
): void {
  existingSessionIdByChildPid.set(pid, sessionId);
  spawnSession.recoverChild(sessionId, result);
}

export function releaseRecoveredSpawnDedupe(
  pid: number,
  existingSessionIdByChildPid: Map<number, string>,
  spawnSession: SpawnDeduplicator
): void {
  const existingSessionId = existingSessionIdByChildPid.get(pid);
  if (!existingSessionId) return;
  spawnSession.onChildExited(existingSessionId);
  existingSessionIdByChildPid.delete(pid);
}

export function drainChildStdout(child: ChildProcess): void {
  // The CLI logger writes info and warnings to stdout. When nothing reads a
  // child's stdout pipe, a wrapper that logs enough blocks once the pipe
  // buffer fills and stops answering reopens. The runner does not need the
  // output, so keep the pipe flowing and discard it.
  child.stdout?.on('data', () => {});
}

type ScopeInfoRecord = {
  unitName?: string;
  cgroupPath?: string;
};

type PersistedResumeProcessRecord = {
  requestedSessionId: string;
  confirmedSessionId?: string;
  pid: number;
  processStartMarker: string;
  systemdScopeUnit?: string;
  cgroupPath?: string;
};

type SpawnAttemptOutcome =
  | {
      kind: 'result';
      result: SpawnSessionResult;
      pid?: number;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }
  | {
      kind: 'scope-fallback';
      reason: string;
    };

function enrichRecoveredScopeInfo(
  pid: number,
  record: PersistedResumeProcessRecord,
  pidToScopeInfo: Map<number, ScopeInfoRecord>
): void {
  const liveScope = (!record.systemdScopeUnit || !record.cgroupPath)
    ? readProcessSystemdScope(pid)
    : null;
  if (liveScope) {
    record.systemdScopeUnit ??= liveScope.unitName;
    record.cgroupPath ??= liveScope.cgroupPath;
  }
  if (record.systemdScopeUnit || record.cgroupPath) {
    pidToScopeInfo.set(pid, {
      unitName: record.systemdScopeUnit,
      cgroupPath: record.cgroupPath
    });
  }
}

function captureWebhookLiveScope(
  pid: number,
  session: TrackedSession,
  pidToScopeInfo: Map<number, ScopeInfoRecord>
): void {
  const liveScope = readProcessSystemdScope(pid);
  const liveCgroupPath = liveScope?.cgroupPath ?? readProcessCgroupPath(pid) ?? undefined;
  if (liveScope?.unitName && !session.systemdScopeUnit) {
    session.systemdScopeUnit = liveScope.unitName;
  }
  if (liveCgroupPath) {
    session.cgroupPath = liveCgroupPath;
  }
  if (session.systemdScopeUnit || session.cgroupPath) {
    pidToScopeInfo.set(pid, {
      unitName: session.systemdScopeUnit,
      cgroupPath: session.cgroupPath
    });
  }
}

async function stopProcessAndScope(
  pid: number,
  preferredScopeUnit: string | undefined,
  pidToScopeInfo: Map<number, ScopeInfoRecord>,
  killTree: () => Promise<boolean>
): Promise<boolean> {
  const scopeUnit = preferredScopeUnit ?? pidToScopeInfo.get(pid)?.unitName ?? readProcessSystemdScope(pid)?.unitName;
  const treeStopped = await killTree();
  const scopeStopped = scopeUnit ? await stopSystemdScope(scopeUnit) : false;
  return treeStopped || (scopeStopped && !isProcessAlive(pid));
}

function stopLingeringScopeIfAny(
  pid: number,
  preferredScopeUnit: string | undefined,
  pidToScopeInfo: Map<number, ScopeInfoRecord>
): void {
  const scopeUnit = preferredScopeUnit ?? pidToScopeInfo.get(pid)?.unitName;
  if (scopeUnit) {
    void stopSystemdScope(scopeUnit);
  }
}

function dispatchUnexpectedChildExit(input: {
  pid: number;
  exitTime: number;
  scopeUnit?: string;
  cgroupPath?: string;
  exitInfo?: { exitCode?: number | null; signal?: NodeJS.Signals | null };
  baseNoticeInput: Parameters<typeof buildChildExitNotices>[0];
  reportChildExitToHub: ((notice: ChildExitNotice) => void) | null;
}): void {
  const { pid, exitTime, scopeUnit, cgroupPath, exitInfo, baseNoticeInput, reportChildExitToHub } = input;
  const baselineNotices = buildChildExitNotices(baseNoticeInput, { time: exitTime, intentional: false });
  if (baselineNotices.length === 0) return;

  const isSigkill = exitInfo?.signal === 'SIGKILL' || exitInfo?.exitCode === 137;
  const shouldInspectOom = process.platform === 'linux'
    && Boolean(scopeUnit || cgroupPath)
    && (isSigkill || exitInfo === undefined);

  const emitFallback = () => {
    const notices = isSigkill
      ? buildChildExitNotices({
          ...baseNoticeInput,
          reason: 'sigkill',
          detail: scopeUnit ? `SIGKILL, scope=${scopeUnit}` : 'SIGKILL'
        }, { time: exitTime, intentional: false })
      : baselineNotices;
    for (const notice of notices) reportChildExitToHub?.({ ...notice, time: exitTime });
  };

  if (!shouldInspectOom) {
    emitFallback();
    return;
  }

  void detectChildExitOomReason({
    unitName: scopeUnit,
    cgroupPath,
    exitCode: exitInfo?.exitCode,
    signal: exitInfo?.signal
  }).then((diagnosis) => {
    if (diagnosis.reason === 'oom') {
      logger.debug(`[RUNNER RUN] Confirmed OOM kill for PID ${pid} (${diagnosis.detail ?? 'oom'})`);
    }
    const notices = buildChildExitNotices({
      ...baseNoticeInput,
      ...(diagnosis.reason ? { reason: diagnosis.reason } : {}),
      ...(diagnosis.detail ? { detail: diagnosis.detail } : {})
    }, { time: exitTime, intentional: false });
    for (const notice of notices) reportChildExitToHub?.({ ...notice, time: exitTime });
  }).catch((error) => {
    logger.debug(`[RUNNER RUN] Failed to inspect OOM state for PID ${pid}:`, error);
    emitFallback();
  });
}

function formatWebhookFailureMessage(input: {
  reason: 'timeout' | 'exit-before-webhook' | 'process-error-before-webhook';
  pid: number;
  webhookTimeoutMs: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
}): string {
  const { reason, pid, webhookTimeoutMs, exitCode, signal, stderrTail } = input;
  let message = reason === 'exit-before-webhook'
    ? `Session process exited before webhook for PID ${pid}`
    : reason === 'process-error-before-webhook'
      ? `Session process error before webhook for PID ${pid}`
      : `Session webhook timeout for PID ${pid} after ${webhookTimeoutMs}ms`;

  if (exitCode !== null) {
    message += ` (exit code ${exitCode})`;
  } else if (signal) {
    message += ` (signal ${signal})`;
  }

  if (reason === 'timeout') {
    message += '. Adjust DUGONG_RUNNER_WEBHOOK_TIMEOUT_MS on the runner host and restart the runner to change this wait';
  }

  const trimmedTail = stderrTail.trim();
  if (trimmedTail) {
    const compactTail = trimmedTail.replace(/\s+/g, ' ');
    const tailForMessage = compactTail.length > 800 ? compactTail.slice(-800) : compactTail;
    message += `. stderr: ${tailForMessage}`;
  }
  return message;
}

function waitForStderrDrainBeforeFinalize(
  stderrStream: ChildProcess['stderr'],
  finalize: () => void
): void {
  if (!stderrStream || typeof stderrStream.once !== 'function' || stderrStream.readableEnded) {
    finalize();
    return;
  }
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    clearTimeout(drainTimer);
    stderrStream.removeListener('end', done);
    stderrStream.removeListener('close', done);
    finalize();
  };
  const drainTimer = setTimeout(done, 50);
  stderrStream.once('end', done);
  stderrStream.once('close', done);
}

interface SessionSpawnAttemptContext {
  args: string[];
  spawnDirectory: string;
  directory: string;
  directoryCreated: boolean;
  childEnv: NodeJS.ProcessEnv;
  redactValues?: readonly string[];
  options: SpawnSessionOptions;
  webhookTimeoutMs: number;
  worktreeInfo: WorktreeInfo | null;
  cleanupWorktree: () => Promise<void>;
  formatSpawnError: (error: unknown) => string;
  setHappyProcess: (proc: ReturnType<typeof spawnHappyCLI>) => void;
  invalidateVerifiedExit: (id: string) => void;
  existingSessionIdByChildPid: Map<number, string>;
  spawnSession: SpawnDeduplicator;
  pidToTrackedSession: Map<number, TrackedSession>;
  pidToScopeInfo: Map<number, ScopeInfoRecord>;
  pidToAwaiter: Map<number, (session: TrackedSession) => void>;
  pidToErrorAwaiter: Map<number, (errorMessage: string) => void>;
  pidToRequestedSessionId: Map<number, string>;
  pidToConfirmedSessionId: Map<number, string>;
  persistedResumeProcesses: Map<number, PersistedResumeProcessRecord>;
  persistResumeProcesses: () => void;
  onChildExited: (pid: number, exitInfo?: { exitCode?: number | null; signal?: NodeJS.Signals | null }) => void;
}

async function runSingleSessionSpawnAttempt(
  ctx: SessionSpawnAttemptContext,
  attemptScope?: SystemdScopeConfig
): Promise<SpawnAttemptOutcome> {
  const MAX_TAIL_CHARS = 4000;
  let stderrTail = '';
  const spawnedProcess = spawnHappyCLI(ctx.args, {
    cwd: ctx.spawnDirectory,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: ctx.childEnv,
    ...(attemptScope ? { systemdScope: attemptScope } : {})
  });
  ctx.setHappyProcess(spawnedProcess);

  spawnedProcess.stderr?.on('data', (chunk: Buffer | string) => {
    const text = chunk.toString();
    if (!text) return;
    stderrTail = appendRedactedStderrTail(stderrTail, text, MAX_TAIL_CHARS, ctx.redactValues);
  });
  drainChildStdout(spawnedProcess);

  let spawnErrorBeforePidCheck: Error | null = null;
  const captureSpawnError = (error: Error) => {
    spawnErrorBeforePidCheck = error;
  };
  spawnedProcess.once('error', captureSpawnError);

  if (!spawnedProcess.pid) {
    await new Promise((resolve) => setImmediate(resolve));
    if (attemptScope) {
      const reason = spawnErrorBeforePidCheck
        ? ctx.formatSpawnError(spawnErrorBeforePidCheck)
        : 'no PID returned from systemd-run';
      return { kind: 'scope-fallback', reason };
    }
    const details = [`cwd=${ctx.spawnDirectory}`];
    if (spawnErrorBeforePidCheck) details.push(ctx.formatSpawnError(spawnErrorBeforePidCheck));
    const errorMessage = `Failed to spawn dugong process - no PID returned (${details.join('; ')})`;
    logger.debug('[RUNNER RUN] Failed to spawn process - no PID returned', spawnErrorBeforePidCheck ?? null);
    return { kind: 'result', result: { type: 'error', errorMessage }, exitCode: null, signal: null };
  }
  spawnedProcess.removeListener('error', captureSpawnError);

  for (const id of [ctx.options.sessionId, ctx.options.existingSessionId]) {
    if (id) ctx.invalidateVerifiedExit(id);
  }

  const pid = spawnedProcess.pid;
  if (ctx.options.existingSessionId) {
    ctx.existingSessionIdByChildPid.set(pid, ctx.options.existingSessionId);
    ctx.spawnSession.markChildAlive(ctx.options.existingSessionId);
  }
  ctx.invalidateVerifiedExit(`PID-${pid}`);
  logger.debug(
    attemptScope
      ? `[RUNNER RUN] Spawned process with PID ${pid} in systemd scope ${attemptScope.unitName}`
      : `[RUNNER RUN] Spawned process with PID ${pid}`
  );

  const requestedSessionId = ctx.options.existingSessionId ?? ctx.options.sessionId;
  ctx.pidToTrackedSession.set(pid, {
    startedBy: 'runner',
    pid,
    requestedHappySessionId: requestedSessionId,
    childProcess: spawnedProcess,
    systemdScopeUnit: attemptScope?.unitName,
    directoryCreated: ctx.directoryCreated,
    message: ctx.directoryCreated ? `The path '${ctx.directory}' did not exist. We created a new folder and spawned a new session there.` : undefined
  });
  if (attemptScope) {
    ctx.pidToScopeInfo.set(pid, { unitName: attemptScope.unitName });
  }
  if (requestedSessionId) {
    ctx.pidToRequestedSessionId.set(pid, requestedSessionId);
    const processStartMarker = getProcessStartMarker(pid);
    if (processStartMarker) {
      ctx.persistedResumeProcesses.set(pid, {
        requestedSessionId,
        pid,
        processStartMarker,
        systemdScopeUnit: attemptScope?.unitName
      });
      ctx.persistResumeProcesses();
    }
  }

  return await awaitSessionWebhookOrExit(ctx, spawnedProcess, pid, () => stderrTail, attemptScope);
}

function awaitSessionWebhookOrExit(
  ctx: SessionSpawnAttemptContext,
  spawnedProcess: ReturnType<typeof spawnHappyCLI>,
  pid: number,
  getStderrTail: () => string,
  attemptScope?: SystemdScopeConfig
): Promise<SpawnAttemptOutcome> {
  let observedExitCode: number | null = null;
  let observedExitSignal: NodeJS.Signals | null = null;
  let triggerScopeFallback: ((reason: string) => void) | null = null;

  const logStderrTail = () => {
    const trimmed = getStderrTail().trim();
    if (trimmed) logger.debug('[RUNNER RUN] Child stderr tail', trimmed);
  };
  const failureMessage = (reason: 'timeout' | 'exit-before-webhook' | 'process-error-before-webhook') =>
    formatWebhookFailureMessage({
      reason,
      pid,
      webhookTimeoutMs: ctx.webhookTimeoutMs,
      exitCode: observedExitCode,
      signal: observedExitSignal,
      stderrTail: getStderrTail()
    });
  const cleanupAbortedScopeAttempt = () => {
    if (ctx.existingSessionIdByChildPid.get(pid) === ctx.options.existingSessionId) {
      ctx.existingSessionIdByChildPid.delete(pid);
    }
    ctx.pidToTrackedSession.delete(pid);
    ctx.pidToScopeInfo.delete(pid);
    ctx.pidToAwaiter.delete(pid);
    ctx.pidToErrorAwaiter.delete(pid);
    ctx.pidToRequestedSessionId.delete(pid);
    ctx.pidToConfirmedSessionId.delete(pid);
    if (ctx.persistedResumeProcesses.delete(pid)) ctx.persistResumeProcesses();
  };

  spawnedProcess.on('exit', (code, signal) => {
    observedExitCode = typeof code === 'number' ? code : null;
    observedExitSignal = signal ?? null;
    logger.debug(`[RUNNER RUN] Child PID ${pid} exited with code ${code}, signal ${signal}`);

    const finalizeExit = () => {
      if (code !== 0 || signal) logStderrTail();
      if (attemptScope && triggerScopeFallback && isSystemdScopeLauncherError(getStderrTail(), observedExitCode, observedExitSignal)) {
        const fallback = triggerScopeFallback;
        triggerScopeFallback = null;
        cleanupAbortedScopeAttempt();
        fallback(getStderrTail().trim());
        return;
      }
      const errorAwaiter = ctx.pidToErrorAwaiter.get(pid);
      if (errorAwaiter) {
        ctx.pidToErrorAwaiter.delete(pid);
        ctx.pidToAwaiter.delete(pid);
        errorAwaiter(failureMessage('exit-before-webhook'));
      }
      ctx.onChildExited(pid, { exitCode: observedExitCode, signal: observedExitSignal });
    };

    const shouldWaitDrain = Boolean(
      attemptScope
      && triggerScopeFallback
      && observedExitSignal === null
      && observedExitCode !== null
      && observedExitCode !== 0
      && getStderrTail().trim().length === 0
    );
    if (shouldWaitDrain) {
      waitForStderrDrainBeforeFinalize(spawnedProcess.stderr, finalizeExit);
      return;
    }
    finalizeExit();
  });

  spawnedProcess.on('error', (error) => {
    logger.debug('[RUNNER RUN] Child process error:', error);
    const errorAwaiter = ctx.pidToErrorAwaiter.get(pid);
    if (errorAwaiter) {
      ctx.pidToErrorAwaiter.delete(pid);
      ctx.pidToAwaiter.delete(pid);
      errorAwaiter(failureMessage('process-error-before-webhook'));
    }
    if (!isProcessAlive(pid)) {
      ctx.onChildExited(pid, { exitCode: observedExitCode, signal: observedExitSignal });
    }
  });

  logger.debug(`[RUNNER RUN] Waiting for session webhook for PID ${pid}`);

  return new Promise<SpawnAttemptOutcome>((resolve) => {
    const timeout = setTimeout(() => {
      triggerScopeFallback = null;
      ctx.pidToAwaiter.delete(pid);
      ctx.pidToErrorAwaiter.delete(pid);
      ctx.pidToTrackedSession.delete(pid);
      void killProcessByChildProcess(spawnedProcess);
      if (attemptScope) void stopSystemdScope(attemptScope.unitName);
      if (ctx.worktreeInfo) {
        spawnedProcess.once('exit', () => { void ctx.cleanupWorktree(); });
      }
      logger.debug(`[RUNNER RUN] Session webhook timeout for PID ${pid}`);
      logStderrTail();
      resolve({
        kind: 'result',
        result: { type: 'error', errorMessage: failureMessage('timeout') },
        pid,
        exitCode: observedExitCode,
        signal: observedExitSignal
      });
    }, ctx.webhookTimeoutMs);

    triggerScopeFallback = (reason: string) => {
      clearTimeout(timeout);
      resolve({ kind: 'scope-fallback', reason });
    };
    ctx.pidToAwaiter.set(pid, (completedSession) => {
      clearTimeout(timeout);
      triggerScopeFallback = null;
      ctx.pidToErrorAwaiter.delete(pid);
      logger.debug(`[RUNNER RUN] Session ${completedSession.happySessionId} fully spawned with webhook`);
      resolve({
        kind: 'result',
        result: { type: 'success', sessionId: completedSession.happySessionId! },
        pid,
        exitCode: observedExitCode,
        signal: observedExitSignal
      });
    });
    ctx.pidToErrorAwaiter.set(pid, (errorMessage) => {
      clearTimeout(timeout);
      triggerScopeFallback = null;
      resolve({
        kind: 'result',
        result: { type: 'error', errorMessage },
        pid,
        exitCode: observedExitCode,
        signal: observedExitSignal
      });
    });
  });
}

async function launchSessionWithScopeFallback(
  ctx: SessionSpawnAttemptContext
): Promise<SpawnAttemptOutcome> {
  const scopeProbe = await probeSystemdUserScope();
  const initialScope = scopeProbe.available
    ? buildSystemdScopeConfig({ sessionHint: ctx.options.existingSessionId ?? ctx.options.sessionId })
    : undefined;
  let outcome = await runSingleSessionSpawnAttempt(ctx, initialScope);
  if (outcome.kind === 'scope-fallback') {
    logger.debug(
      `[RUNNER RUN] systemd-run scope launch failed (${outcome.reason}); disabling scope isolation and falling back to direct spawn`
    );
    invalidateSystemdScopeProbeCache(outcome.reason);
    outcome = await runSingleSessionSpawnAttempt(ctx, undefined);
  }
  return outcome;
}

export async function startRunner(options: { workspaceRoots?: string[] } = {}): Promise<void> {
  // We don't have cleanup function at the time of server construction
  // Control flow is:
  // 1. Create promise that will resolve when shutdown is requested
  // 2. Setup signal handlers to resolve this promise with the source of the shutdown
  // 3. Once our setup is complete - if all goes well - we await this promise
  // 4. When it resolves we can cleanup and exit
  //
  // In case the setup malfunctions - our signal handlers will not properly
  // shut down. We will force exit the process with code 1.
  let requestShutdown: (source: 'dugong-app' | 'dugong-cli' | 'os-signal' | 'exception' | 'upgrade', errorMessage?: string) => void;
  let resolvesWhenShutdownRequested = new Promise<({ source: 'dugong-app' | 'dugong-cli' | 'os-signal' | 'exception' | 'upgrade', errorMessage?: string })>((resolve) => {
    requestShutdown = (source, errorMessage) => {
      logger.debug(`[RUNNER RUN] Requesting shutdown (source: ${source}, errorMessage: ${errorMessage})`);

      // Fallback - in case startup malfunctions - we will force exit the process with code 1
      setTimeout(async () => {
        logger.debug('[RUNNER RUN] Startup malfunctioned, forcing exit with code 1');

        // Give time for logs to be flushed
        await new Promise(resolve => setTimeout(resolve, 100))

        process.exit(1);
      }, 1_000);

      // Start graceful shutdown
      resolve({ source, errorMessage });
    };
  });

  // Setup signal handlers
  process.on('SIGINT', () => {
    logger.debug('[RUNNER RUN] Received SIGINT');
    requestShutdown('os-signal');
  });

  process.on('SIGTERM', () => {
    logger.debug('[RUNNER RUN] Received SIGTERM');
    requestShutdown('os-signal');
  });

  if (isWindows()) {
    process.on('SIGBREAK', () => {
      logger.debug('[RUNNER RUN] Received SIGBREAK');
      requestShutdown('os-signal');
    });
  }

  process.on('uncaughtException', (error) => {
    logger.debug('[RUNNER RUN] FATAL: Uncaught exception', error);
    logger.debug(`[RUNNER RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('unhandledRejection', (reason, promise) => {
    logger.debug('[RUNNER RUN] FATAL: Unhandled promise rejection', reason);
    logger.debug(`[RUNNER RUN] Rejected promise:`, promise);
    const error = reason instanceof Error ? reason : new Error(`Unhandled promise rejection: ${reason}`);
    logger.debug(`[RUNNER RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('exit', (code) => {
    logger.debug(`[RUNNER RUN] Process exiting with code: ${code}`);
  });

  process.on('beforeExit', (code) => {
    logger.debug(`[RUNNER RUN] Process about to exit with code: ${code}`);
  });

  logger.debug('[RUNNER RUN] Starting runner process...');
  logger.debugLargeJson('[RUNNER RUN] Environment', getEnvironmentInfo());

  // Detect authorized handoff from a parent runner doing the
  // mtime-drift self-restart (see heartbeat block below). The parent sets
  // DUGONG_RUNNER_HANDOFF_FROM_PID=<parent_pid> on the spawned child's env;
  // if it matches the live state pid, we are the explicit replacement and
  // must NOT trigger `stopRunner()` (parent will voluntarily release the
  // lock and exit once it sees our pid in state).
  //
  // Codex review #814 [Major] on run.ts:892 -- previously the child
  // unconditionally called `stopRunner()` before acquiring the lock or
  // writing its own state. `/stop` resolved the parent's shutdown,
  // deleted runner.state.json, and released the lock BEFORE the child
  // had committed itself; if the child then failed (lock contention,
  // auth error, anything between stopRunner and writeRunnerState), the
  // machine went offline with no runner at all.
  //
  // New protocol:
  //   - Parent: spawn child with DUGONG_RUNNER_HANDOFF_FROM_PID env, then
  //     release lock, then wait for state.pid to change to a different
  //     live pid. On wait-timeout the parent re-acquires the lock and
  //     defers retry; on wait-success the parent clearInterval + exit.
  //   - Child: detect env, skip stopRunner(), skip the version-match
  //     early-exit, acquire the lock with a longer retry window (parent
  //     releases asynchronously, so we may need to wait).
  const handoffFromPidRaw = process.env.DUGONG_RUNNER_HANDOFF_FROM_PID;
  const handoffFromPid = handoffFromPidRaw ? Number(handoffFromPidRaw) : NaN;
  let isAuthorizedHandoff = false;
  if (Number.isFinite(handoffFromPid) && handoffFromPid > 0) {
    const existingState = await readRunnerState();
    if (existingState?.pid === handoffFromPid && isProcessAlive(handoffFromPid)) {
      isAuthorizedHandoff = true;
      logger.debug(`[RUNNER RUN] Authorized handoff from parent runner PID ${handoffFromPid}; skipping stopRunner() and version-match short-circuit`);
    } else {
      logger.debug(`[RUNNER RUN] DUGONG_RUNNER_HANDOFF_FROM_PID=${handoffFromPidRaw} set but no matching live parent in state (state.pid=${existingState?.pid ?? 'none'}); ignoring handoff signal`);
    }
  }

  if (!isAuthorizedHandoff) {
    // Check if already running
    // Check if running runner version matches current CLI version
    const runningRunnerVersionMatches = await isRunnerRunningCurrentlyInstalledHappyVersion();
    if (!runningRunnerVersionMatches) {
      logger.debug('[RUNNER RUN] Runner version mismatch detected, restarting runner with current CLI version');
      await stopRunner();
    } else {
      console.log('Runner already running with matching version');
      logger.discardLogFile();
      process.exit(0);
    }
  }

  // Acquire exclusive lock (proves runner is running).
  // In authorized-handoff mode the parent is still alive holding the lock
  // and will release it asynchronously once we are spawned, so wait longer
  // (30s) instead of giving up after the standard 1s. Outside handoff,
  // preserve the original 5x200ms = 1s "already running" semantics.
  const lockMaxAttempts = isAuthorizedHandoff ? 60 : 5;
  const lockDelayIncrementMs = isAuthorizedHandoff ? 500 : 200;
  const initialLockHandle = await acquireRunnerLock(lockMaxAttempts, lockDelayIncrementMs);
  if (!initialLockHandle) {
    logger.discardLogFile();
    process.exit(0);
  }
  // `let` because the heartbeat-restart handoff path below may release and
  // re-acquire it. After the null guard above, the initial handle is
  // non-null; the heartbeat path's failure branches either reassign to a
  // re-acquired handle or process.exit() before any subsequent release.
  let runnerLockHandle = initialLockHandle;

  // At this point we should be safe to startup the runner:
  // 1. Not have a stale runner state
  // 2. Should not have another runner process running

  try {
    // Ensure auth and machine registration BEFORE anything else
    const { machineId } = await authAndSetupMachineIfNeeded();
    logger.debug('[RUNNER RUN] Auth and machine setup complete');

    // Every CLI process writes its own log file; nothing else deletes them.
    const pruneLogs = () => {
      void pruneLogFiles().then((removed) => {
        if (removed > 0) {
          logger.debug(`[RUNNER RUN] Pruned ${removed} log files older than ${LOG_RETENTION_MS / 86_400_000} days`);
        }
      });
    };
    pruneLogs();
    setInterval(pruneLogs, 24 * 60 * 60_000).unref();

    // Setup state - key by PID
    const pidToTrackedSession = new Map<number, TrackedSession>();
    // Retained until actual child exit even if webhook timeout removes normal
    // tracking, so confirmed exit can be attributed to the requested HAPI row.
    const pidToRequestedSessionId = new Map<number, string>();
    const pidToConfirmedSessionId = new Map<number, string>();
    // Per-PID Linux systemd scope metadata retained across webhook timeouts and
    // runner restarts so stopSession and OOM exit inspection always know the unit.
    const pidToScopeInfo = new Map<number, { unitName?: string; cgroupPath?: string }>();
    // PIDs the runner is deliberately killing (archive/stop/switch), consumed
    // once when the exit is observed. Their exit must not be reported to the
    // hub as an unexpected child death: those flows already end the session
    // through the normal session-end / archive path.
    const intentionallyStoppedPids = new Set<number>();
    // Wired once the machine socket exists (see apiMachine.connect below).
    // Before that an unexpected child exit is not reported; the child's own
    // socket plus keep-alive expiry remain the hub-side backstop.
    let reportChildExitToHub: ((notice: ChildExitNotice) => void) | null = null;
    // Only actual observed child exits may create a stop-session tombstone.
    // Tracking loss (notably webhook timeout) is deliberately not evidence.
    const exitTombstoneFile = `${configuration.runnerStateFile}.verified-exits.json`;
    const verifiedExitTombstones = (() => {
      try {
        if (!existsSync(exitTombstoneFile)) return new Set<string>();
        const parsed = JSON.parse(readFileSync(exitTombstoneFile, 'utf8'));
        return new Set<string>(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string' && !value.startsWith('PID-')) : []);
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to load verified exit tombstones:', error);
        return new Set<string>();
      }
    })();
    // PID aliases are generation-local and must not survive runner restart,
    // because the OS may reuse a PID for an unrelated process.
    const verifiedPidExitTombstones = new Set<string>();
    const persistVerifiedExits = () => {
      const tmp = `${exitTombstoneFile}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify([...verifiedExitTombstones]));
        renameSync(tmp, exitTombstoneFile);
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to persist verified exit tombstones:', error);
      }
    };
    const rememberVerifiedExit = (id: string) => {
      if (id.startsWith('PID-')) {
        verifiedPidExitTombstones.add(id);
        return;
      }
      // Refreshing an existing key should also refresh its insertion order so
      // capacity eviction removes the oldest verified generation.
      verifiedExitTombstones.delete(id);
      verifiedExitTombstones.add(id);
      persistVerifiedExits();
    };
    const hasVerifiedExit = (id: string): boolean => {
      return id.startsWith('PID-')
        ? verifiedPidExitTombstones.has(id)
        : verifiedExitTombstones.has(id);
    };
    const invalidateVerifiedExit = (id: string) => {
      if (id.startsWith('PID-')) {
        verifiedPidExitTombstones.delete(id);
      } else if (verifiedExitTombstones.delete(id)) {
        persistVerifiedExits();
      }
    };

    const resumeProcessFile = `${configuration.runnerStateFile}.resume-processes.json`;
    const persistedResumeProcesses = (() => {
      try {
        if (!existsSync(resumeProcessFile)) return new Map<number, PersistedResumeProcessRecord>();
        const parsed = JSON.parse(readFileSync(resumeProcessFile, 'utf8'));
        const records = Array.isArray(parsed) ? parsed : [];
        return new Map<number, PersistedResumeProcessRecord>(records.flatMap((record): Array<[number, PersistedResumeProcessRecord]> => {
          const requestedSessionId = typeof record?.requestedSessionId === 'string'
            ? record.requestedSessionId
            : typeof record?.sessionId === 'string'
              ? record.sessionId
              : null;
          if (!requestedSessionId || typeof record.pid !== 'number' || typeof record.processStartMarker !== 'string') return [];
          return [[record.pid, {
            requestedSessionId,
            confirmedSessionId: typeof record.confirmedSessionId === 'string' ? record.confirmedSessionId : undefined,
            pid: record.pid,
            processStartMarker: record.processStartMarker,
            systemdScopeUnit: typeof record.systemdScopeUnit === 'string' ? record.systemdScopeUnit : undefined,
            cgroupPath: typeof record.cgroupPath === 'string' ? record.cgroupPath : undefined,
          }]];
        }));
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to load persisted resume processes:', error);
        return new Map<number, PersistedResumeProcessRecord>();
      }
    })();
    const persistResumeProcesses = () => {
      const tmp = `${resumeProcessFile}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify([...persistedResumeProcesses.values()]));
        renameSync(tmp, resumeProcessFile);
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to persist resume processes:', error);
      }
    };
    for (const [pid, record] of [...persistedResumeProcesses]) {
      const alive = isProcessAlive(pid);
      const marker = alive ? getProcessStartMarker(pid) : null;
      const generation = classifyRecoveredProcessGeneration(alive, marker, record.processStartMarker);
      if (generation === 'verified') {
        pidToRequestedSessionId.set(pid, record.requestedSessionId);
        if (record.confirmedSessionId) pidToConfirmedSessionId.set(pid, record.confirmedSessionId);
        enrichRecoveredScopeInfo(pid, record, pidToScopeInfo);
      } else if (generation === 'exited') {
        persistedResumeProcesses.delete(pid);
        rememberVerifiedExit(record.requestedSessionId);
        if (record.confirmedSessionId) rememberVerifiedExit(record.confirmedSessionId);
      } else {
        // PID is live but generation probing failed: keep the durable record and
        // fail closed instead of manufacturing verified-exit evidence.
        logger.debug(`[RUNNER RUN] Could not verify process generation for PID ${pid}; keeping persisted resume quarantine`);
      }
    }
    persistResumeProcesses();

    // Webhook timeout tolerance. Opus 1M + --resume can legitimately take
    // longer than the default 15s to reach the "Session started" webhook
    // (observed real-world durations of 30s – 60min under rate-limit /
    // heavy session restore). Allow advanced users to raise this ceiling
    // so that slow starts no longer leave orphaned child processes which
    // later report back as ghost sessions.
    const envWebhookTimeout = Number(process.env.DUGONG_RUNNER_WEBHOOK_TIMEOUT_MS);
    const webhookTimeoutMs =
      Number.isFinite(envWebhookTimeout) && envWebhookTimeout > 0
        ? envWebhookTimeout
        : 15_000;

    // Session spawning awaiter system
    const pidToAwaiter = new Map<number, (session: TrackedSession) => void>();
    const pidToErrorAwaiter = new Map<number, (errorMessage: string) => void>();
    // existingSessionId identifies the HAPI row, not a permanent spawn request.
    // Keep the dedupe entry only while this runner still owns the child PID.
    const existingSessionIdByChildPid = new Map<number, string>();
    type SpawnFailureDetails = {
      message: string
      pid?: number
      exitCode?: number | null
      signal?: NodeJS.Signals | null
    };
    let reportSpawnOutcomeToHub: ((outcome: { type: 'success' } | { type: 'error'; details: SpawnFailureDetails }) => void) | null = null;
    const formatSpawnError = (error: unknown): string => {
      if (error instanceof Error) {
        return error.message;
      }
      return String(error);
    };

    // Helper functions
    const getCurrentChildren = () => Array.from(pidToTrackedSession.values());

    // Handle webhook from HAPI session reporting itself
    const onHappySessionWebhook = (sessionId: string, sessionMetadata: Metadata) => {
      logger.debugLargeJson(`[RUNNER RUN] Session reported`, sessionMetadata);

      const pid = sessionMetadata.hostPid;
      if (!pid) {
        logger.debug(`[RUNNER RUN] Session webhook missing hostPid for sessionId: ${sessionId}`);
        return;
      }

      logger.debug(`[RUNNER RUN] Session webhook: ${sessionId}, PID: ${pid}, started by: ${sessionMetadata.startedBy || 'unknown'}`);
      logger.debug(`[RUNNER RUN] Current tracked sessions before webhook: ${Array.from(pidToTrackedSession.keys()).join(', ')}`);

      // Check if we already have this PID (runner-spawned)
      const existingSession = pidToTrackedSession.get(pid);

      if (existingSession && existingSession.startedBy === 'runner') {
        // Update runner-spawned session with reported data
        invalidateVerifiedExit(sessionId);
        invalidateVerifiedExit(`PID-${pid}`);
        existingSession.happySessionId = sessionId;
        pidToConfirmedSessionId.set(pid, sessionId);
        captureWebhookLiveScope(pid, existingSession, pidToScopeInfo);
        const persisted = persistedResumeProcesses.get(pid);
        if (persisted) {
          persisted.confirmedSessionId = sessionId;
          if (existingSession.systemdScopeUnit) persisted.systemdScopeUnit = existingSession.systemdScopeUnit;
          if (existingSession.cgroupPath) persisted.cgroupPath = existingSession.cgroupPath;
          persistResumeProcesses();
        } else {
          // A fresh spawn has no HAPI id until this webhook, so nothing was
          // persisted at spawn time. Without a record, a runner that takes over
          // by heartbeat handoff inherits no handle on this child: stopping the
          // session later answers `still_alive` and the agent survives the
          // archive or re-run that asked for it. Persist it now, like a resume.
          const processStartMarker = getProcessStartMarker(pid);
          if (processStartMarker) {
            persistedResumeProcesses.set(pid, {
              requestedSessionId: sessionId,
              confirmedSessionId: sessionId,
              pid,
              processStartMarker,
              systemdScopeUnit: existingSession.systemdScopeUnit,
              cgroupPath: existingSession.cgroupPath
            });
            persistResumeProcesses();
          }
        }
        existingSession.happySessionMetadataFromLocalWebhook = sessionMetadata;
        logger.debug(`[RUNNER RUN] Updated runner-spawned session ${sessionId} with metadata`);

        // Resolve any awaiter for this PID
        const awaiter = pidToAwaiter.get(pid);
        if (awaiter) {
          pidToAwaiter.delete(pid);
          pidToErrorAwaiter.delete(pid);
          awaiter(existingSession);
          logger.debug(`[RUNNER RUN] Resolved session awaiter for PID ${pid}`);
        }
      } else if (!existingSession) {
        // No tracked session for this PID. Two possibilities:
        //  1. The child was spawned externally from a terminal (legitimate).
        //  2. The child was runner-spawned but already had its tracking
        //     entry removed because its webhook arrived after the timeout
        //     (orphaned / ghost-session case).
        //
        // Differentiate via the webhook's own `startedBy` field: genuine
        // terminal-launched children report `startedBy: 'terminal'`, so
        // anything claiming `'runner'` here must be the second case and
        // should be ignored + terminated instead of silently promoted.
        if (sessionMetadata.startedBy === 'runner') {
          logger.debug(
            `[RUNNER RUN] Ignoring late webhook from orphaned runner-spawned PID ${pid} (session ${sessionId}). Terminating child.`
          );
          // Use killProcess (SIGTERM → SIGKILL escalation) rather than a
          // bare process.kill() so the orphan is reliably reaped even if
          // it ignores SIGTERM.  We don't have a ChildProcess reference
          // here (tracking entry was already removed by the timeout
          // handler), so tree-kill via killProcessByChildProcess is not
          // available — but the timeout handler should have already
          // tree-killed the process group; this is defence-in-depth.
          void killProcess(pid);
          return;
        }

        // New session started externally (terminal)
        const trackedSession: TrackedSession = {
          startedBy: 'dugong directly - likely by user from terminal',
          happySessionId: sessionId,
          happySessionMetadataFromLocalWebhook: sessionMetadata,
          pid
        };
        invalidateVerifiedExit(sessionId);
        invalidateVerifiedExit(`PID-${pid}`);
        pidToTrackedSession.set(pid, trackedSession);
        logger.debug(`[RUNNER RUN] Registered externally-started session ${sessionId}`);
      }
    };

    // Spawn a new session (sessionId reserved for future --resume functionality)
    let spawnSession!: SpawnDeduplicator;
    const spawnSessionOnce = async (options: SpawnSessionOptions): Promise<SpawnSessionResult> => {
      logger.debugLargeJson('[RUNNER RUN] Spawning session', options);

      const { directory, sessionId, machineId, approvedNewDirectoryCreation = true } = options;
      const agent = options.agent ?? 'claude';
      // The sandbox wraps Claude Code or agy only, and only in a worktree of its own:
      // a new one, or (resume, reopen) the card's existing linked worktree.
      if (options.sandbox && (
        (agent !== 'claude' && agent !== 'agy')
        || options.assistant
        || (options.sessionType !== 'worktree' && !isLinkedGitWorktree(options.directory))
      )) {
        return { type: 'error', errorMessage: 'The bugfix sandbox needs a Claude or agy session in a worktree of its own' };
      }
      if (agent === 'gemini') {
        throw new Error('Gemini CLI is no longer supported and cannot be launched (Google sunset the consumer Gemini CLI on 2026-06-18). Existing Gemini sessions remain viewable in the web UI.');
      }
      const yolo = options.yolo === true;
      const sessionType = options.sessionType ?? 'simple';
      const worktreeName = options.worktreeName;
      let directoryCreated = false;
      let spawnDirectory = directory;
      let worktreeInfo: WorktreeInfo | null = null;
      let worktreeSetup: WorktreeSetupResult | undefined;
      let happyProcess: ReturnType<typeof spawnHappyCLI> | null = null;

      if (sessionType === 'simple') {
        const validation = await validateWorkspaceDirectory(directory, {
          approvedNewDirectoryCreation
        });
        if (validation.type === 'requestApproval') {
          logger.debug(`[RUNNER RUN] Directory creation not approved for: ${directory}`);
          return {
            type: 'requestToApproveDirectoryCreation',
            directory
          };
        }
        if (validation.type === 'error') {
          logger.debug(`[RUNNER RUN] Workspace directory validation failed: ${validation.errorMessage}`);
          return {
            type: 'error',
            errorMessage: validation.errorMessage
          };
        }
        directoryCreated = validation.created;
        if (validation.created) {
          logger.debug(`[RUNNER RUN] Successfully created directory: ${directory}`);
        } else {
          logger.debug(`[RUNNER RUN] Directory exists: ${directory}`);
        }
      } else {
        try {
          await fs.access(directory);
          logger.debug(`[RUNNER RUN] Worktree base directory exists: ${directory}`);
        } catch (error) {
          logger.debug(`[RUNNER RUN] Worktree base directory missing: ${directory}`);
          return {
            type: 'error',
            errorMessage: `Worktree sessions require an existing Git repository. Directory not found: ${directory}`
          };
        }
      }

      if (sessionType === 'worktree') {
        const diskQuota = checkWorktreeDiskQuota(directory);
        if (!diskQuota.ok) {
          logger.debug(`[RUNNER RUN] Worktree creation blocked by disk quota: ${diskQuota.error}`);
          return {
            type: 'error',
            errorMessage: diskQuota.error
          };
        }
        // Cursor Agent has native `--worktree` under ~/.cursor/worktrees/. Prefer that
        // over HAPI's sibling-directory worktree so Cursor sandbox/skills see the same layout.
        // Exception: if `directory` is already a linked git worktree (e.g. HAPI feature
        // worktree or driver/), nesting `--cursor-worktree` hangs ACP initialize (#1085).
        if (agent === 'cursor') {
          spawnDirectory = directory;
          if (isLinkedGitWorktree(directory)) {
            logger.debug(
              `[RUNNER RUN] Directory is already a linked git worktree; skipping Cursor --worktree (cwd=${directory})`
            );
          } else {
            logger.debug(`[RUNNER RUN] Cursor-native worktree requested (nameHint=${worktreeName ?? '(auto)'})`);
          }
        } else {
          if (options.sandbox) {
            const fetchError = await fetchBaseRef(directory, options.worktreeBaseRef);
            if (fetchError) {
              return { type: 'error', errorMessage: fetchError };
            }
          }
          const worktreeResult = await createWorktree({
            basePath: directory,
            nameHint: worktreeName,
            baseRef: options.worktreeBaseRef
          });
          if (!worktreeResult.ok) {
            logger.debug(`[RUNNER RUN] Worktree creation failed: ${worktreeResult.error}`);
            return {
              type: 'error',
              errorMessage: worktreeResult.error
            };
          }
          worktreeInfo = worktreeResult.info;
          worktreeSetup = worktreeResult.setup;
          spawnDirectory = worktreeInfo.worktreePath;
          logCreatedWorktree(worktreeInfo, worktreeSetup);
        }
      }

      const cleanupWorktree = async () => {
        if (!worktreeInfo) {
          return;
        }
        worktreeSetup?.cancelBackgroundSetup?.();
        const result = await removeWorktree({
          repoRoot: worktreeInfo.basePath,
          worktreePath: worktreeInfo.worktreePath,
          force: true,
          skipArchiveHook: true
        });
        if (!result.ok) {
          logger.debug(`[RUNNER RUN] Failed to remove worktree ${worktreeInfo.worktreePath}: ${result.error}`);
        }
      };
      const maybeCleanupWorktree = async (reason: string) => {
        if (!worktreeInfo) {
          return;
        }
        const pid = happyProcess?.pid;
        if (pid && isProcessAlive(pid)) {
          logger.debug(`[RUNNER RUN] Skipping worktree cleanup after ${reason}; child still running`, {
            pid,
            worktreePath: worktreeInfo.worktreePath
          });
          return;
        }
        await cleanupWorktree();
      };

      try {

        // Resolve authentication token if provided
        let extraEnv: Record<string, string> = {};
        if (options.token) {
          if (options.agent === 'codex') {

            // Create a temporary directory for Codex
            const codexHomeDir = await fs.mkdtemp(join(os.tmpdir(), 'hapi-codex-'));

            // Write the token to the temporary directory
            await fs.writeFile(join(codexHomeDir, 'auth.json'), options.token);

            // Set the environment variable for Codex
            extraEnv = {
              CODEX_HOME: codexHomeDir
            };
          } else if (options.agent === 'claude' || !options.agent) {
            extraEnv = {
              CLAUDE_CODE_OAUTH_TOKEN: options.token
            };
          }
        } else {
          const accountLaunch = resolveRunnerAccountLaunchEnv(agent, options);
          if (!accountLaunch.ok) {
            return { type: 'error', errorMessage: accountLaunch.errorMessage };
          }
          extraEnv = { ...extraEnv, ...accountLaunch.extraEnv };
        }

        if (worktreeInfo) {
          extraEnv = {
            ...extraEnv,
            DUGONG_ROOT_PATH: worktreeInfo.basePath,
            DUGONG_WORKTREE_BASE_PATH: worktreeInfo.basePath,
            DUGONG_WORKTREE_BRANCH: worktreeInfo.branch,
            DUGONG_WORKTREE_NAME: worktreeInfo.name,
            DUGONG_WORKTREE_PATH: worktreeInfo.worktreePath,
            DUGONG_WORKTREE_CREATED_AT: String(worktreeInfo.createdAt)
          };
        }

        const { secretEnv, secretValues } = await resolveRunnerProjectSecretEnv(
          spawnDirectory,
          worktreeInfo?.basePath ?? null
        );
        const args = buildCliArgs(agent, options, yolo);
        const childEnv = buildSpawnChildEnv(process.env, { ...secretEnv, ...extraEnv }, options);
        const attemptOutcome = await launchSessionWithScopeFallback({
          args,
          spawnDirectory,
          directory,
          directoryCreated,
          childEnv,
          redactValues: secretValues,
          options,
          webhookTimeoutMs,
          worktreeInfo,
          cleanupWorktree,
          formatSpawnError,
          setHappyProcess: (proc) => { happyProcess = proc; },
          invalidateVerifiedExit,
          existingSessionIdByChildPid,
          spawnSession,
          pidToTrackedSession,
          pidToScopeInfo,
          pidToAwaiter,
          pidToErrorAwaiter,
          pidToRequestedSessionId,
          pidToConfirmedSessionId,
          persistedResumeProcesses,
          persistResumeProcesses,
          onChildExited
        });

        if (attemptOutcome.kind !== 'result') {
          const errorMessage = `Failed to spawn session after systemd scope fallback: ${attemptOutcome.reason}`;
          reportSpawnOutcomeToHub?.({
            type: 'error',
            details: { message: errorMessage }
          });
          await maybeCleanupWorktree('scope-fallback-failed');
          return { type: 'error', errorMessage };
        }

        const spawnResult = attemptOutcome.result;
        if (spawnResult.type === 'error') {
          if (attemptOutcome.pid === undefined && options.existingSessionId) {
            spawnSession.onChildExited(options.existingSessionId);
          }
          reportSpawnOutcomeToHub?.({
            type: 'error',
            details: {
              message: spawnResult.errorMessage,
              ...(attemptOutcome.pid !== undefined ? { pid: attemptOutcome.pid } : {}),
              exitCode: attemptOutcome.exitCode,
              signal: attemptOutcome.signal
            }
          });
          await maybeCleanupWorktree(attemptOutcome.pid === undefined ? 'no-pid' : 'spawn-error');
        } else {
          reportSpawnOutcomeToHub?.({ type: 'success' });
        }
        return spawnResult;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.debug('[RUNNER RUN] Failed to spawn session:', error);
        await maybeCleanupWorktree('exception');
        reportSpawnOutcomeToHub?.({
          type: 'error',
          details: {
            message: `Failed to spawn session: ${errorMessage}`
          }
        });
        return {
          type: 'error',
          errorMessage: `Failed to spawn session: ${errorMessage}`
        };
      }
    };

    spawnSession = createSpawnDeduplicator(spawnSessionOnce);
    for (const [pid, record] of persistedResumeProcesses) {
      const verified = pidToRequestedSessionId.get(pid) === record.requestedSessionId;
      recoverSpawnDedupe(
        pid,
        record.requestedSessionId,
        verified && record.confirmedSessionId
          ? { type: 'success', sessionId: record.confirmedSessionId }
          : { type: 'error', errorMessage: `Session ${record.requestedSessionId} process verification is pending` },
        existingSessionIdByChildPid,
        spawnSession
      );
    }

    // A stop (archive/switch/user stop) kills this session's child. Record the
    // owning PIDs before any kill so onChildExited treats their exit as
    // deliberate and does not report it as an unexpected child death.
    // Returns the marked PIDs plus the subset the runner spawned itself: only
    // those have an 'exit' listener that consumes their entry in onChildExited.
    const markIntentionalStop = (sessionId: string) => {
      const marked = new Set<number>();
      const withExitListener = new Set<number>();
      const mark = (pid: number) => {
        marked.add(pid);
        intentionallyStoppedPids.add(pid);
        if (pidToTrackedSession.get(pid)?.childProcess) withExitListener.add(pid);
      };
      for (const [pid, session] of pidToTrackedSession) {
        if (session.requestedHappySessionId === sessionId || session.happySessionId === sessionId) {
          mark(pid);
        }
      }
      for (const pid of new Set([...pidToRequestedSessionId.keys(), ...pidToConfirmedSessionId.keys(), ...persistedResumeProcesses.keys()])) {
        const record = persistedResumeProcesses.get(pid);
        if ((pidToRequestedSessionId.get(pid) ?? record?.requestedSessionId) === sessionId
          || (pidToConfirmedSessionId.get(pid) ?? record?.confirmedSessionId) === sessionId) {
          mark(pid);
        }
      }
      if (sessionId.startsWith('PID-')) {
        const pid = Number(sessionId.slice('PID-'.length));
        if (Number.isInteger(pid) && pid > 0) mark(pid);
      }
      return { marked, withExitListener };
    };

    // Stop a session by sessionId or PID fallback. `terminated` collects the
    // marked PIDs this attempt actually killed, so the caller can keep their
    // suppression only while their own exit event is still pending.
    const attemptStopSession = async (
      sessionId: string,
      terminated: Set<number>
    ): Promise<'stopped' | 'already_gone' | 'still_alive'> => {
      logger.debug(`[RUNNER RUN] Attempting to stop session ${sessionId}`);

      // Try to find by sessionId first
      for (const [pid, session] of pidToTrackedSession.entries()) {
        if (session.happySessionId === sessionId ||
          session.requestedHappySessionId === sessionId ||
          (sessionId.startsWith('PID-') && pid === parseInt(sessionId.replace('PID-', '')))) {

          if (session.startedBy === 'runner' && session.childProcess) {
            try {
              const childProcess = session.childProcess;
              const stopped = await stopProcessAndScope(
                pid,
                session.systemdScopeUnit,
                pidToScopeInfo,
                () => killProcessByChildProcess(childProcess)
              );
              if (!stopped) {
                logger.debug(`[RUNNER RUN] Process tree for session ${sessionId} is still alive after stop request`);
                return 'still_alive';
              }
              terminated.add(pid);
              logger.debug(`[RUNNER RUN] Requested termination for runner-spawned session ${sessionId}`);
            } catch (error) {
              logger.debug(`[RUNNER RUN] Failed to kill session ${sessionId}:`, error);
              return 'still_alive';
            }
          } else {
            // For externally started sessions, try to kill by PID
            try {
              if (!(await killProcess(pid))) return 'still_alive';
              terminated.add(pid);
              logger.debug(`[RUNNER RUN] Requested termination for external session PID ${pid}`);
            } catch (error) {
              logger.debug(`[RUNNER RUN] Failed to kill external session PID ${pid}:`, error);
              return 'still_alive';
            }
          }

          // A stop request starts termination but does not prove that a detached
          // child is gone. Keep its HAPI-row dedupe key until exit/stale detection.
          const existingSessionId = existingSessionIdByChildPid.get(pid);
          if (existingSessionId) {
            spawnSession.markChildStopping(existingSessionId);
          }
          const deadline = Date.now() + 5_000;
          while (isProcessAlive(pid) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          if (isProcessAlive(pid)) {
            logger.debug(`[RUNNER RUN] Session ${sessionId} process ${pid} is still alive after stop request`);
            return 'still_alive';
          }
          if (session.happySessionId) rememberVerifiedExit(session.happySessionId);
          if (session.requestedHappySessionId) rememberVerifiedExit(session.requestedHappySessionId);
          rememberVerifiedExit(`PID-${pid}`);
          pidToTrackedSession.delete(pid);
          pidToScopeInfo.delete(pid);
          pidToRequestedSessionId.delete(pid);
          pidToConfirmedSessionId.delete(pid);
          if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
          logger.debug(`[RUNNER RUN] Removed terminated session ${sessionId} from tracking`);
          return 'stopped';
        }
      }

      // Webhook timeout can remove the normal TrackedSession before the process
      // actually exits. Retain the requested HAPI ID -> PID relation so Hub can
      // still terminate that exact generation by HAPI ID.
      const fallbackPids = new Set([
        ...pidToRequestedSessionId.keys(),
        ...pidToConfirmedSessionId.keys(),
        ...persistedResumeProcesses.keys(),
      ]);
      for (const pid of fallbackPids) {
        const persisted = persistedResumeProcesses.get(pid);
        const requestedSessionId = pidToRequestedSessionId.get(pid) ?? persisted?.requestedSessionId;
        const confirmedSessionId = pidToConfirmedSessionId.get(pid) ?? persisted?.confirmedSessionId;
        if (requestedSessionId !== sessionId && confirmedSessionId !== sessionId) continue;
        if (isProcessAlive(pid)) {
          if (!persisted) return 'still_alive';
          const currentMarker = getProcessStartMarker(pid);
          if (currentMarker === null) return 'still_alive';
          if (currentMarker !== persisted.processStartMarker) {
            persistedResumeProcesses.delete(pid);
            persistResumeProcesses();
            pidToScopeInfo.delete(pid);
            pidToRequestedSessionId.delete(pid);
            pidToConfirmedSessionId.delete(pid);
            if (requestedSessionId) rememberVerifiedExit(requestedSessionId);
            if (confirmedSessionId) rememberVerifiedExit(confirmedSessionId);
            releaseRecoveredSpawnDedupe(pid, existingSessionIdByChildPid, spawnSession);
            return 'already_gone';
          }
          const stopped = await stopProcessAndScope(
            pid,
            persisted.systemdScopeUnit,
            pidToScopeInfo,
            () => killProcessTreeByPid(pid)
          );
          if (!stopped) return 'still_alive';
          terminated.add(pid);
          if (requestedSessionId) rememberVerifiedExit(requestedSessionId);
          if (confirmedSessionId) rememberVerifiedExit(confirmedSessionId);
          rememberVerifiedExit(`PID-${pid}`);
          pidToScopeInfo.delete(pid);
          pidToRequestedSessionId.delete(pid);
          pidToConfirmedSessionId.delete(pid);
          if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
          releaseRecoveredSpawnDedupe(pid, existingSessionIdByChildPid, spawnSession);
          return 'stopped';
        }
        stopLingeringScopeIfAny(pid, persisted?.systemdScopeUnit, pidToScopeInfo);
        if (requestedSessionId) rememberVerifiedExit(requestedSessionId);
        if (confirmedSessionId) rememberVerifiedExit(confirmedSessionId);
        rememberVerifiedExit(`PID-${pid}`);
        pidToScopeInfo.delete(pid);
        pidToRequestedSessionId.delete(pid);
        pidToConfirmedSessionId.delete(pid);
        if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();
        releaseRecoveredSpawnDedupe(pid, existingSessionIdByChildPid, spawnSession);
        return 'already_gone';
      }

      if (hasVerifiedExit(sessionId)) {
        logger.debug(`[RUNNER RUN] Session ${sessionId} was previously observed exited`);
        return 'already_gone';
      }
      logger.debug(`[RUNNER RUN] Session ${sessionId} not found without verified exit`);
      return 'still_alive';
    };

    // Every attempt records its own intentional PIDs and releases the ones it
    // did not terminate: a child the stop left alive must not suppress its
    // later real unexpected exit.
    const stopSession = async (sessionId: string): Promise<'stopped' | 'already_gone' | 'still_alive'> => {
      const intentional = markIntentionalStop(sessionId);
      const terminated = new Set<number>();
      try {
        return await attemptStopSession(sessionId, terminated);
      } finally {
        for (const pid of intentional.marked) {
          if (!(intentional.withExitListener.has(pid) && terminated.has(pid))) intentionallyStoppedPids.delete(pid);
        }
      }
    };

    // Handle child process exit
    const onChildExited = (
      pid: number,
      exitInfo?: { exitCode?: number | null; signal?: NodeJS.Signals | null }
    ) => {
      const session = pidToTrackedSession.get(pid);
      const persisted = persistedResumeProcesses.get(pid);
      const scopeInfo = pidToScopeInfo.get(pid);
      const scopeUnit = session?.systemdScopeUnit ?? persisted?.systemdScopeUnit ?? scopeInfo?.unitName;
      const cgroupPath = session?.cgroupPath ?? persisted?.cgroupPath ?? scopeInfo?.cgroupPath;
      const requestedSessionId = session?.requestedHappySessionId ?? pidToRequestedSessionId.get(pid);
      if (requestedSessionId) rememberVerifiedExit(requestedSessionId);
      const confirmedSessionId = session?.happySessionId ?? pidToConfirmedSessionId.get(pid);
      if (confirmedSessionId) rememberVerifiedExit(confirmedSessionId);
      rememberVerifiedExit(`PID-${pid}`);
      logger.debug(`[RUNNER RUN] Removing exited process PID ${pid} from tracking`);
      const existingSessionId = existingSessionIdByChildPid.get(pid);
      // Tell the hub this generation died, unless we killed it on purpose.
      // The marker from the durable resume record outlives a dropped
      // TrackedSession (webhook timeout), so a late exit still carries the
      // generation the hub compares against.
      const processStartMarker = persisted?.processStartMarker;
      const intentional = intentionallyStoppedPids.delete(pid);
      const exitTime = Date.now();

      if (existingSessionId) {
        spawnSession.onChildExited(existingSessionId);
        existingSessionIdByChildPid.delete(pid);
      }
      pidToTrackedSession.delete(pid);
      pidToScopeInfo.delete(pid);
      pidToAwaiter.delete(pid);
      pidToErrorAwaiter.delete(pid);
      pidToRequestedSessionId.delete(pid);
      pidToConfirmedSessionId.delete(pid);
      if (persistedResumeProcesses.delete(pid)) persistResumeProcesses();

      if (intentional) return;

      dispatchUnexpectedChildExit({
        pid,
        exitTime,
        scopeUnit,
        cgroupPath,
        exitInfo,
        baseNoticeInput: {
          pid,
          processStartMarker,
          tracked: session,
          requestedSessionId,
          confirmedSessionId,
          existingSessionId,
          exitCode: exitInfo?.exitCode,
          signal: exitInfo?.signal
        },
        reportChildExitToHub
      });
    };

    // Start control server
    const { port: controlPort, stop: stopControlServer } = await startRunnerControlServer({
      getChildren: getCurrentChildren,
      stopSession,
      spawnSession,
      requestShutdown: () => requestShutdown('dugong-cli'),
      onHappySessionWebhook
    });

    // Baseline mtime at runner-process start. Immutable: per Codex review #814
    // [Major], we must NOT refresh this on a failed handoff because the
    // heartbeat writes it into runner.state.json, and downstream
    // isRunnerRunningCurrentlyInstalledHappyVersion() compares the stored
    // value against the live installed mtime - if they match, the live
    // (still-stale) runner is reported as current. Throttle handoff attempts
    // via nextHandoffAttemptAt below instead of mutating this baseline.
    const startedWithCliMtimeMs = getInstalledCliMtimeMs();
    // Snapshot original CLI argv via the project's canonical normalizer so the
    // heartbeat's self-restart handoff can rebuild the same `runner start-sync
    // --workspace-root ...` invocation instead of losing flags.
    //
    // Codex review #814 [Major]: previously `process.argv.slice(2)` was used,
    // but in compiled binary mode (`bun build --compile`) the raw argv shape is
    // `[hapi, runner, start-sync, ...]` so slice(2) produced `['start-sync', ...]`.
    // The replacement then spawned `dugong start-sync ...`, which `resolveCommand`
    // treats as an unknown top-level command - falling back to Claude instead
    // of starting the runner. `getCliArgs()` strips runtime + entrypoint
    // correctly in all execution modes.
    //
    // Defensive guard: only replay the captured argv when it actually starts
    // with `runner`. If the normalizer ever returns something else (unexpected
    // shape, future refactor), fall back to the safe default so the handoff
    // can never resolve to a non-runner command.
    const rawStartedWithArgv = getCliArgs();
    const startedWithArgv = rawStartedWithArgv[0] === 'runner'
      ? rawStartedWithArgv
      : ['runner', 'start-sync'];
    // Snapshot at start: did this runner opt out of version handoff via env?
    // Persisted to runner.state.json so a later `dugong runner start` from a
    // shell where the env var is NOT set can still honour the opt-out
    // (Codex review #814 [Major] - controlClient.ts:192 fix).
    const startedWithVersionHandoffDisabled = process.env.DUGONG_DISABLE_VERSION_HANDOFF === '1';

    // Write initial runner state (no lock needed for state file)
    const fileState: RunnerLocallyPersistedState = {
      pid: process.pid,
      httpPort: controlPort,
      startTime: new Date().toLocaleString(),
      startedWithCliVersion: packageJson.version,
      startedWithCliMtimeMs,
      startedWithApiUrl: configuration.apiUrl,
      startedWithMachineId: machineId,
      startedWithCliApiTokenHash: hashRunnerCliApiToken(configuration.cliApiToken),
      startedWithExtraHeadersHash: hashRunnerExtraHeaders(configuration.extraHeaders),
      startedWithArgv,
      startedWithVersionHandoffDisabled,
      runnerLogPath: logger.logFilePath
    };
    writeRunnerState(fileState);
    logger.debug('[RUNNER RUN] Runner state written');

    // Prepare initial runner state
    const initialRunnerState: RunnerState = {
      status: 'offline',
      pid: process.pid,
      httpPort: controlPort,
      startedAt: Date.now(),
      capabilities: { ...RUNNER_CAPABILITIES }
    };

    // Create API client
    const api = await ApiClient.create();

    const workspaceRoots = resolveWorkspaceRoots(options.workspaceRoots);
    logger.debug(`[RUNNER RUN] Workspace roots: ${workspaceRoots?.join(', ') ?? '(not set)'}`);

    // Get or create machine (with retry for transient connection errors)
    const machine = await withRetry(
      () => api.getOrCreateMachine({
        machineId,
        metadata: buildMachineMetadata({
            workspaceRoots,
            startedCliMtimeMs: startedWithCliMtimeMs,
            asRunner: true,
        }),
        runnerState: initialRunnerState
      }),
      {
        maxAttempts: 60,
        minDelay: 1000,
        maxDelay: 30000,
        shouldRetry: isRetryableConnectionError,
        onRetry: (error, attempt, nextDelayMs) => {
          const errorMsg = error instanceof Error ? error.message : String(error)
          logger.debug(`[RUNNER RUN] Failed to register machine (attempt ${attempt}), retrying in ${nextDelayMs}ms: ${errorMsg}`)
        }
      }
    );
    logger.debug(`[RUNNER RUN] Machine registered: ${machine.id}`);

    // Create realtime machine session
    const apiMachine = api.machineSyncClient(machine, { workspaceRoots });

    // Set RPC handlers
    apiMachine.setRPCHandlers({
      spawnSession,
      stopSession,
      requestShutdown: () => requestShutdown('dugong-app'),
      // The workspace-root gate already ran in apiMachine; the rest (linked
      // worktree only, repo derived from the worktree, dirty work kept) is
      // `teardownWorktree`.
      removeWorktree: teardownWorktree
    });

    // Connect to server
    apiMachine.connect();
    // Route unexpected child exits to the hub on the same machine socket.
    reportChildExitToHub = (notice) => apiMachine.reportSessionChildExited(notice);
    scheduleCursorModelsPrewarm();

    // Warm the Linux systemd user scope probe once at startup so the first
    // session spawn incurs zero probe overhead.
    const initialScopeProbe = await probeSystemdUserScope();

    // Visible startup banner. Use console.log so it always appears on stdout,
    // regardless of the verbose/quiet logger setting.
    console.log('');
    console.log('dugong runner started.');
    console.log(`  Workspace roots: ${workspaceRoots?.join(', ') ?? '(not set — browse disabled; pass --workspace-root to enable)'}`);
    console.log(`  Hub URL:        ${configuration.apiUrl}`);
    console.log(`  Machine ID:     ${machine.id}`);
    console.log(`  Control port:   ${controlPort}`);
    if (process.platform === 'linux') {
      console.log(`  Session cgroup: ${initialScopeProbe.available ? 'isolated (systemd --user --scope)' : `shared (${initialScopeProbe.reason ?? 'systemd-run unavailable'})`}`);
    }
    console.log('Waiting for sessions. Press Ctrl+C to stop.');
    console.log('');

    reportSpawnOutcomeToHub = (outcome) => {
      void apiMachine.updateRunnerState((state: RunnerState | null) => {
        const baseState: RunnerState = state
          ? { ...state }
          : { status: 'running' };

        if (typeof baseState.pid !== 'number') {
          baseState.pid = process.pid;
        }
        if (typeof baseState.httpPort !== 'number') {
          baseState.httpPort = controlPort;
        }
        if (typeof baseState.startedAt !== 'number') {
          baseState.startedAt = Date.now();
        }

        if (outcome.type === 'success') {
          return {
            ...baseState,
            lastSpawnError: null
          };
        }

        return {
          ...baseState,
          lastSpawnError: {
            message: outcome.details.message,
            pid: outcome.details.pid,
            exitCode: outcome.details.exitCode ?? null,
            signal: outcome.details.signal ?? null,
            at: Date.now()
          }
        };
      }).catch((error) => {
        logger.debug('[RUNNER RUN] Failed to update runner state with spawn outcome', error);
      });
    };

    // Every 60 seconds:
    // 1. Prune stale sessions
    // 2. Check if runner needs update
    // 3. If outdated, restart with latest version
    // 4. Write heartbeat
    const heartbeatIntervalMs = parseInt(process.env.DUGONG_RUNNER_HEARTBEAT_INTERVAL || '60000');
    let heartbeatRunning = false
    // Timestamp (ms) gate for handoff retries after a failed spawn or timed-out
    // handoff. Per Codex review #814 [Major], we previously mutated
    // startedWithCliMtimeMs to throttle re-attempts, but that polluted
    // runner.state.json (the heartbeat persists this value) and caused
    // isRunnerRunningCurrentlyInstalledHappyVersion() to lie about the live
    // runner being current. The honest fix: leave startedWithCliMtimeMs
    // immutable, gate handoff entry on this timestamp, and refresh it from
    // the failure path with a backoff window.
    let nextHandoffAttemptAt = 0;
    const HANDOFF_RETRY_BACKOFF_MS = 5 * 60_000;
    const restartOnStaleVersionAndHeartbeat = setInterval(async () => {
      if (heartbeatRunning) {
        return;
      }
      heartbeatRunning = true;

      if (process.env.DEBUG) {
        logger.debug(`[RUNNER RUN] Health check started at ${new Date().toLocaleString()}`);
      }

      // Prune stale sessions
      const pidsToCheck = new Set([
        ...pidToTrackedSession.keys(),
        ...existingSessionIdByChildPid.keys()
      ]);
      for (const pid of pidsToCheck) {
        if (!isProcessAlive(pid)) {
          logger.debug(`[RUNNER RUN] Removing stale session with PID ${pid} (process no longer exists)`);
          onChildExited(pid);
          continue;
        }
        const persisted = persistedResumeProcesses.get(pid);
        if (persisted) {
          const generation = classifyRecoveredProcessGeneration(
            true,
            getProcessStartMarker(pid),
            persisted.processStartMarker
          );
          if (generation === 'exited') {
            logger.debug(`[RUNNER RUN] Removing stale session with reused PID ${pid}`);
            onChildExited(pid);
          } else if (generation === 'verified' && pidToRequestedSessionId.get(pid) !== persisted.requestedSessionId) {
            pidToRequestedSessionId.set(pid, persisted.requestedSessionId);
            if (persisted.confirmedSessionId) pidToConfirmedSessionId.set(pid, persisted.confirmedSessionId);
            recoverSpawnDedupe(
              pid,
              persisted.requestedSessionId,
              persisted.confirmedSessionId
                ? { type: 'success', sessionId: persisted.confirmedSessionId }
                : { type: 'error', errorMessage: `Session ${persisted.requestedSessionId} is still starting` },
              existingSessionIdByChildPid,
              spawnSession
            );
          }
        }
      }

      // Check if runner needs update.
      // Skip entirely when the operator owns process supervision (systemd, tmux,
      // custom rebuild pipelines, etc.) and source mtimes change for reasons
      // unrelated to an actual npm upgrade. DUGONG_DISABLE_VERSION_HANDOFF=1
      // keeps the rest of the heartbeat (session pruning, state file
      // persistence) intact.
      if (process.env.DUGONG_DISABLE_VERSION_HANDOFF === '1') {
        if (process.env.DEBUG) {
          logger.debug('[RUNNER RUN] DUGONG_DISABLE_VERSION_HANDOFF=1 set, skipping mtime/version drift self-restart');
        }
      } else {
        const installedCliMtimeMs = getInstalledCliMtimeMs();
        if (typeof installedCliMtimeMs === 'number' &&
            typeof startedWithCliMtimeMs === 'number' &&
            installedCliMtimeMs !== startedWithCliMtimeMs &&
            Date.now() >= nextHandoffAttemptAt) {
          logger.debug('[RUNNER RUN] Runner is outdated, triggering self-restart with latest version');

          // Hand off to a fresh runner that inherits our original argv (workspace
          // roots, flags, etc). Previously this called `runner start` with no
          // args, which forwarded an arg-less `runner start-sync` and lost the
          // operator's --workspace-root configuration. Worse, the old code
          // cleared the heartbeat interval and process.exit(0)'d unconditionally,
          // so any failure in the replacement left the machine offline with no
          // runner at all (especially under systemd Restart=on-failure, which
          // does not restart on clean exits).
          //
          // New behaviour:
          // 1. Replay the original argv (default: ['runner','start-sync']) so the
          //    new process boots with the same workspace roots / flags.
          // 2. Wait for runner.state.json to show a different live PID, proving
          //    the replacement actually came up.
          // 3. Only clear the heartbeat + exit when handoff is confirmed; if it
          //    fails, stay alive so the machine stays online. heartbeatRunning
          //    re-entry guard prevents this block from running concurrently if
          //    the next heartbeat fires while we are still waiting.
          //
          // startedWithArgv is guaranteed by the normalizer + defensive guard
          // above to start with `runner`, so we replay it directly.
          const handoffArgv = startedWithArgv;

          // Under a supervisor, leave the restart to it. A detached
          // replacement lives outside the systemd unit: the unit loses its
          // main process, and every `start-sync` it launches from then on
          // finds a runner already up and exits — a restart every
          // RestartSec, for as long as the replacement lives (seen on a
          // shared machine at 780 restarts and counting). Exiting puts the
          // new binary back under the unit on its next start.
          if (process.env.DUGONG_RUNNER_SUPERVISED === '1') {
            logger.debug('[RUNNER RUN] CLI binary changed under a supervisor; exiting so it starts the new one');
            requestShutdown('upgrade');
            return;
          }

          // On any failure path: reschedule the next handoff attempt for
          // HANDOFF_RETRY_BACKOFF_MS into the future. We deliberately do NOT
          // touch startedWithCliMtimeMs - the heartbeat must continue to
          // persist the honest "still on the old code" value into
          // runner.state.json so external tooling (and the controlClient
          // mtime check) can see the runner is stale. Codex review #814
          // [Major].
          const deferHandoffRetry = () => {
            nextHandoffAttemptAt = Date.now() + HANDOFF_RETRY_BACKOFF_MS;
            heartbeatRunning = false;
          };

          // Spawn the replacement with DUGONG_RUNNER_HANDOFF_FROM_PID set so
          // the child knows it is an authorized handoff and must NOT call
          // stopRunner() against us before writing its own state.
          // Codex review #814 [Major] on run.ts:892.
          try {
            spawnHappyCLI(handoffArgv, {
              detached: true,
              stdio: 'ignore',
              env: {
                ...process.env,
                DUGONG_RUNNER_HANDOFF_FROM_PID: String(process.pid)
              }
            });
          } catch (error) {
            logger.debug(`[RUNNER RUN] Failed to spawn replacement runner; staying alive to avoid an offline machine. Next handoff attempt in ${Math.round(HANDOFF_RETRY_BACKOFF_MS / 1000)}s.`, error);
            deferHandoffRetry();
            return;
          }

          // Release the lock so the child can acquire it. The child is
          // configured (above, in its startRunner() entry) with a longer
          // lock-retry window when DUGONG_RUNNER_HANDOFF_FROM_PID is set, so
          // it will wait through this release. We deliberately release
          // BEFORE waitForRunnerHandoff to break the original deadlock:
          // child cannot write state (and thus cannot signal handoff
          // success) until it holds the lock, and the lock is ours until
          // we release.
          try {
            await releaseRunnerLock(runnerLockHandle);
          } catch (error) {
            logger.debug('[RUNNER RUN] Failed to release lock for child handoff; continuing wait anyway', error);
          }

          logger.debug(`[RUNNER RUN] Spawned replacement runner with argv: ${JSON.stringify(handoffArgv)}; released lock; waiting for handoff`);

          const handoffOk = await waitForRunnerHandoff(process.pid, { timeoutMs: 30_000 });
          if (!handoffOk) {
            logger.debug(`[RUNNER RUN] Replacement runner did not register within 30s; attempting to re-acquire lock and stay alive to avoid leaving the machine offline.`);
            // Re-acquire the lock with a long window (the child has likely
            // either succeeded and we're seeing a stale state, or it gave
            // up - in either case the lock should be available shortly).
            const reacquired = await acquireRunnerLock(60, 500);
            if (!reacquired) {
              // Lock is held by someone else (third-party runner, or a
              // child that succeeded but state file hasn't reflected the
              // new pid yet). Cleanest action: exit, log clearly. The
              // operator will see an offline machine if the holder also
              // dies, but staying alive without the lock invariant is
              // worse - it lets a parallel runner register against the
              // same machine id.
              logger.debug('[RUNNER RUN] Could not re-acquire runner lock after failed handoff; another process holds it. Exiting cleanly.');
              clearInterval(restartOnStaleVersionAndHeartbeat);
              process.exit(0);
              return;
            }
            runnerLockHandle = reacquired;
            deferHandoffRetry();
            return;
          }

          logger.debug('[RUNNER RUN] Handoff confirmed; clearing heartbeat and exiting cleanly');
          clearInterval(restartOnStaleVersionAndHeartbeat);
          process.exit(0);
        }
      }

      // Before wrecklessly overriting the runner state file, we should check if we are the ones who own it
      // Race condition is possible, but thats okay for the time being :D
      const runnerState = await readRunnerState();
      if (runnerState && runnerState.pid !== process.pid) {
        logger.debug('[RUNNER RUN] Somehow a different runner was started without killing us. We should kill ourselves.')
        requestShutdown('exception', 'A different runner was started without killing us. We should kill ourselves.')
      }

      // Heartbeat
      try {
        const updatedState: RunnerLocallyPersistedState = {
          pid: process.pid,
          httpPort: controlPort,
          startTime: fileState.startTime,
          startedWithCliVersion: packageJson.version,
          startedWithCliMtimeMs,
          startedWithApiUrl: fileState.startedWithApiUrl,
          startedWithMachineId: fileState.startedWithMachineId,
          startedWithCliApiTokenHash: fileState.startedWithCliApiTokenHash,
          startedWithExtraHeadersHash: fileState.startedWithExtraHeadersHash,
          startedWithArgv,
          startedWithVersionHandoffDisabled,
          lastHeartbeat: new Date().toLocaleString(),
          runnerLogPath: fileState.runnerLogPath
        };
        writeRunnerState(updatedState);
        if (process.env.DEBUG) {
          logger.debug(`[RUNNER RUN] Health check completed at ${updatedState.lastHeartbeat}`);
        }
      } catch (error) {
        logger.debug('[RUNNER RUN] Failed to write heartbeat', error);
      }

      heartbeatRunning = false;
    }, heartbeatIntervalMs); // Every 60 seconds in production

    // Setup signal handlers
    const cleanupAndShutdown = async (source: 'dugong-app' | 'dugong-cli' | 'os-signal' | 'exception' | 'upgrade', errorMessage?: string) => {
      logger.debug(`[RUNNER RUN] Starting proper cleanup (source: ${source}, errorMessage: ${errorMessage})...`);

      // Clear health check interval
      if (restartOnStaleVersionAndHeartbeat) {
        clearInterval(restartOnStaleVersionAndHeartbeat);
        logger.debug('[RUNNER RUN] Health check interval cleared');
      }

      // Update runner state before shutting down
      await apiMachine.updateRunnerState((state: RunnerState | null) => ({
        ...state,
        status: 'shutting-down',
        shutdownRequestedAt: Date.now(),
        shutdownSource: source
      }));

      // Give time for metadata update to send
      await new Promise(resolve => setTimeout(resolve, 100));

      apiMachine.shutdown();
      clearSecretCache();
      await stopControlServer();
      await cleanupRunnerState();
      await releaseRunnerLock(runnerLockHandle);

      logger.debug('[RUNNER RUN] Cleanup completed, exiting process');
      process.exit(0);
    };

    logger.debug('[RUNNER RUN] Runner started successfully, waiting for shutdown request');

    // Wait for shutdown request
    const shutdownRequest = await resolvesWhenShutdownRequested;
    await cleanupAndShutdown(shutdownRequest.source, shutdownRequest.errorMessage);
  } catch (error) {
    logger.debug('[RUNNER RUN][FATAL] Failed somewhere unexpectedly - exiting with code 1', error);
    process.exit(1);
  }
}

export function buildCliArgs(
  agent: string,
  options: SpawnSessionOptions,
  yolo?: boolean
): string[] {
  if (agent === 'gemini') {
    throw new Error('Gemini CLI is no longer supported and cannot be launched (Google sunset the consumer Gemini CLI on 2026-06-18).');
  }
  const agentCommand = agent === 'codex'
    ? 'codex'
    : agent === 'cursor'
      ? 'cursor'
      : agent === 'grok'
        ? 'grok'
        : agent === 'kimi'
          ? 'kimi'
          : agent === 'copilot'
            ? 'copilot'
            : agent === 'opencode'
            ? 'opencode'
            : agent === 'dsh'
              ? 'dsh'
              : agent === 'pi'
                ? 'pi'
                : agent === 'agy'
                  ? 'agy'
                  : 'claude';
  const args = [agentCommand];
  if (options.resumeSessionId) {
    if (agent === 'codex') {
      args.push('resume', options.resumeSessionId);
    } else if (agent === 'cursor') {
      args.push('--resume', options.resumeSessionId);
    } else if (agent === 'pi') {
      // Pi uses --session-id for exact session resume (RPC mode)
      args.push('--session-id', options.resumeSessionId);
    } else {
      args.push('--resume', options.resumeSessionId);
    }
  }
  // agy headless reuses the existing hub row on reopen/resume via the generic
  // --existing-session-id flow (no PTY special case anymore).
  // Message-level Fork current for Claude: must follow --resume.
  if (options.forkSession && agentCommand === 'claude') {
    args.push('--fork-session');
  }
  const startingMode = options.startingMode || 'remote';
  args.push('--hapi-starting-mode', startingMode, '--started-by', 'runner');
  // Codex, Cursor ACP, OpenCode, Pi native resume, and Claude message-level
  // forks reuse the original HAPI row via --existing-session-id.
  if (agent === 'codex' || agent === 'cursor' || agent === 'pi'
      || agent === 'opencode'
      || agent === 'agy'
      || agent === 'dsh'
      || (agentCommand === 'claude' && options.forkSession)) {
    const existingSessionId = options.existingSessionId ?? options.sessionId;
    if (existingSessionId) {
      args.push('--existing-session-id', existingSessionId);
    }
  }
  // Grok fork children also bind the pending HAPI session id.
  if (agent === 'grok') {
    const existingSessionId = options.existingSessionId ?? options.sessionId;
    if (existingSessionId && !args.includes('--existing-session-id')) {
      args.push('--existing-session-id', existingSessionId);
    }
  }
  if (options.model) {
    args.push('--model', options.model);
  }
  if (options.effort && (agent === 'claude' || agent === 'grok' || agent === 'pi' || agent === 'agy')) {
    args.push('--effort', options.effort);
  }
  if (options.modelReasoningEffort && (agent === 'codex' || agent === 'opencode')) {
    args.push('--model-reasoning-effort', options.modelReasoningEffort);
  }
  if (options.serviceTier && agent === 'codex') {
    args.push('--service-tier', options.serviceTier);
  }
  if (options.collaborationMode && options.collaborationMode !== 'default' && agent === 'codex') {
    args.push('--collaboration-mode', options.collaborationMode);
  }
  if (options.copilotAgentMode && options.copilotAgentMode !== 'interactive' && agent === 'copilot') {
    args.push('--copilot-agent-mode', options.copilotAgentMode);
  }
  // Pi RPC mode has no permission switching; never pass these flags to it
  // (the Pi parser rejects --permission-mode and ignores --yolo).
  if (agent !== 'pi' && agent !== 'dsh') {
    if (options.permissionMode && (PERMISSION_MODES as readonly string[]).includes(options.permissionMode)) {
      args.push('--permission-mode', options.permissionMode);
    } else if (yolo) {
      args.push('--yolo');
    }
  }
  if (agent === 'cursor' && options.sessionType === 'worktree') {
    // Nested Cursor --worktree inside an existing linked git worktree hangs ACP
    // initialize (banner ignored, but never reaches protocolVersion / cursorSessionId).
    if (!isLinkedGitWorktree(options.directory)) {
      args.push('--cursor-worktree');
      const name = options.worktreeName?.trim();
      if (name) {
        args.push(name);
      }
    }
  }
  // Task assistant: Claude, Codex or agy. A reopen spawns again with the same
  // `assistant` options, so the role survives a resume.
  if (options.assistant && (agentCommand === 'claude' || agentCommand === 'codex' || agentCommand === 'agy')) {
    args.push('--dugong-role', 'assistant', '--dugong-workspace-user', options.assistant.workspaceUserId);
    for (const dir of options.assistant.addDirs) {
      args.push('--dugong-add-dir', dir);
    }
  }
  if (options.sandbox) {
    args.push('--dugong-sandbox', options.sandbox);
  }
  return args;
}

/**
 * Build child process env for a runner-spawned session.
 * Strips host hub production/management env vars (DB_PATH, deploy/bug-intake,
 * listen/push/notification, legacy home vars) and ambient pilot/goal-lead vars
 * so session wrappers never inherit host hub server configuration.
 * `DUGONG_HOME` stays on the CLI wrapper for runner/settings/logs access and is
 * stripped before spawning any underlying coding agent or terminal.
 */
export function buildSpawnChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraEnv: Record<string, string> | undefined,
  options: Pick<SpawnSessionOptions, 'pilotHandoff' | 'taskMemoryIndex' | 'assistant' | 'sandbox' | 'goalLead'>
): NodeJS.ProcessEnv {
  const sanitizedBaseEnv = stripHubProductionEnv(baseEnv, {
    allowBugfixSandboxConfig: options.sandbox === 'bugfix'
  });
  const env: NodeJS.ProcessEnv = {
    // Make JSC collect earlier so idle wrappers keep a lower heap
    // high-water mark. Placed before baseEnv so users can override it.
    BUN_JSC_forceRAMSize: String(256 * 1024 * 1024),
    ...sanitizedBaseEnv,
    ...extraEnv
  };
  if (options.pilotHandoff === true && !options.assistant && !options.sandbox) {
    env.DUGONG_PILOT_HANDOFF = '1';
  } else {
    delete env.DUGONG_PILOT_HANDOFF;
  }
  const goalLead = !options.assistant && !options.sandbox ? options.goalLead?.trim() : undefined;
  if (goalLead) {
    env.DUGONG_GOAL_LEAD = goalLead;
    delete env.DUGONG_PILOT_HANDOFF;
  } else {
    delete env.DUGONG_GOAL_LEAD;
  }
  const memoryIndex = goalLead ? undefined : options.taskMemoryIndex?.trim();
  if (memoryIndex && !options.assistant && !options.sandbox) {
    env.DUGONG_TASK_MEMORY_INDEX = memoryIndex.slice(0, 4000);
  } else {
    delete env.DUGONG_TASK_MEMORY_INDEX;
  }
  if (!extraEnv?.[MANAGED_ACCOUNT_ID_ENV]) {
    delete env[MANAGED_ACCOUNT_ID_ENV];
  }
  return env;
}
