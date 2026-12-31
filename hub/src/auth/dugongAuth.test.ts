import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Store } from '../store'
import { createPilot } from '../pilot'
import { resolveBugAdminUsers } from '../bugReports/notify'
import { AuthServiceError, DugongAuth, deriveUniqueUsername } from './dugongAuth'

const tempDirs: string[] = []

function makeStore(): Store {
    const dir = mkdtempSync(join(tmpdir(), 'dugong-auth-test-'))
    tempDirs.push(dir)
    return new Store(join(dir, 'dugong.db'))
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('DugongAuth (Better Auth embedded)', () => {
    it('derives clean unique usernames from legacy workspace user names', () => {
        const taken = new Set<string>(['kzz'])
        expect(deriveUniqueUsername('lee', '11111111-aaaa', taken)).toBe('lee')
        expect(deriveUniqueUsername('kzz', '22222222-bbbb', taken)).toBe('kzz-2')
        expect(deriveUniqueUsername('张三', 'abcdef12-3456', taken)).toBe('user-abcdef12')
    })

    it('migrates legacy workspace_users preserving IDs, foreign-keyed data, and env-seeded admin/pilot flags', async () => {
        const store = makeStore()
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        store.assistant.createMemory({
            namespace: 'default',
            workspaceUserId: kzz.id,
            scope: 'user',
            scopeRef: kzz.id,
            name: 'pref',
            description: 'desc',
            type: 'user',
            body: 'keep me',
            author: 'human',
            source: null
        })

        const auth = new DugongAuth({ store, jwtSecret: randomBytes(32) })
        await auth.initialize({ bugAdmins: ['kzz'], pilotUsers: ['kzz'] })

        expect(auth.hasActivatedAdmin()).toBe(false)
        const users = auth.listAdminUsers('default')
        expect(users).toHaveLength(2)

        const migratedKzz = users.find((u) => u.id === kzz.id)!
        const migratedLee = users.find((u) => u.id === lee.id)!
        expect(migratedKzz.username).toBe('kzz')
        expect(migratedKzz.role).toBe('admin')
        expect(migratedKzz.pilot).toBe(true)
        expect(migratedKzz.activated).toBe(false)
        expect(migratedKzz.paths).toEqual(['/home/kzz'])

        expect(migratedLee.username).toBe('lee')
        expect(migratedLee.role).toBe('member')
        expect(migratedLee.pilot).toBe(false)
        expect(migratedLee.activated).toBe(false)

        // Foreign-keyed assistant memory remains untouched
        expect(store.assistant.listMemories('default', kzz.id)).toHaveLength(1)

        // Default-on automation includes all active accounts regardless of legacy pilot column, while bug-admin remains DB role-gated
        const pilot = createPilot(store.workspaceUsers, [], (userId) => auth.isActiveUser(userId))
        expect(pilot.includesUser(kzz)).toBe(true)
        expect(pilot.includesUser(lee)).toBe(true)
        expect(resolveBugAdminUsers(store.workspaceUsers, null, auth.listActiveAdminUserIds()).map((u) => u.id)).toEqual([kzz.id])

        // Re-running initialize is idempotent
        await auth.initialize({ bugAdmins: ['kzz'], pilotUsers: ['kzz'] })
        expect(auth.listAdminUsers('default')).toHaveLength(2)
        store.close()
    })

    it('completes one-time bootstrap claiming an existing workspace user, then blocks further bootstraps', async () => {
        const store = makeStore()
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const auth = new DugongAuth({ store, jwtSecret: randomBytes(32) })
        await auth.initialize({ bugAdmins: ['kzz'], pilotUsers: ['kzz'] })

        const candidates = auth.listBootstrapCandidates('default')
        expect(candidates.map((c) => c.id)).toEqual([kzz.id])

        const session = await auth.completeBootstrap({
            claimUserId: kzz.id,
            username: 'kzz',
            password: 'AdminPassword123'
        })
        expect(session.user.id).toBe(kzz.id)
        expect(session.user.role).toBe('admin')
        expect(auth.hasActivatedAdmin()).toBe(true)

        // Session token validates immediately
        const verified = await auth.verifySessionToken(session.token)
        expect(verified?.id).toBe(kzz.id)
        expect(verified?.role).toBe('admin')

        // Second bootstrap attempt is permanently rejected
        await expect(auth.completeBootstrap({
            username: 'attacker',
            password: 'AttackerPassword123'
        })).rejects.toThrow(AuthServiceError)

        // Sign out revokes session immediately
        await auth.signOut(session.token)
        expect(await auth.verifySessionToken(session.token)).toBeNull()

        store.close()
    })

    it('supports password login, password change, one-time activation links, ban/revoke, and last-admin protection', async () => {
        const store = makeStore()
        const auth = new DugongAuth({ store, jwtSecret: randomBytes(32) })
        await auth.initialize()

        // Fresh install bootstrap
        const adminBoot = await auth.completeBootstrap({
            username: 'admin',
            name: 'Admin',
            password: 'AdminPassword123'
        })
        const adminId = adminBoot.user.id

        // Create member via one-time activation link
        const created = await auth.createAdminUser({
            username: 'lee',
            name: 'Lee',
            role: 'member',
            pilot: false,
            paths: ['/home/lee'],
            mustChangePassword: true
        })
        expect(created.user.activated).toBe(false)
        expect(created.activationToken).toBeDefined()

        // Unactivated user cannot sign in with password
        await expect(auth.signInWithUsername('lee', 'anything')).rejects.toThrow(AuthServiceError)

        // Inspect & redeem activation link
        const info = auth.inspectActivationToken(created.activationToken!)
        expect(info?.username).toBe('lee')
        const leeSession = await auth.redeemActivationToken(created.activationToken!, 'LeeSecret123')
        expect(leeSession.user.id).toBe(created.user.id)
        expect(leeSession.user.role).toBe('member')

        // Single-use: redeeming again fails
        await expect(auth.redeemActivationToken(created.activationToken!, 'AnotherPass123')).rejects.toThrow(AuthServiceError)

        // Member changes own password
        const changedUser = await auth.changePassword(leeSession.user.id, leeSession.token, 'LeeSecret123', 'LeeNewPass456')
        expect(changedUser.mustChangePassword).toBe(false)

        // Old password fails, new password succeeds
        await expect(auth.signInWithUsername('lee', 'LeeSecret123')).rejects.toThrow(AuthServiceError)
        const relogin = await auth.signInWithUsername('lee', 'LeeNewPass456')
        expect(relogin.user.id).toBe(created.user.id)

        // Active members are eligible by default; banning disables eligibility and revokes sessions immediately
        const pilot = createPilot(store.workspaceUsers, [], (userId) => auth.isActiveUser(userId))
        const leeWs = store.workspaceUsers.get(created.user.id, 'default')!
        expect(pilot.includesUser(leeWs)).toBe(true)

        // Banning revokes all active sessions immediately and blocks sign-in
        await auth.updateAdminUser(created.user.id, { banned: true }, adminId)
        expect(pilot.includesUser(leeWs)).toBe(false)
        expect(await auth.verifySessionToken(relogin.token)).toBeNull()
        await expect(auth.signInWithUsername('lee', 'LeeNewPass456')).rejects.toThrow(AuthServiceError)

        // Cannot demote or delete the last active admin
        await expect(auth.updateAdminUser(adminId, { role: 'member' }, adminId)).rejects.toThrow(AuthServiceError)
        await expect(auth.updateAdminUser(adminId, { banned: true }, adminId)).rejects.toThrow(AuthServiceError)
        expect(() => auth.deleteAdminUser(adminId, adminId)).toThrow(AuthServiceError)

        store.close()
    })

    it('auto-activates remaining legacy workspace users with default password 123 on bootstrap and supports original symbol names', async () => {
        const store = makeStore()
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const leeModel = store.workspaceUsers.create({ namespace: 'default', name: "lee'model", paths: ['/home/lee-model'] })

        const auth = new DugongAuth({ store, jwtSecret: randomBytes(32) })
        await auth.initialize({ bugAdmins: ['kzz'], pilotUsers: ['kzz'] })

        // Bootstrap admin with a 3-char password and auto-activate all sibling legacy users
        const adminBoot = await auth.completeBootstrap({
            claimUserId: kzz.id,
            username: 'kzz',
            password: '123'
        })
        expect(adminBoot.user.id).toBe(kzz.id)
        expect(adminBoot.user.mustChangePassword).toBe(false)

        // All 3 existing workspace users are preserved 1:1 and activated without forced password change
        const users = auth.listAdminUsers('default')
        expect(users.map((u) => u.id).sort()).toEqual([kzz.id, lee.id, leeModel.id].sort())
        for (const user of users) {
            expect(user.activated).toBe(true)
            expect(user.mustChangePassword).toBe(false)
        }

        // Regular member signs in immediately with default password `123` and can change to another 3-char password
        const leeSignIn = await auth.signInWithUsername('lee', '123')
        expect(leeSignIn.user.id).toBe(lee.id)
        expect(leeSignIn.user.mustChangePassword).toBe(false)
        const updatedLee = await auth.changePassword(lee.id, leeSignIn.token, '123', 'abc')
        expect(updatedLee.mustChangePassword).toBe(false)
        expect((await auth.signInWithUsername('lee', 'abc')).user.id).toBe(lee.id)

        // Legacy symbol display name (`lee'model` -> derived username `lee-model`) works with either input
        const byOriginalName = await auth.signInWithUsername("lee'model", '123')
        expect(byOriginalName.user.id).toBe(leeModel.id)
        expect(byOriginalName.user.username).toBe('lee-model')
        expect(byOriginalName.user.name).toBe("lee'model")
        expect(byOriginalName.user.mustChangePassword).toBe(false)

        const byDerivedUsername = await auth.signInWithUsername('lee-model', '123')
        expect(byDerivedUsername.user.id).toBe(leeModel.id)

        store.close()
    })
})
