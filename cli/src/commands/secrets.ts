import { resolve } from 'node:path';
import chalk from 'chalk';
import {
    bindSecret,
    isValidSecretName,
    listProjectSecrets,
    redactSecrets,
    resolvePrimaryRepoKey,
    resolveProjectSecrets,
    unbindSecret,
    type BindSecretInput,
    type BoundSecretSummary,
    type ProjectSecretsListResult,
    type SecretCheckStatus,
    type SecretListEntry
} from '@/runner/secretResolver';
import { loadDugongConfig, type DugongSecretSpec } from '@/runner/worktreeSetup';
import { getInvokedCwd } from '@/utils/invokedCwd';
import type { CommandDefinition } from './types';

const MAX_STDIN_SECRET_BYTES = 1024 * 1024;

type ScopeArgs = {
    repoPath?: string;
    global: boolean;
    json: boolean;
};

type ParsedBindArgs = {
    name: string;
    repoPath?: string;
    global: boolean;
    json: boolean;
    provider:
        | { source: 'local-stdin' }
        | { source: 'onepassword'; ref: string; account?: string }
        | { source: 'aws'; secretId: string; region?: string; profile?: string; jsonKey?: string };
};

type ParsedUnbindArgs = ScopeArgs & {
    name: string;
};

type ParsedCheckArgs = {
    repoPath?: string;
    json: boolean;
};

function printHelp(): void {
    console.log(`
${chalk.bold('dugong secrets')} - Manage per-repo / global secret bindings and verify resolution

${chalk.bold('Usage:')}
  dugong secrets list [--repo <path> | --global] [--json]
  dugong secrets bind <NAME> --onepassword <op://...> [--account <acc>] [--repo <path> | --global] [--json]
  dugong secrets bind <NAME> --aws <secretId> [--region <r>] [--profile <p>] [--json-key <k>] [--repo <path> | --global] [--json]
  dugong secrets bind <NAME> --local-stdin [--repo <path> | --global] [--json]
  dugong secrets unbind <NAME> [--repo <path> | --global] [--json]
  dugong secrets check [--repo <path>] [--json]

${chalk.bold('Notes:')}
  - Secret names are declared in dugong.yaml (never write plaintext values into dugong.yaml).
  - Resolved secrets are injected into child process memory only (no plaintext .env files on disk).
`);
}

function readNextFlagValue(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
    const arg = args[index];
    const eqPrefix = `${flag}=`;
    if (arg.startsWith(eqPrefix)) {
        const value = arg.slice(eqPrefix.length);
        if (!value) {
            throw new Error(`Missing value for ${flag}.`);
        }
        return { value, nextIndex: index };
    }
    const next = args[index + 1];
    if (next === undefined || next === '') {
        throw new Error(`Missing value for ${flag}.`);
    }
    return { value: next, nextIndex: index + 1 };
}

function matchesFlag(arg: string, flag: string): boolean {
    return arg === flag || arg.startsWith(`${flag}=`);
}

function parseListArgs(args: readonly string[]): ScopeArgs {
    let repoPath: string | undefined;
    let global = false;
    let json = false;

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '--json') {
            json = true;
        } else if (arg === '--global') {
            global = true;
        } else if (matchesFlag(arg, '--repo')) {
            const parsed = readNextFlagValue(args, i, '--repo');
            repoPath = parsed.value;
            i = parsed.nextIndex;
        } else {
            throw new Error(`Unknown option for "secrets list": ${arg}`);
        }
    }

    if (global && repoPath) {
        throw new Error('Cannot combine --global and --repo.');
    }
    return { repoPath, global, json };
}

function parseCheckArgs(args: readonly string[]): ParsedCheckArgs {
    let repoPath: string | undefined;
    let json = false;

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '--json') {
            json = true;
        } else if (matchesFlag(arg, '--repo')) {
            const parsed = readNextFlagValue(args, i, '--repo');
            repoPath = parsed.value;
            i = parsed.nextIndex;
        } else {
            throw new Error(`Unknown option for "secrets check": ${arg}`);
        }
    }

    return { repoPath, json };
}

