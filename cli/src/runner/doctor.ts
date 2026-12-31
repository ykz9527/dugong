/**
 * Runner doctor utilities
 * 
 * Process discovery and cleanup functions for the runner
 * Helps diagnose and fix issues with hung or orphaned processes
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import psList from 'ps-list';
import { killProcess } from '@/utils/process';
import {
  extractSystemdUnitFromCgroupPath,
  parseLinuxCgroupV2Path,
  probeSystemdUserScope,
  resolveSessionMemoryLimitsFromEnv,
  type SystemdCommandRunner
} from './systemdScope';

/**
 * Find all HAPI CLI processes (including current process)
 */
export async function findAllHappyProcesses(): Promise<Array<{ pid: number, command: string, type: string }>> {
  try {
    const processes = await psList();
    const allProcesses: Array<{ pid: number, command: string, type: string }> = [];
    
    for (const proc of processes) {
      const cmd = proc.cmd || '';
      const name = proc.name || '';
      
      // Check if it's a HAPI process
      const isHappyBinary = name === 'dugong' || name === 'dugong.exe' || /\bdugong(\.exe)?\b/.test(cmd);
      // Dev mode: running via bun/node with src/index.ts (production uses compiled binary)
      const isDevMode = cmd.includes('src/index.ts');
      const isHappy = name.includes('happy') ||
                      name === 'node' && cmd.includes('happy-cli') ||
                      cmd.includes('happy-coder') ||
                      isHappyBinary ||
                      isDevMode;
      
      if (!isHappy) continue;

      // Classify process type
      let type = 'unknown';
      if (proc.pid === process.pid) {
        type = 'current';
      } else if (cmd.includes('--version')) {
        type = isDevMode ? 'dev-runner-version-check' : 'runner-version-check';
      } else if (cmd.includes('runner start-sync') || cmd.includes('runner start')) {
        type = isDevMode ? 'dev-runner' : 'runner';
      } else if (cmd.includes('--started-by runner')) {
        type = isDevMode ? 'dev-runner-spawned' : 'runner-spawned-session';
      } else if (cmd.includes('doctor')) {
        type = isDevMode ? 'dev-doctor' : 'doctor';
      } else if (cmd.includes('--yolo')) {
        type = 'dev-session';
      } else {
        type = isDevMode ? 'dev-related' : 'user-session';
      }

      allProcesses.push({ pid: proc.pid, command: cmd || name, type });
    }

    return allProcesses;
  } catch (error) {
    return [];
  }
}

/**
 * Find all runaway HAPI CLI processes that should be killed
 */
export async function findRunawayHappyProcesses(): Promise<Array<{ pid: number, command: string }>> {
  const allProcesses = await findAllHappyProcesses();
  
  // Filter to just runaway processes (excluding current process)
  return allProcesses
    .filter(p => 
      p.pid !== process.pid && (
        p.type === 'runner' ||
        p.type === 'dev-runner' ||
        p.type === 'runner-spawned-session' ||
        p.type === 'dev-runner-spawned' ||
        p.type === 'runner-version-check' ||
        p.type === 'dev-runner-version-check'
      )
    )
    .map(p => ({ pid: p.pid, command: p.command }));
}

/**
 * Kill all runaway HAPI CLI processes
 */
export async function killRunawayHappyProcesses(): Promise<{ killed: number, errors: Array<{ pid: number, error: string }> }> {
  const runawayProcesses = await findRunawayHappyProcesses();
  const errors: Array<{ pid: number, error: string }> = [];
  let killed = 0;
  
  for (const { pid, command } of runawayProcesses) {
    try {
      console.log(`Killing runaway process PID ${pid}: ${command}`);
      
      await killProcess(pid, false);

      // Wait a moment
      await new Promise(resolve => setTimeout(resolve, 1000));

      // Check if still alive
      const processes = await psList();
      const stillAlive = processes.find(p => p.pid === pid);
      if (stillAlive) {
        console.log(`Process PID ${pid} ignored termination request, using force kill`);
        await killProcess(pid, true);
      }
      
      console.log(`Successfully killed runaway process PID ${pid}`);
      killed++;
    } catch (error) {
      const errorMessage = (error as Error).message;
      errors.push({ pid, error: errorMessage });
      console.log(`Failed to kill process PID ${pid}: ${errorMessage}`);
    }
  }

  return { killed, errors };
}

