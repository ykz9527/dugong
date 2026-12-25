import { z } from 'zod'
import { WORKSPACE_USER_MAX_PATHS, WORKSPACE_USER_NAME_MAX_LENGTH } from './workspaceUser'

export const AUTH_USERNAME_REGEX = /^[a-zA-Z0-9._-]+$/
export const AUTH_PASSWORD_MIN_LENGTH = 6
export const AUTH_PASSWORD_MAX_LENGTH = 200

export const AuthUserRoleSchema = z.enum(['admin', 'member'])
export type AuthUserRole = z.infer<typeof AuthUserRoleSchema>

export const AuthUsernameSchema = z.string()
    .trim()
    .min(2, 'Username must be at least 2 characters')
    .max(60, 'Username must be at most 60 characters')
    .regex(AUTH_USERNAME_REGEX, 'Username may only contain letters, numbers, ".", "_" and "-"')

export const AuthPasswordSchema = z.string()
    .min(AUTH_PASSWORD_MIN_LENGTH, `Password must be at least ${AUTH_PASSWORD_MIN_LENGTH} characters`)
    .max(AUTH_PASSWORD_MAX_LENGTH, `Password must be at most ${AUTH_PASSWORD_MAX_LENGTH} characters`)

export const AuthUserSchema = z.object({
    id: z.string(),
    username: z.string(),
    name: z.string(),
    role: AuthUserRoleSchema,
    pilot: z.boolean(),
    namespace: z.string(),
    workspaceUserId: z.string(),
    mustChangePassword: z.boolean()
})
export type AuthUser = z.infer<typeof AuthUserSchema>

export const AuthStatusResponseSchema = z.object({
    mode: z.enum(['setup', 'password']),
    hasExistingWorkspaceUsers: z.boolean(),
    telegramEnabled: z.boolean()
})
export type AuthStatusResponse = z.infer<typeof AuthStatusResponseSchema>

export const AuthPasswordLoginRequestSchema = z.object({
    username: z.string().trim().min(1).max(60),
    password: z.string().min(1).max(AUTH_PASSWORD_MAX_LENGTH)
})
export type AuthPasswordLoginRequest = z.infer<typeof AuthPasswordLoginRequestSchema>

export const AuthChangePasswordRequestSchema = z.object({
    currentPassword: z.string().min(1).max(AUTH_PASSWORD_MAX_LENGTH),
    newPassword: AuthPasswordSchema
})
export type AuthChangePasswordRequest = z.infer<typeof AuthChangePasswordRequestSchema>

export const AuthActivateRequestSchema = z.object({
    token: z.string().trim().min(1).max(256),
    password: AuthPasswordSchema
})
export type AuthActivateRequest = z.infer<typeof AuthActivateRequestSchema>

export const AuthActivateInspectResponseSchema = z.object({
    username: z.string(),
    name: z.string()
})
export type AuthActivateInspectResponse = z.infer<typeof AuthActivateInspectResponseSchema>

export const AuthBootstrapInspectRequestSchema = z.object({
    accessToken: z.string().trim().min(1)
})
export type AuthBootstrapInspectRequest = z.infer<typeof AuthBootstrapInspectRequestSchema>

export const AuthBootstrapCandidateSchema = z.object({
    id: z.string(),
    username: z.string(),
    name: z.string(),
    role: AuthUserRoleSchema,
    pilot: z.boolean(),
    paths: z.array(z.string())
})
export type AuthBootstrapCandidate = z.infer<typeof AuthBootstrapCandidateSchema>

export const AuthBootstrapInspectResponseSchema = z.object({
    candidates: z.array(AuthBootstrapCandidateSchema)
})
export type AuthBootstrapInspectResponse = z.infer<typeof AuthBootstrapInspectResponseSchema>

export const AuthBootstrapCompleteRequestSchema = z.object({
    accessToken: z.string().trim().min(1),
    claimUserId: z.string().min(1).optional(),
    username: AuthUsernameSchema,
    name: z.string().trim().min(1).max(WORKSPACE_USER_NAME_MAX_LENGTH).optional(),
    password: AuthPasswordSchema
})
export type AuthBootstrapCompleteRequest = z.infer<typeof AuthBootstrapCompleteRequestSchema>

export const AdminUserSchema = z.object({
    id: z.string(),
    username: z.string(),
    name: z.string(),
    role: AuthUserRoleSchema,
    pilot: z.boolean(),
    banned: z.boolean(),
    activated: z.boolean(),
    mustChangePassword: z.boolean(),
    namespace: z.string(),
    paths: z.array(z.string()),
    activeSessionsCount: z.number().int().min(0),
    createdAt: z.number(),
    updatedAt: z.number()
})
export type AdminUser = z.infer<typeof AdminUserSchema>

export const AdminCreateUserRequestSchema = z.object({
    username: AuthUsernameSchema,
    name: z.string().trim().min(1).max(WORKSPACE_USER_NAME_MAX_LENGTH),
    password: AuthPasswordSchema.optional(),
    role: AuthUserRoleSchema.default('member'),
    pilot: z.boolean().default(false),
    paths: z.array(z.string()).max(WORKSPACE_USER_MAX_PATHS).default([]),
    mustChangePassword: z.boolean().default(true)
})
export type AdminCreateUserRequest = z.infer<typeof AdminCreateUserRequestSchema>

export const AdminUpdateUserRequestSchema = z.object({
    username: AuthUsernameSchema.optional(),
    name: z.string().trim().min(1).max(WORKSPACE_USER_NAME_MAX_LENGTH).optional(),
    role: AuthUserRoleSchema.optional(),
    pilot: z.boolean().optional(),
    paths: z.array(z.string()).max(WORKSPACE_USER_MAX_PATHS).optional(),
    banned: z.boolean().optional(),
    mustChangePassword: z.boolean().optional()
})
export type AdminUpdateUserRequest = z.infer<typeof AdminUpdateUserRequestSchema>

export const AdminResetPasswordRequestSchema = z.object({
    password: AuthPasswordSchema.optional(),
    mustChangePassword: z.boolean().default(true)
})
export type AdminResetPasswordRequest = z.infer<typeof AdminResetPasswordRequestSchema>

export type AdminUserListResponse = {
    users: AdminUser[]
}

export type AdminUserMutationResponse = {
    user: AdminUser
    activationToken?: string
    activationExpiresAt?: number
}

export type AuthMeResponse = {
    user: AuthUser
}