function parseUnbindArgs(args: readonly string[]): ParsedUnbindArgs {
    const positionals: string[] = [];
    let repoPath: string | undefined;
    let global = false;
    let json = false;

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '--json') {
            json = true;
        } else if (arg === '--global') {
            global = true;
        } else if (matchesFlag(arg, '--repo')) {
            const parsed = readNextFlagValue(args, i, '--repo');
            repoPath = parsed.value;
            i = parsed.nextIndex;
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option for "secrets unbind": ${arg}`);
        } else {
            positionals.push(arg);
        }
    }

    if (global && repoPath) {
        throw new Error('Cannot combine --global and --repo.');
    }
    if (positionals.length !== 1) {
        throw new Error('Usage: dugong secrets unbind <NAME> [--repo <path> | --global] [--json]');
    }
    return { name: positionals[0], repoPath, global, json };
}

type RawBindFlags = {
    positionals: string[];
    onepasswordRef?: string;
    account?: string;
    awsSecretId?: string;
    region?: string;
    profile?: string;
    jsonKey?: string;
    localStdin: boolean;
    repoPath?: string;
    global: boolean;
    json: boolean;
};

function scanBindFlags(args: readonly string[]): RawBindFlags {
    const flags: RawBindFlags = { positionals: [], localStdin: false, global: false, json: false };
    const valueFlagSetters: Array<[string, (val: string) => void]> = [
        ['--onepassword', (val) => { flags.onepasswordRef = val; }],
        ['--account', (val) => { flags.account = val; }],
        ['--aws', (val) => { flags.awsSecretId = val; }],
        ['--region', (val) => { flags.region = val; }],
        ['--profile', (val) => { flags.profile = val; }],
        ['--json-key', (val) => { flags.jsonKey = val; }],
        ['--repo', (val) => { flags.repoPath = val; }]
    ];

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '--json') {
            flags.json = true;
            continue;
        }
        if (arg === '--global') {
            flags.global = true;
            continue;
        }
        if (arg === '--local-stdin') {
            flags.localStdin = true;
            continue;
        }
        const matched = valueFlagSetters.find(([flag]) => matchesFlag(arg, flag));
        if (matched) {
            const parsed = readNextFlagValue(args, i, matched[0]);
            matched[1](parsed.value);
            i = parsed.nextIndex;
            continue;
        }
        if (arg.startsWith('-')) {
            throw new Error(`Unknown option for "secrets bind": ${arg}`);
        }
        flags.positionals.push(arg);
    }

    return flags;
}

function validateBindFlags(flags: RawBindFlags): ParsedBindArgs {
    if (flags.global && flags.repoPath) {
        throw new Error('Cannot combine --global and --repo.');
    }
    if (flags.positionals.length !== 1) {
        throw new Error(
            'Usage: dugong secrets bind <NAME> (--onepassword <op://...> | --aws <secretId> | --local-stdin) [--repo <path>] [--json]'
        );
    }
    const name = flags.positionals[0];
    if (!isValidSecretName(name)) {
        throw new Error(`Invalid secret name "${name}". Secret names must match /^[A-Z_][A-Z0-9_]*$/.`);
    }

    const providerCount = Number(flags.onepasswordRef !== undefined)
        + Number(flags.awsSecretId !== undefined)
        + Number(flags.localStdin);
    if (providerCount !== 1) {
        throw new Error('Specify exactly one source: --onepassword <op://...>, --aws <secretId>, or --local-stdin.');
    }

    if (flags.account !== undefined && flags.onepasswordRef === undefined) {
        throw new Error('--account can only be used with --onepassword.');
    }
    if ((flags.region !== undefined || flags.profile !== undefined || flags.jsonKey !== undefined) && flags.awsSecretId === undefined) {
        throw new Error('--region, --profile, and --json-key can only be used with --aws.');
    }

    const provider: ParsedBindArgs['provider'] = flags.localStdin
        ? { source: 'local-stdin' }
        : flags.onepasswordRef !== undefined
            ? {
                source: 'onepassword',
                ref: flags.onepasswordRef,
                ...(flags.account ? { account: flags.account } : {})
            }
            : {
                source: 'aws',
                secretId: flags.awsSecretId!,
                ...(flags.region ? { region: flags.region } : {}),
                ...(flags.profile ? { profile: flags.profile } : {}),
                ...(flags.jsonKey ? { jsonKey: flags.jsonKey } : {})
            };

    return {
        name,
        repoPath: flags.repoPath,
        global: flags.global,
        json: flags.json,
        provider
    };
}

async function readSecretFromStdin(stream: NodeJS.ReadableStream = process.stdin): Promise<string> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    for await (const chunk of stream) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
        totalBytes += buffer.byteLength;
        if (totalBytes > MAX_STDIN_SECRET_BYTES) {
            throw new Error(`Secret read from stdin exceeds ${MAX_STDIN_SECRET_BYTES} bytes limit.`);
        }
        chunks.push(buffer);
    }

    const value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
    if (value.length === 0) {
        throw new Error(
            'Refusing to bind an empty secret value from stdin. Pipe the value via stdin (e.g. printf "%s" "$VALUE" | dugong secrets bind NAME --local-stdin).'
        );
    }
    return value;
}

async function loadDeclaredSecretsForRepo(targetPath: string, primaryRoot: string): Promise<DugongSecretSpec[]> {
    const directConfig = await loadDugongConfig(targetPath);
    if (directConfig !== null) {
        return directConfig.secrets ?? [];
    }
    if (primaryRoot !== targetPath) {
        const primaryConfig = await loadDugongConfig(primaryRoot);
        if (primaryConfig !== null) {
            return primaryConfig.secrets ?? [];
        }
    }
    return [];
}

function formatListEntryRow(entry: SecretListEntry): string {
    const reqTag = entry.declared ? (entry.required ? 'required' : 'optional') : 'extra';
    const bindingText = entry.bound
        ? chalk.green(`${entry.sourceDetail ?? entry.source} [${entry.scope}]`)
        : chalk.yellow('unbound');
    const desc = entry.description ? ` — ${entry.description}` : '';
    return `  ${entry.name}  (${reqTag})  ${bindingText}${desc}`;
}

function renderListText(result: ProjectSecretsListResult): void {
    const header = result.scope === 'global'
        ? 'Global secret bindings:'
        : `Secrets for ${result.repoRoot}:`;
    console.log(chalk.bold(header));
    if (result.entries.length === 0) {
        console.log(chalk.gray('  No secrets declared in dugong.yaml or bound locally.'));
        return;
    }
    for (const entry of result.entries) {
        console.log(formatListEntryRow(entry));
    }
}

function renderBindText(summary: BoundSecretSummary): void {
    const scopeLabel = summary.scope === 'global' ? 'global' : `repo ${summary.repoRoot}`;
    console.log(chalk.green(`Bound secret ${summary.name} (${scopeLabel}) -> ${summary.sourceDetail}`));
}

function formatCheckRow(status: SecretCheckStatus): string[] {
    const reqTag = status.required ? 'required' : 'optional';
    if (status.status === 'ready') {
        const detail = status.sourceDetail ? ` [${status.sourceDetail}, ${status.scope}]` : '';
        return [`  ${chalk.green('READY')}    ${status.name} (${reqTag})${detail}`];
    }
    const labelColor = status.required ? chalk.red : chalk.yellow;
    const badge = status.status === 'missing' ? labelColor('MISSING') : labelColor('FAILED');
    const detail = status.sourceDetail ? ` [${status.sourceDetail}]` : '';
    const lines = [`  ${badge}  ${status.name} (${reqTag})${detail}`];
    if (status.error) {
        lines.push(chalk.gray(`           Error: ${status.error}`));
    }
    if (status.hint) {
        lines.push(chalk.gray(`           Hint: ${status.hint}`));
    }
    return lines;
}

function renderCheckText(repoRoot: string, statuses: readonly SecretCheckStatus[], summary: {
    ready: number;
    missing: number;
    failed: number;
    requiredFailed: number;
}): void {
    console.log(chalk.bold(`Secrets check for ${repoRoot}:`));
    if (statuses.length === 0) {
        console.log(chalk.gray('  No secrets declared in dugong.yaml.'));
        return;
    }
    for (const status of statuses) {
        for (const line of formatCheckRow(status)) {
            console.log(line);
        }
    }
    const requiredSuffix = summary.requiredFailed > 0
        ? ` (${summary.requiredFailed} required secret(s) unresolved)`
        : '';
    console.log(
        `Summary: ${summary.ready} ready, ${summary.missing} missing, ${summary.failed} failed${requiredSuffix}`
    );
}

async function handleList(args: readonly string[]): Promise<number> {
    const parsed = parseListArgs(args);
    if (parsed.global) {
        const result = await listProjectSecrets({ global: true });
        if (parsed.json) {
            console.log(JSON.stringify(result, null, 2));
        } else {
            renderListText(result);
        }
        return 0;
    }

    const targetPath = resolve(parsed.repoPath ?? getInvokedCwd());
    const primaryRoot = await resolvePrimaryRepoKey(targetPath);
    const secretSpecs = await loadDeclaredSecretsForRepo(targetPath, primaryRoot);
    const result = await listProjectSecrets({ repoRoot: primaryRoot, secretSpecs });

    if (parsed.json) {
        console.log(JSON.stringify(result, null, 2));
    } else {
        renderListText(result);
    }
    return 0;
}

async function handleBind(args: readonly string[]): Promise<number> {
    const parsed = validateBindFlags(scanBindFlags(args));
    let binding: BindSecretInput;
    if (parsed.provider.source === 'local-stdin') {
        const value = await readSecretFromStdin();
        binding = { source: 'local', value };
    } else {
        binding = parsed.provider;
    }

    const summary = parsed.global
        ? await bindSecret({ name: parsed.name, global: true, binding })
        : await bindSecret({
            name: parsed.name,
            repoRoot: resolve(parsed.repoPath ?? getInvokedCwd()),
            binding
        });

    if (parsed.json) {
        console.log(JSON.stringify(summary, null, 2));
    } else {
        renderBindText(summary);
    }
    return 0;
}

async function handleUnbind(args: readonly string[]): Promise<number> {
    const parsed = parseUnbindArgs(args);
    const result = parsed.global
        ? await unbindSecret({ name: parsed.name, global: true })
        : await unbindSecret({
            name: parsed.name,
            repoRoot: resolve(parsed.repoPath ?? getInvokedCwd())
        });

    if (parsed.json) {
        console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    } else if (result.removed) {
        const scopeLabel = result.scope === 'global' ? 'global' : `repo ${result.repoRoot}`;
        console.log(chalk.green(`Unbound secret ${result.name} (${scopeLabel})`));
    } else {
        const scopeLabel = result.scope === 'global' ? 'global' : `repo ${result.repoRoot}`;
        console.log(chalk.yellow(`Secret ${result.name} was not bound (${scopeLabel})`));
    }
    return 0;
}

async function handleCheck(args: readonly string[]): Promise<number> {
    const parsed = parseCheckArgs(args);
    const targetPath = resolve(parsed.repoPath ?? getInvokedCwd());
    const primaryRoot = await resolvePrimaryRepoKey(targetPath);
    const secretSpecs = await loadDeclaredSecretsForRepo(targetPath, primaryRoot);

    const resolved = await resolveProjectSecrets({
        repoRoot: primaryRoot,
        secretSpecs,
        bypassCache: true
    });
    const secretValues = Object.values(resolved.env);
    const statuses = resolved.statuses;

    let ready = 0;
    let missing = 0;
    let failed = 0;
    let requiredFailed = 0;
    for (const status of statuses) {
        if (status.status === 'ready') {
            ready += 1;
        } else if (status.status === 'missing') {
            missing += 1;
            if (status.required) {
                requiredFailed += 1;
            }
        } else {
            failed += 1;
            if (status.required) {
                requiredFailed += 1;
            }
        }
    }

    const ok = requiredFailed === 0;
    if (parsed.json) {
        const payload = JSON.stringify({
            ok,
            repoRoot: primaryRoot,
            total: statuses.length,
            ready,
            missing,
            failed,
            requiredFailed,
            statuses
        }, null, 2);
        console.log(secretValues.length > 0 ? redactSecrets(payload, secretValues) : payload);
    } else {
        renderCheckText(primaryRoot, statuses, { ready, missing, failed, requiredFailed });
    }

    return ok ? 0 : 1;
}

async function executeSecretsCommand(args: readonly string[]): Promise<number> {
    const subcommand = args[0];
    const rest = args.slice(1);

    if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
        printHelp();
        return 0;
    }

    switch (subcommand) {
        case 'list':
            return await handleList(rest);
        case 'bind':
            return await handleBind(rest);
        case 'unbind':
            return await handleUnbind(rest);
        case 'check':
            return await handleCheck(rest);
        default:
            throw new Error(`Unknown secrets subcommand: ${subcommand}`);
    }
}

export const secretsCommand: CommandDefinition = {
    name: 'secrets',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            const exitCode = await executeSecretsCommand(commandArgs);
            if (exitCode !== 0) {
                process.exit(exitCode);
            }
        } catch (error) {
            console.error(chalk.red('dugong secrets:'), error instanceof Error ? error.message : String(error));
            if (process.env.DEBUG) {
                console.error(error);
            }
            process.exit(1);
        }
    }
};