export type RunnerHealthCheckSeverity = 'ok' | 'warn' | 'info';

export interface RunnerHealthCheckItem {
  id: 'systemd-session-scope' | 'systemd-oomd' | 'swap-headroom' | 'runner-oom-protection';
  severity: RunnerHealthCheckSeverity;
  title: string;
  detail: string;
  remediation?: string;
}

const GIB = 1024 ** 3;
const SMALL_SWAP_MIN_RAM_BYTES = 16 * GIB;
const SMALL_SWAP_MIN_SWAP_BYTES = 4 * GIB;
const HIGH_SWAP_USED_PERCENT = 85;

function formatGiB(bytes: number): string {
  const gib = bytes / GIB;
  return gib >= 10 ? `${gib.toFixed(1)} GiB` : `${gib.toFixed(2)} GiB`;
}

function defaultDoctorRunCommand(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<{ exitCode: number | null; stdout: string; stderr: string; errorCode?: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 128 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number };
        resolve({
          exitCode: typeof err.code === 'number' ? err.code : null,
          stdout: stdout ?? '',
          stderr: stderr || err.message || '',
          errorCode: typeof err.code === 'string' ? err.code : undefined
        });
      }
    );
  });
}

function defaultReadFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

export function parseProcMeminfoBytes(meminfo: string): {
  memTotalBytes?: number;
  swapTotalBytes?: number;
  swapFreeBytes?: number;
} {
  const readKb = (key: string): number | undefined => {
    for (const line of meminfo.split('\n')) {
      if (!line.startsWith(`${key}:`)) continue;
      const value = Number(line.split(/\s+/)[1]);
      return Number.isFinite(value) && value >= 0 ? value * 1024 : undefined;
    }
    return undefined;
  };
  return {
    memTotalBytes: readKb('MemTotal'),
    swapTotalBytes: readKb('SwapTotal'),
    swapFreeBytes: readKb('SwapFree')
  };
}

export function evaluateLinuxSwapHealth(input: {
  memTotalBytes?: number;
  swapTotalBytes?: number;
  swapFreeBytes?: number;
  oomdActive: boolean;
}): RunnerHealthCheckItem {
  const { memTotalBytes, swapTotalBytes, swapFreeBytes, oomdActive } = input;
  if (memTotalBytes === undefined || swapTotalBytes === undefined) {
    return {
      id: 'swap-headroom',
      severity: 'info',
      title: 'Swap headroom',
      detail: 'Unable to read /proc/meminfo swap counters'
    };
  }

  const swapUsedBytes = swapFreeBytes !== undefined
    ? Math.max(0, swapTotalBytes - swapFreeBytes)
    : undefined;
  const swapUsedPercent = swapTotalBytes > 0 && swapUsedBytes !== undefined
    ? Math.round((swapUsedBytes / swapTotalBytes) * 100)
    : 0;
  const swapRemediation = [
    'Expand swap (or configure zram) to absorb brief memory spikes without tripping systemd-oomd:',
    'sudo fallocate -l 16G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile'
  ].join('\n');

  if (swapTotalBytes === 0) {
    return {
      id: 'swap-headroom',
      severity: oomdActive ? 'warn' : 'info',
      title: 'Swap headroom',
      detail: `RAM ${formatGiB(memTotalBytes)}, Swap 0 GiB${oomdActive ? ' (systemd-oomd active: sudden pressure spikes can kill sessions quickly)' : ''}`,
      ...(oomdActive ? { remediation: swapRemediation } : {})
    };
  }

  const swapTooSmallForHost = memTotalBytes >= SMALL_SWAP_MIN_RAM_BYTES && swapTotalBytes < SMALL_SWAP_MIN_SWAP_BYTES;
  const swapNearlyFull = swapUsedPercent >= HIGH_SWAP_USED_PERCENT;

  if (swapTooSmallForHost || swapNearlyFull) {
    const reasons: string[] = [];
    if (swapTooSmallForHost) reasons.push(`swap < 4 GiB on a ${formatGiB(memTotalBytes)} host`);
    if (swapNearlyFull) reasons.push(`swap usage ${swapUsedPercent}% >= ${HIGH_SWAP_USED_PERCENT}%`);
    return {
      id: 'swap-headroom',
      severity: 'warn',
      title: 'Swap headroom',
      detail: `RAM ${formatGiB(memTotalBytes)}, Swap ${formatGiB(swapTotalBytes)} (${swapUsedPercent}% used) — ${reasons.join('; ')}${oomdActive ? '; systemd-oomd default SwapUsedLimit=90% can trigger aggressive kills' : ''}`,
      remediation: swapRemediation
    };
  }

  return {
    id: 'swap-headroom',
    severity: 'ok',
    title: 'Swap headroom',
    detail: `RAM ${formatGiB(memTotalBytes)}, Swap ${formatGiB(swapTotalBytes)} (${swapUsedPercent}% used)`
  };
}

