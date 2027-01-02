import { Database } from 'bun:sqlite'
import { constants } from 'node:fs'
import { access, chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { readUserVersionFromDatabase } from './preSwapProbe'

type RollbackStrategy =
    | { mode: 'binary-only' }
    | { mode: 'binary-and-db'; dbBackupPath: string; fromSchema: number; toSchema: number }
    | { mode: 'unsafe'; message: string }

export function planRollbackStrategy(input: {
    schemaBefore: number
    schemaAfter: number
    backupBinarySchema: number | null
    dbBackupPath: string | null
}): RollbackStrategy {
    const oldBinaryMaxSchema = input.backupBinarySchema ?? input.schemaBefore
    if (input.schemaAfter <= oldBinaryMaxSchema) {
        return { mode: 'binary-only' }
    }

    if (
        input.dbBackupPath
        && input.schemaAfter > input.schemaBefore
        && input.schemaBefore <= oldBinaryMaxSchema
    ) {
        return {
            mode: 'binary-and-db',
            dbBackupPath: input.dbBackupPath,
            fromSchema: input.schemaAfter,
            toSchema: input.schemaBefore
        }
    }

    const backupHint = input.dbBackupPath ? `，备份文件：${input.dbBackupPath}` : ''
    return {
        mode: 'unsafe',
        message: `数据库当前为 v${input.schemaAfter}，旧程序仅支持 v${oldBinaryMaxSchema}，且停服前备份版本为 v${input.schemaBefore} 无法安全自动回滚${backupHint}`
    }
}

export async function verifyBinaryBackupReadable(
    backupPath: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
        await access(backupPath, constants.R_OK)
        return { ok: true }
    } catch {
        return { ok: false, reason: `旧程序备份不存在或不可读：${backupPath}` }
    }
}

export async function verifySqliteBackup(
    backupPath: string,
    expectedSchemaVersion: number
): Promise<{ ok: true; schemaVersion: number } | { ok: false; reason: string }> {
    try {
        await access(backupPath, constants.R_OK)
    } catch {
        return { ok: false, reason: `备份数据库不存在或不可读：${backupPath}` }
    }

    let db: Database | null = null
    try {
        db = new Database(backupPath, { readonly: true })
        const rows = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>
        const firstVal = rows.length === 1 ? Object.values(rows[0] ?? {})[0] : null
        if (firstVal !== 'ok') {
            return { ok: false, reason: `备份数据库完整性校验未通过（${String(firstVal ?? 'empty')}）：${backupPath}` }
        }
        const version = readUserVersionFromDatabase(db)
        if (version !== expectedSchemaVersion) {
            return {
                ok: false,
                reason: `备份数据库版本不匹配（期望 v${expectedSchemaVersion}，实际 v${version}）：${backupPath}`
            }
        }
        return { ok: true, schemaVersion: version }
    } catch (error) {
        return {
            ok: false,
            reason: `备份数据库校验失败（${error instanceof Error ? error.message : String(error)}）：${backupPath}`
        }
    } finally {
        db?.close()
    }
}

async function preserveFailedDatabaseSnapshot(
    liveDbPath: string,
    failedCopyPath: string
): Promise<void> {
    await rm(failedCopyPath, { force: true })
    for (const suffix of ['-wal', '-shm']) {
        await rm(`${failedCopyPath}${suffix}`, { force: true })
    }

    let failedDb: Database | null = null
    try {
        failedDb = new Database(liveDbPath)
        failedDb.exec('PRAGMA busy_timeout = 5000')
        failedDb.exec(`VACUUM INTO '${failedCopyPath.replace(/'/g, "''")}'`)
    } catch {
        failedDb?.close()
        failedDb = null
        await copyFile(liveDbPath, failedCopyPath)
        for (const suffix of ['-wal', '-shm']) {
            await copyFile(`${liveDbPath}${suffix}`, `${failedCopyPath}${suffix}`).catch(() => {})
        }
    } finally {
        failedDb?.close()
    }
    await chmod(failedCopyPath, 0o600).catch(() => {})
}

/**
 * Atomically restore the pre-swap SQLite backup after stopping the hub and
 * closing all deploy-process DB handles. Preserves a forensic copy of the
 * failed upgraded DB before swapping, clears stale WAL/SHM sidecars, and uses
 * a same-directory temp file + rename so liveDbPath is never half-written.
 */
export async function restoreDatabaseAtomicallyForRollback(input: {
    liveDbPath: string
    dbBackupPath: string
    backupDir: string
    tag: string
    expectedBackupSchema: number
    failedSchema: number
}): Promise<{ failedCopyPath: string; restoredSchema: number }> {
    const preCheck = await verifySqliteBackup(input.dbBackupPath, input.expectedBackupSchema)
    if (!preCheck.ok) {
        throw new Error(preCheck.reason)
    }

    await mkdir(input.backupDir, { recursive: true })
    const failedCopyPath = join(input.backupDir, `dugong-${input.tag}-failed-v${input.failedSchema}.db`)
    await preserveFailedDatabaseSnapshot(input.liveDbPath, failedCopyPath)

    const stagedPath = `${input.liveDbPath}.rollback-${input.tag}.tmp`
    await rm(stagedPath, { force: true })
    try {
        await copyFile(input.dbBackupPath, stagedPath)
        await chmod(stagedPath, 0o600).catch(() => {})
        const stagedCheck = await verifySqliteBackup(stagedPath, input.expectedBackupSchema)
        if (!stagedCheck.ok) {
            throw new Error(`恢复暂存副本校验失败：${stagedCheck.reason}`)
        }

        // Remove stale WAL/SHM from the failed upgraded schema before swapping
        // in the clean VACUUM-INTO backup so SQLite never replays mismatched frames.
        for (const suffix of ['-wal', '-shm']) {
            await rm(`${input.liveDbPath}${suffix}`, { force: true })
        }
        await rename(stagedPath, input.liveDbPath)
        await chmod(input.liveDbPath, 0o600).catch(() => {})
        return { failedCopyPath, restoredSchema: input.expectedBackupSchema }
    } catch (error) {
        await rm(stagedPath, { force: true }).catch(() => {})
        throw error
    }
}