export function parseRunnerServiceOomProperties(output: string): {
  managedOomPreference?: string;
  killMode?: string;
  memoryAccounting?: string;
} {
  let managedOomPreference: string | undefined;
  let killMode: string | undefined;
  let memoryAccounting: string | undefined;
  for (const rawLine of output.split('\n')) {
    const eq = rawLine.indexOf('=');
    if (eq === -1) continue;
    const key = rawLine.slice(0, eq).trim();
    const value = rawLine.slice(eq + 1).trim();
    if (key === 'ManagedOOMPreference' && value) managedOomPreference = value;
    else if (key === 'KillMode' && value) killMode = value;
    else if (key === 'MemoryAccounting' && value) memoryAccounting = value;
  }
  return { managedOomPreference, killMode, memoryAccounting };
}

export function evaluateRunnerServiceOomProtection(input: {
  serviceUnit: string | null;
  managedOomPreference?: string;
  killMode?: string;
  oomdActive: boolean;
}): RunnerHealthCheckItem {
  const { serviceUnit, managedOomPreference, killMode, oomdActive } = input;
  if (!serviceUnit) {
    return {
      id: 'runner-oom-protection',
      severity: 'info',
      title: 'Runner systemd OOM protection',
      detail: 'Runner is not currently detected inside a systemd user .service unit',
      remediation: 'When supervising dugong runner with systemd --user, set KillMode=process and ManagedOOMPreference=omit in [Service].'
    };
  }

  const missingOmit = managedOomPreference !== 'omit';
  const missingKillModeProcess = killMode !== undefined && killMode !== 'process';

  if (!missingOmit && !missingKillModeProcess) {
    return {
      id: 'runner-oom-protection',
      severity: 'ok',
      title: 'Runner systemd OOM protection',
      detail: `${serviceUnit} has ManagedOOMPreference=omit and KillMode=process`
    };
  }

  const issues: string[] = [];
  if (missingOmit) {
    issues.push(`ManagedOOMPreference=${managedOomPreference ?? 'none'} (recommended: omit)`);
  }
  if (missingKillModeProcess) {
    issues.push(`KillMode=${killMode} (recommended: process)`);
  }

  return {
    id: 'runner-oom-protection',
    severity: oomdActive || missingKillModeProcess ? 'warn' : 'info',
    title: 'Runner systemd OOM protection',
    detail: `${serviceUnit}: ${issues.join('; ')}`,
    remediation: [
      `mkdir -p ~/.config/systemd/user/${serviceUnit}.d`,
      `printf '[Service]\\nKillMode=process\\nManagedOOMPreference=omit\\n' > ~/.config/systemd/user/${serviceUnit}.d/oom-protect.conf`,
      `systemctl --user daemon-reload && systemctl --user restart ${serviceUnit}`
    ].join('\n')
  };
}

/**
 * Inspect Linux-specific memory pressure / systemd-oomd / per-session scope
 * isolation health for `dugong doctor` and `dugong runner status`.
 */
export async function checkRunnerLinuxOomHealth(options?: {
  runnerPid?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string | null;
  runCommand?: SystemdCommandRunner;
}): Promise<RunnerHealthCheckItem[]> {
  const targetPlatform = options?.platform ?? process.platform;
  if (targetPlatform !== 'linux') {
    return [];
  }

  const env = options?.env ?? process.env;
  const readFile = options?.readFile ?? defaultReadFileOrNull;
  const runCommand = options?.runCommand ?? defaultDoctorRunCommand;
  const items: RunnerHealthCheckItem[] = [];

  // 1. Per-session systemd scope isolation
  const scopeProbe = await probeSystemdUserScope({
    force: true,
    platform: targetPlatform,
    env,
    runCommand
  });
  const limits = resolveSessionMemoryLimitsFromEnv(env);
  const limitSummary = [
    limits.memoryHigh ? `MemoryHigh=${limits.memoryHigh}` : null,
    limits.memoryMax ? `MemoryMax=${limits.memoryMax}` : null
  ].filter(Boolean).join(', ');
  if (scopeProbe.available) {
    items.push({
      id: 'systemd-session-scope',
      severity: 'ok',
      title: 'Per-session systemd scope isolation',
      detail: `Enabled (dugong-session-<id>.scope via systemd-run --user --scope; ${limitSummary || 'no per-session memory cap configured'})`
    });
  } else {
    items.push({
      id: 'systemd-session-scope',
      severity: 'warn',
      title: 'Per-session systemd scope isolation',
      detail: `Unavailable (${scopeProbe.reason ?? 'systemd-run --user unavailable'}); sessions share the runner cgroup`,
      remediation: [
        'Ensure systemd --user D-Bus is reachable and lingering is enabled:',
        'loginctl enable-linger $USER',
        'Unset DUGONG_RUNNER_SYSTEMD_SCOPE=0 if set.'
      ].join('\n')
    });
  }

  // 2. systemd-oomd active check
  const oomdRes = await runCommand('systemctl', ['is-active', 'systemd-oomd'], 1_500);
  const oomdState = oomdRes.stdout.trim() || (oomdRes.exitCode === 0 ? 'active' : 'inactive');
  const oomdActive = oomdRes.exitCode === 0 && oomdState === 'active';
  items.push({
    id: 'systemd-oomd',
    severity: oomdActive && !scopeProbe.available ? 'warn' : oomdActive ? 'info' : 'ok',
    title: 'systemd-oomd status',
    detail: oomdActive
      ? scopeProbe.available
        ? 'Active — isolated session scopes prevent a single runaway session from killing the runner and other sessions'
        : 'Active — without per-session scope isolation, memory pressure can kill the runner unit and all sessions together'
      : `Not active (${oomdState})`
  });

  // 3. Swap headroom check
  const meminfoRaw = readFile('/proc/meminfo');
  const memCounters = meminfoRaw ? parseProcMeminfoBytes(meminfoRaw) : {};
  items.push(evaluateLinuxSwapHealth({ ...memCounters, oomdActive }));

  // 4. Runner unit ManagedOOMPreference=omit / KillMode=process check
  let runnerServiceUnit: string | null = null;
  if (options?.runnerPid && Number.isInteger(options.runnerPid) && options.runnerPid > 0) {
    const cgroupRaw = readFile(`/proc/${options.runnerPid}/cgroup`);
    const cgroupPath = cgroupRaw ? parseLinuxCgroupV2Path(cgroupRaw) : null;
    const unit = cgroupPath ? extractSystemdUnitFromCgroupPath(cgroupPath) : null;
    if (unit && unit.endsWith('.service')) {
      runnerServiceUnit = unit;
    }
  }

  if (runnerServiceUnit) {
    const showRes = await runCommand(
      'systemctl',
      ['--user', 'show', runnerServiceUnit, '-p', 'ManagedOOMPreference,KillMode,MemoryAccounting'],
      1_500
    );
    const props = showRes.exitCode === 0 ? parseRunnerServiceOomProperties(showRes.stdout) : {};
    items.push(evaluateRunnerServiceOomProtection({
      serviceUnit: runnerServiceUnit,
      managedOomPreference: props.managedOomPreference,
      killMode: props.killMode,
      oomdActive
    }));
  } else {
    items.push(evaluateRunnerServiceOomProtection({
      serviceUnit: null,
      oomdActive
    }));
  }

  return items;
}
