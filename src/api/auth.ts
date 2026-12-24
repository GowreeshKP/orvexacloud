// --- Authentication Service ---
// Handles login, session management, credential verification, and store owner password management.
// Backed by the Orvexa Tech backend API with automatic synchronization across local storage.

import type { TenantConfig } from '@/types/tenant'
import { MOCK_TENANTS } from '@/data/mock-tenants'
import { mockStore } from '@/api/mock-store'
import { auditLogger } from '@/api/audit-logger'
import { API_BASE as API_BASE_FALLBACK, resolveApiBase, RENDER_API_BASE, forceRenderApi, apiFetch, clearForcedRenderApi } from '@/api/base'

/** Live API root — flips to Render when Cloudflare same-origin /api returns 429. */
const apiRoot = () => {
  try {
    return resolveApiBase()
  } catch {
    return API_BASE_FALLBACK
  }
}
import { absoluteOwnerLoginUrl, demoOwnerLogin, lookupDemoOwnerLogin, updateDemoOwnerLogin } from '@/lib/owner-login'

export interface SellerSession {
  userId: string
  name: string
  email: string
  role: 'seller'
  tenantId: string
  tenantSlug: string
  brandName: string
  loginTime: string
}

export interface AdminSession {
  userId: string
  name: string
  email: string
  role: 'super_admin'
  loginTime: string
}

export interface StoreCredentialInfo {
  loginId: string
  password: string
  tenantSlug: string
  tenantName: string
  ownerName: string
  roleLabel: string
  updatedAt?: string
  isPasswordRevoked?: boolean
  passwordResetPending?: boolean
  resetToken?: string
  resetUrl?: string
  resetRequestedAt?: string
}

// Initial demo credentials
export const DEFAULT_DEMO_SELLER_CREDENTIALS: StoreCredentialInfo[] = [
  {
    loginId: 'gowreesh@thelunarclothing.com',
    password: 'lunar@password',
    tenantSlug: 'lunar',
    tenantName: 'The Lunar Clothing',
    ownerName: 'Gowreesh KP',
    roleLabel: 'Store Owner',
  },
  {
    loginId: 'kavya@silkhaus.in',
    password: 'silk@password',
    tenantSlug: 'silkhaus',
    tenantName: 'Silk Haus',
    ownerName: 'Kavya Menon',
    roleLabel: 'Store Owner',
  },
  {
    loginId: 'arjun@khadistudio.co',
    password: 'khadi@password',
    tenantSlug: 'khadistudio',
    tenantName: 'Khadi Studio',
    ownerName: 'Arjun Patel',
    roleLabel: 'Store Owner',
  },
  {
    loginId: 'kavita@bloomweave.in',
    password: 'bloom@password',
    tenantSlug: 'bloomweave',
    tenantName: 'Bloom & Weave',
    ownerName: 'Kavita Reddy',
    roleLabel: 'Store Owner',
  },
]

export const DEMO_ADMIN_CREDENTIAL = {
  loginId: 'admin@orvexatech.com',
  password: 'admin@password',
  name: 'Orvexa Tech Super Admin',
  role: 'super_admin',
}

const SELLER_SESSION_KEY = 'lunar_seller_session'
const ADMIN_SESSION_KEY = 'lunar_admin_session'
const SELLER_TOKEN_KEY = 'lunar_seller_token'
const ADMIN_TOKEN_KEY = 'lunar_admin_token'
const REFRESH_TOKEN_KEY = 'orvexa_refresh_token'
const STORE_CREDENTIALS_KEY = 'orvexa_store_credentials_v1'

/** Single-flight refresh — refresh tokens are one-time use on the server. */
let refreshInFlight: Promise<string | null> | null = null

function readRefreshToken(): string | null {
  try {
    return localStorage.getItem(REFRESH_TOKEN_KEY)
  } catch {
    return null
  }
}

function writeRefreshToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(REFRESH_TOKEN_KEY, token)
    else localStorage.removeItem(REFRESH_TOKEN_KEY)
  } catch {
    // storage disabled
  }
}

function clearAuthTokens(): void {
  try {
    localStorage.removeItem(REFRESH_TOKEN_KEY)
    localStorage.removeItem(SELLER_TOKEN_KEY)
    localStorage.removeItem(ADMIN_TOKEN_KEY)
    localStorage.removeItem(ADMIN_SESSION_KEY)
    window.dispatchEvent(new Event('orvexa:admin-auth-lost'))
  } catch {
    // ignored
  }
}

function readTokenPayload(token: string | null): { role?: string; exp?: number } | null {
  if (!token) return null
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(base64)) as { role?: string; exp?: number }
  } catch {
    return null
  }
}

/**
 * Rotate the refresh token once and fan the new access token into the right role key.
 * Concurrent callers share one in-flight request so we never burn a rotated token.
 */
async function rotateAccessToken(): Promise<string | null> {
  if (refreshInFlight) return refreshInFlight

  refreshInFlight = (async () => {
    const attempt = async (storedRefresh: string): Promise<string | null> => {
      const res = await apiFetch('/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: storedRefresh }),
      })

      // Rate limits and server faults are temporary. Keep the saved session.
      if (res.status === 429 || res.status >= 500) return null

      if (!res.ok) {
        const current = readRefreshToken()
        // Another tab may already have rotated this one-time refresh token.
        if (current && current !== storedRefresh) return attempt(current)
        clearAuthTokens()
        return null
      }

      const data = await res.json().catch(() => ({}))
      const newToken = data.accessToken || data.token
      if (!newToken) {
        clearAuthTokens()
        return null
      }

      if (data.refreshToken) writeRefreshToken(data.refreshToken)

      const role = data.session?.role || readTokenPayload(String(newToken))?.role || null

      try {
        if (role === 'super_admin') {
          localStorage.setItem(ADMIN_TOKEN_KEY, newToken)
        } else {
          localStorage.setItem(SELLER_TOKEN_KEY, newToken)
        }
      } catch {
        // storage disabled
      }

      return newToken as string
    }

    const storedRefresh = readRefreshToken()
    if (!storedRefresh) return null

    try {
      return await attempt(storedRefresh)
    } catch {
      return null
    }
  })().finally(() => {
    refreshInFlight = null
  })

  return refreshInFlight
}

/**
 * Offline demo mode: local credential fallbacks and the browser-only credentials registry.
 * On in `vite dev`; production builds only enable it with VITE_DEMO_MODE=true. Outside demo
 * mode the backend is the only authority and no passwords are kept in the browser.
 */
export const DEMO_MODE = import.meta.env.DEV || import.meta.env.VITE_DEMO_MODE === 'true'

function getStoredCredentialsMap(): Record<string, StoreCredentialInfo> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {}
    const raw = localStorage.getItem(STORE_CREDENTIALS_KEY)
    if (raw) return JSON.parse(raw)
  } catch (e) {
    console.warn('Failed to read stored credentials map', e)
  }
  return {}
}

function saveStoredCredentialsMap(map: Record<string, StoreCredentialInfo>): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const safe = DEMO_MODE
        ? map
        : Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { ...v, password: '', resetToken: undefined, resetUrl: undefined }]))
      localStorage.setItem(STORE_CREDENTIALS_KEY, JSON.stringify(safe))
      window.dispatchEvent(new CustomEvent('orvexa:credentials-updated', { detail: map }))
    }
  } catch (e) {
    console.warn('Failed to save stored credentials map', e)
  }
}

function isTokenExpired(token: string | null): boolean {
  if (!token) return true
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return true
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const payload = JSON.parse(decodeURIComponent(atob(base64).split('').map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join('')))
    if (!payload.exp) return false
    return Date.now() >= (payload.exp * 1000 - 30000)
  } catch {
    return true
  }
}

export const authService = {
  // ─────────────────────────────────────────────────────────
  // STORE CREDENTIALS REGISTRY
  // ─────────────────────────────────────────────────────────
  getStoreCredentialsList(): StoreCredentialInfo[] {
    const customMap = getStoredCredentialsMap()
    const allTenants = mockStore.getAllTenants()

    // Build unified credentials list
    const result: StoreCredentialInfo[] = []
    const seenSlugs = new Set<string>()

    // 1. Process all known tenants
    for (const tenant of allTenants) {
      seenSlugs.add(tenant.slug)
      const custom = customMap[tenant.slug]
      if (custom) {
        result.push(custom)
      } else {
        const demo = DEFAULT_DEMO_SELLER_CREDENTIALS.find((d) => d.tenantSlug === tenant.slug)
        result.push({
          loginId: tenant.ownerEmail || (demo?.loginId ?? `${tenant.slug}@store.com`),
          password: DEMO_MODE ? demo?.password || `${tenant.slug}@password` : '',
          tenantSlug: tenant.slug,
          tenantName: tenant.brandName || tenant.name || 'Store',
          ownerName: tenant.ownerName || 'Store Owner',
          roleLabel: 'Store Owner',
        })
      }
    }

    // 2. Add any custom items not yet in tenants
    for (const [slug, cred] of Object.entries(customMap)) {
      if (!seenSlugs.has(slug)) {
        result.push(cred)
      }
    }

    return result
  },

  getStoreCredential(slug: string): StoreCredentialInfo {
    const list = this.getStoreCredentialsList()
    const found = list.find((c) => c.tenantSlug.toLowerCase() === slug.toLowerCase())
    if (found) return found

    const tenant = mockStore.getTenantBySlug(slug)
    return {
      loginId: tenant?.ownerEmail || `${slug}@store.com`,
      password: DEMO_MODE ? `${slug}@password` : '',
      tenantSlug: slug,
      tenantName: tenant?.brandName || slug,
      ownerName: tenant?.ownerName || 'Store Owner',
      roleLabel: 'Store Owner',
    }
  },

  // ─────────────────────────────────────────────────────────
  // SUPER ADMIN: TRIGGER PASSWORD RESET EMAIL & REVOKE OLD PASSWORD
  // ─────────────────────────────────────────────────────────
  async triggerStorePasswordReset(
    tenantSlug: string,
    email?: string
  ): Promise<{
    success: boolean
    message: string
    resetToken: string
    resetUrl: string
    ownerEmail: string
    error?: string
  }> {
    const slug = tenantSlug.trim().toLowerCase()
    let token = await this.getValidAdminToken()
    let backendData: any = null

    if (!token) {
      const message = 'Your Super Admin session expired. Sign in again.'
      return { success: false, message, error: message, resetToken: '', resetUrl: '', ownerEmail: '' }
    }

    try {
      let res = await fetch(`${apiRoot()}/admin/tenants/${slug}/trigger-password-reset`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ email }),
      })

      if (res.status === 401) {
        token = await this.refreshAdminToken()
        if (token) {
          res = await fetch(`${apiRoot()}/admin/tenants/${slug}/trigger-password-reset`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ email }),
          })
        }
      }

      if (res.ok) {
        backendData = await res.json()
      } else if (!DEMO_MODE) {
        const err = await res.json().catch(() => ({}))
        const message = err.error || 'The password reset could not be started.'
        return { success: false, message, error: message, resetToken: '', resetUrl: '', ownerEmail: '' }
      }
    } catch (err) {
      if (!DEMO_MODE) {
        const message = 'Could not reach the server. The password was not reset.'
        return { success: false, message, error: message, resetToken: '', resetUrl: '', ownerEmail: '' }
      }
      console.warn('Backend trigger-password-reset offline, running demo fallback:', err)
    }

    const customMap = getStoredCredentialsMap()
    const prev = customMap[slug] || this.getStoreCredential(slug)
    const targetEmail = backendData?.ownerEmail || (email ? email.trim().toLowerCase() : prev.loginId)

    // Only demo mode invents a local token; real links come from the backend (single-use, hashed server-side).
    const resetToken = backendData?.resetToken || `demo_${crypto.randomUUID()}`
    const resetUrl =
      backendData?.resetUrl || `${window.location.origin}/?reset_token=${resetToken}&slug=${slug}`

    // Immediately revoke current password in local credentials store
    customMap[slug] = {
      ...prev,
      loginId: targetEmail,
      password: `REVOKED_RESET_REQUIRED_${Date.now()}`,
      isPasswordRevoked: true,
      passwordResetPending: true,
      resetToken,
      resetUrl,
      resetRequestedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    saveStoredCredentialsMap(customMap)

    auditLogger.log({
      actorId: 'admin_master_001',
      actorName: 'Super Admin',
      actorRole: 'super_admin',
      tenantSlug: slug,
      tenantName: prev.tenantName,
      action: 'STORE_PASSWORD_RESET_DISPATCHED',
      category: 'security',
      severity: 'security',
      details: `Password reset dispatched to ${targetEmail} for store "${prev.tenantName}". Old password was immediately revoked.`,
      metadata: { slug, email: targetEmail },
    })

    return {
      success: true,
      message: backendData?.message || `Password reset email dispatched to ${targetEmail}. Previous password has been revoked immediately.`,
      resetToken,
      resetUrl,
      ownerEmail: targetEmail,
    }
  },

  // ─────────────────────────────────────────────────────────
  // COMPLETE PASSWORD RESET VIA EMAIL LINK / TOKEN
  // ─────────────────────────────────────────────────────────
  async completePasswordReset(
    tenantSlug: string,
    resetToken: string,
    newPassword: string
  ): Promise<{ success: boolean; message: string; error?: string }> {
    const slug = tenantSlug.trim().toLowerCase()

    try {
      const res = await fetch(`${apiRoot()}/auth/seller/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantSlug: slug, resetToken, newPassword }),
      })
      const data = await res.json()
      if (!res.ok) {
        return { success: false, message: data.error || 'Failed to reset password.', error: data.error || 'Failed to reset password.' }
      }
    } catch {
      if (!DEMO_MODE) {
        const message = 'Could not reach the server. Please try again.'
        return { success: false, message, error: message }
      }
    }

    const customMap = getStoredCredentialsMap()
    const prev = customMap[slug] || this.getStoreCredential(slug)
    customMap[slug] = {
      ...prev,
      password: newPassword,
      isPasswordRevoked: false,
      passwordResetPending: false,
      resetToken: undefined,
      resetUrl: undefined,
      resetRequestedAt: undefined,
      updatedAt: new Date().toISOString(),
    }
    saveStoredCredentialsMap(customMap)

    auditLogger.log({
      actorId: `usr_${slug}`,
      actorName: prev.ownerName,
      actorRole: 'seller',
      tenantSlug: slug,
      tenantName: prev.tenantName,
      action: 'STORE_PASSWORD_RESET_COMPLETED',
      category: 'security',
      severity: 'security',
      details: `Store owner successfully reset their password via email reset token for ${prev.tenantName}.`,
      metadata: { slug, email: prev.loginId },
    })

    return {
      success: true,
      message: 'Password successfully updated! You can now log in with your new password.',
    }
  },

  // ─────────────────────────────────────────────────────────
  // SUPER ADMIN: UPDATE STORE PROFILE INFO (NAME, EMAIL, PHONE, SLUG)
  // ─────────────────────────────────────────────────────────
  async updateStoreCredentialsAdmin(
    tenantSlug: string,
    updates: {
      ownerEmail?: string
      ownerName?: string
      ownerPhone?: string
      newPassword?: string
      newSlug?: string
    }
  ): Promise<{ success: boolean; message: string; error?: string }> {
    const slug = tenantSlug.trim().toLowerCase()
    let token = await this.getValidAdminToken()
    if (!token) {
      const message = 'Your Super Admin session expired. Sign in again.'
      return { success: false, message, error: message }
    }

    // 1. Update remote backend API if reachable
    try {
      let response = await fetch(`${apiRoot()}/admin/tenants/${slug}/credentials`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(updates),
      })

      if (response.status === 401) {
        token = await this.refreshAdminToken()
        if (token) {
          response = await fetch(`${apiRoot()}/admin/tenants/${slug}/credentials`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(updates),
          })
        }
      }

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}))
        if (!DEMO_MODE) {
          const message = errData.error || 'Failed to update credentials.'
          return { success: false, message, error: message }
        }
        console.warn('Backend credentials update returned error:', errData.error)
      }
    } catch {
      if (!DEMO_MODE) {
        const message = 'Could not reach the server. Nothing was changed.'
        return { success: false, message, error: message }
      }
    }

    // 2. Update local mockStore
    const targetSlug = updates.newSlug ? updates.newSlug.trim().toLowerCase() : slug
    const tenant = mockStore.getTenantBySlug(slug)
    if (tenant) {
      mockStore.updateTenant(tenant.id, {
        ...(updates.ownerEmail ? { ownerEmail: updates.ownerEmail.trim().toLowerCase() } : {}),
        ...(updates.ownerName ? { ownerName: updates.ownerName.trim() } : {}),
        ...(updates.ownerPhone !== undefined ? { ownerPhone: updates.ownerPhone } : {}),
        ...(updates.newSlug ? { slug: targetSlug } : {}),
      })
    }

    // 3. Save to local credentials registry
    const customMap = getStoredCredentialsMap()
    const prev = customMap[slug] || this.getStoreCredential(slug)
    const updatedCred: StoreCredentialInfo = {
      ...prev,
      loginId: updates.ownerEmail ? updates.ownerEmail.trim().toLowerCase() : prev.loginId,
      ownerName: updates.ownerName ? updates.ownerName.trim() : prev.ownerName,
      password: updates.newPassword ? updates.newPassword.trim() : prev.password,
      tenantSlug: targetSlug,
      tenantName: tenant?.brandName || prev.tenantName,
      updatedAt: new Date().toISOString(),
    }

    if (updates.newSlug && updates.newSlug !== slug) {
      delete customMap[slug]
    }
    customMap[targetSlug] = updatedCred
    saveStoredCredentialsMap(customMap)

    // Log security audit event
    auditLogger.log({
      actorId: 'admin_master_001',
      actorName: 'Super Admin',
      actorRole: 'super_admin',
      tenantSlug: targetSlug,
      tenantName: updatedCred.tenantName,
      action: 'STORE_CREDENTIALS_RESET_BY_ADMIN',
      category: 'security',
      severity: 'security',
      details: `Super Admin updated login credentials for ${updatedCred.tenantName} (${targetSlug}) — Login Email: ${updatedCred.loginId}.`,
      metadata: { targetSlug, ownerEmail: updatedCred.loginId, passwordChanged: !!updates.newPassword },
    })

    return {
      success: true,
      message: `Credentials updated successfully for ${updatedCred.tenantName}!`,
    }
  },

  // ─────────────────────────────────────────────────────────
  // STORE OWNER: SELF-SERVICE CHANGE PASSWORD & EMAIL
  // ─────────────────────────────────────────────────────────
  async changeSellerPassword(
    tenantSlug: string,
    params: {
      currentPassword?: string
      newPassword: string
      newEmail?: string
      ownerName?: string
    }
  ): Promise<{ success: boolean; message: string; error?: string }> {
    const slug = tenantSlug.trim().toLowerCase()

    if (!params.newPassword || params.newPassword.length < 8) {
      return { success: false, message: 'Password must be at least 8 characters.', error: 'Password too short' }
    }

    if (DEMO_MODE && params.currentPassword !== undefined) {
      const stored = getStoredCredentialsMap()[slug] || this.getStoreCredential(slug)
      if (stored.password !== params.currentPassword.trim()) {
        return {
          success: false,
          message: 'Current password is incorrect. Please try again.',
          error: 'Current password is incorrect',
        }
      }
    }

    // 1. Attempt backend update
    try {
      const response = await fetch(`${apiRoot()}/auth/seller/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug,
          currentPassword: params.currentPassword,
          newPassword: params.newPassword,
        }),
      })
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}))
        if (!DEMO_MODE || errData.error?.includes('Current password')) {
          const message = errData.error || 'Failed to update password.'
          return { success: false, message, error: message }
        }
      }
    } catch {
      if (!DEMO_MODE) {
        const message = 'Could not reach the server. Your password was not changed.'
        return { success: false, message, error: message }
      }
    }

    // 2. Update local mockStore
    const tenant = mockStore.getTenantBySlug(slug)
    if (tenant) {
      mockStore.updateTenant(tenant.id, {
        ...(params.newEmail ? { ownerEmail: params.newEmail.trim().toLowerCase() } : {}),
        ...(params.ownerName ? { ownerName: params.ownerName.trim() } : {}),
      })
    }

    // 3. Update local credentials store
    const customMap = getStoredCredentialsMap()
    const prev = customMap[slug] || this.getStoreCredential(slug)
    customMap[slug] = {
      ...prev,
      password: params.newPassword.trim(),
      loginId: params.newEmail ? params.newEmail.trim().toLowerCase() : prev.loginId,
      ownerName: params.ownerName ? params.ownerName.trim() : prev.ownerName,
      updatedAt: new Date().toISOString(),
    }
    saveStoredCredentialsMap(customMap)

    // Log security audit event
    auditLogger.log({
      actorId: `usr_${slug}`,
      actorName: params.ownerName || prev.ownerName,
      actorRole: 'seller',
      tenantSlug: slug,
      tenantName: prev.tenantName,
      action: 'STORE_PASSWORD_CHANGED',
      category: 'security',
      severity: 'security',
      details: `Store Owner changed dashboard access password and updated profile email to ${params.newEmail || prev.loginId}.`,
      metadata: { slug, email: params.newEmail || prev.loginId },
    })

    return {
      success: true,
      message: 'Password successfully updated! Your new credentials are now active.',
    }
  },

  // ─────────────────────────────────────────────────────────
  // SELLER LOGIN
  // ─────────────────────────────────────────────────────────
  async loginSeller(
    loginId: string,
    password: string,
    ownerLoginKey?: string,
    tenantSlug?: string
  ): Promise<{ success: boolean; session?: SellerSession; error?: string }> {
    const cleanId = loginId.trim().toLowerCase()
    const cleanPass = password.trim()

    try {
      const response = await fetch(`${apiRoot()}/auth/seller/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          loginId: cleanId,
          password: cleanPass,
          ...(ownerLoginKey ? { ownerLoginKey } : {}),
          ...(tenantSlug && !ownerLoginKey ? { tenantSlug: tenantSlug.trim().toLowerCase() } : {}),
        }),
      })

      const data = await response.json().catch(() => ({}))

      // Never fall through to a tokenless demo session on 401 — store APIs would keep failing.
      if (!response.ok) {
        if (DEMO_MODE && response.status >= 500) throw new Error('auth server unavailable')
        return { success: false, error: data.error || 'Invalid login ID or password.' }
      }

      const token = data.accessToken || data.token
      if (!token || !data.session) {
        return {
          success: false,
          error: 'Seller login succeeded but no access token was returned. Check the API server.',
        }
      }

      const session: SellerSession = data.session
      try {
        localStorage.setItem(SELLER_SESSION_KEY, JSON.stringify(session))
        localStorage.setItem(SELLER_TOKEN_KEY, token)
        if (data.refreshToken) writeRefreshToken(data.refreshToken)
      } catch {
        // storage disabled
      }

      auditLogger.log({
        actorId: session.userId,
        actorName: session.name,
        actorRole: 'seller',
        tenantSlug: session.tenantSlug,
        tenantName: session.brandName,
        action: 'SELLER_LOGIN_SUCCESS',
        category: 'auth',
        severity: 'info',
        details: `Merchant ${session.name} logged into dashboard for ${session.brandName}.`,
      })

      return { success: true, session }
    } catch {
      if (!DEMO_MODE) {
        return { success: false, error: 'Could not reach the authentication server. Please check your connection.' }
      }
      // ── Demo mode only when the API is unreachable ──────────
      const bound = ownerLoginKey ? lookupDemoOwnerLogin(ownerLoginKey) : null
      if (ownerLoginKey && (!bound || bound.revoked)) {
        return { success: false, error: 'Invalid login credentials. Please check your email or password.' }
      }
      const allCreds = this.getStoreCredentialsList()

      const matchingAccount = allCreds.find(
        (c) => c.loginId.toLowerCase() === cleanId || c.tenantSlug.toLowerCase() === cleanId
      )

      if (
        matchingAccount &&
        (matchingAccount.isPasswordRevoked ||
          matchingAccount.passwordResetPending ||
          matchingAccount.password.startsWith('REVOKED_'))
      ) {
        return {
          success: false,
          error: `Your password was reset by an administrator. Please check your email (${matchingAccount.loginId}) and use the reset link to create a new password.`,
        }
      }

      const foundCred = allCreds.find(
        (c) =>
          (c.loginId.toLowerCase() === cleanId || c.tenantSlug.toLowerCase() === cleanId) &&
          c.password === cleanPass
      )

      if (foundCred && (!bound || foundCred.tenantSlug === bound.slug)) {
        const tenant: TenantConfig | null = mockStore.getTenantBySlug(foundCred.tenantSlug) ||
          MOCK_TENANTS.find((t) => t.slug === foundCred.tenantSlug) || null

        const session: SellerSession = {
          userId: `usr_${foundCred.tenantSlug}_session`,
          name: foundCred.ownerName,
          email: foundCred.loginId,
          role: 'seller',
          tenantId: tenant?.id || `tenant_${foundCred.tenantSlug}`,
          tenantSlug: foundCred.tenantSlug,
          brandName: foundCred.tenantName,
          loginTime: new Date().toISOString(),
        }
        try {
          localStorage.setItem(SELLER_SESSION_KEY, JSON.stringify(session))
          localStorage.removeItem(SELLER_TOKEN_KEY)
        } catch {
          // ignored
        }

        auditLogger.log({
          actorId: session.userId,
          actorName: session.name,
          actorRole: 'seller',
          tenantSlug: session.tenantSlug,
          tenantName: session.brandName,
          action: 'SELLER_LOGIN_SUCCESS',
          category: 'auth',
          severity: 'info',
          details: `Merchant ${session.name} logged into dashboard for ${session.brandName}.`,
        })

        return { success: true, session }
      }

      if (ownerLoginKey) {
        return { success: false, error: 'Invalid login credentials. Please check your email or password.' }
      }
      return { success: false, error: 'Could not reach the authentication server. Please check your connection.' }
    }
  },

  getSellerSession(): SellerSession | null {
    try {
      const stored = localStorage.getItem(SELLER_SESSION_KEY)
      if (stored) {
        return JSON.parse(stored) as SellerSession
      }
    } catch {
      return null
    }
    return null
  },

  getSellerToken(): string | null {
    try {
      return localStorage.getItem(SELLER_TOKEN_KEY)
    } catch {
      return null
    }
  },

  /** Shared single-flight refresh used by seller + admin + AuthContext. */
  async refreshAccessToken(): Promise<string | null> {
    return rotateAccessToken()
  },

  async refreshSellerToken(): Promise<string | null> {
    return rotateAccessToken()
  },

  async getValidSellerToken(): Promise<string | null> {
    let token = this.getSellerToken()
    if (!token || isTokenExpired(token)) {
      token = await this.refreshSellerToken()
    }
    return token
  },

  /** Prefer merchant JWT; fall back to Super Admin JWT (platform can manage any store). */
  async getStoreAccessToken(): Promise<string | null> {
    const seller = await this.getValidSellerToken()
    if (seller) return seller
    return this.getValidAdminToken()
  },

  /**
   * Authenticated store API fetch. On 401, rotates the refresh token once and retries —
   * covers expired access JWTs and tokens invalidated after a JWT secret / password change
   * (client-side exp checks cannot detect those).
   */
  async storeAuthFetch(input: string, init: RequestInit = {}): Promise<Response> {
    const withAuth = (token: string | null): RequestInit => {
      const headers = new Headers(init.headers || {})
      if (token) headers.set('Authorization', `Bearer ${token}`)
      if (
        init.body != null &&
        !(init.body instanceof FormData) &&
        !headers.has('Content-Type')
      ) {
        headers.set('Content-Type', 'application/json')
      }
      return { ...init, headers }
    }

    // Cloudflare edge 429s — pause authenticated polls briefly instead of hammering.
    try {
      const until = Number(sessionStorage.getItem('orvexa_api_backoff_until') || 0)
      if (until > Date.now()) {
        return new Response(JSON.stringify({ error: 'Too many requests. Please wait a moment.' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        })
      }
    } catch {
      // storage disabled
    }

    const toRender = (target: string) =>
      target
        .replace(/^\/api(?=\/|$)/, RENDER_API_BASE)
        .replace(/https?:\/\/[^/]+\/api(?=\/|$)/, RENDER_API_BASE)

    let url = typeof input === 'string' ? input : String(input)
    // If a caller still built a same-origin /api URL, rewrite to the active base.
    if (url.startsWith('/api/') || url.startsWith('/api?')) {
      url = `${apiRoot()}${url.slice(4)}`
    } else if (apiRoot() === RENDER_API_BASE && /https?:\/\/(?!orvexa-api-nskw\.onrender\.com)[^/]+\/api\//.test(url)) {
      url = toRender(url)
    }

    let token = await this.getStoreAccessToken()
    let res = await fetch(url, withAuth(token))
    if (res.status === 429) {
      try {
        sessionStorage.setItem('orvexa_api_backoff_until', String(Date.now() + 60_000))
      } catch {
        // storage disabled
      }
      if (!url.includes('onrender.com')) {
        forceRenderApi(true)
        res = await fetch(toRender(url), withAuth(token))
      }
      return res
    }
    if (res.status !== 401) return res

    token = await this.refreshAccessToken()
    if (!token) {
      try {
        if (localStorage.getItem(SELLER_SESSION_KEY)) {
          localStorage.removeItem(SELLER_SESSION_KEY)
          localStorage.removeItem(SELLER_TOKEN_KEY)
          window.dispatchEvent(new Event('orvexa:seller-auth-lost'))
        }
      } catch {
        // storage disabled
      }
      return res
    }
    return fetch(url, withAuth(token))
  },

  logoutSeller() {
    try {
      localStorage.removeItem(SELLER_SESSION_KEY)
      localStorage.removeItem(SELLER_TOKEN_KEY)
      // Drop refresh only when there is no platform admin session still signed in.
      if (!localStorage.getItem(ADMIN_SESSION_KEY)) writeRefreshToken(null)
    } catch {
      // ignored
    }
  },

  // ─────────────────────────────────────────────────────────
  // UNIFIED COMMON LOGIN (Super Admin / Merchant / Staff)
  // ─────────────────────────────────────────────────────────
  async loginCommon(
    loginId: string,
    password: string
  ): Promise<{ success: boolean; session?: any; error?: string }> {
    const cleanId = loginId.trim().toLowerCase()
    const cleanPass = password.trim()

    try {
      const response = await fetch(`${apiRoot()}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ loginId: cleanId, password: cleanPass }),
      })

      const data = await response.json()
      if (response.ok && data.success && data.session) {
        if (data.session.role === 'super_admin') {
          try {
            localStorage.setItem(ADMIN_SESSION_KEY, JSON.stringify(data.session))
            const token = data.accessToken || data.token
            if (token) localStorage.setItem(ADMIN_TOKEN_KEY, token)
            if (data.refreshToken) writeRefreshToken(data.refreshToken)
          } catch {}
        } else {
          try {
            localStorage.setItem(SELLER_SESSION_KEY, JSON.stringify(data.session))
            const token = data.accessToken || data.token
            if (token) localStorage.setItem(SELLER_TOKEN_KEY, token)
            if (data.refreshToken) writeRefreshToken(data.refreshToken)
          } catch {}
        }
        return { success: true, session: data.session }
      }
      if (!DEMO_MODE) {
        return { success: false, error: data.error || 'Invalid login credentials. Please check your email or password.' }
      }
    } catch {
      if (!DEMO_MODE) {
        return { success: false, error: 'Could not reach the authentication server. Please check your connection.' }
      }
    }

    // Try Admin Credentials Fallback
    const adminRes = await this.loginAdmin(cleanId, cleanPass)
    if (adminRes.success && adminRes.session) return adminRes

    // Try Seller Credentials Fallback
    const sellerRes = await this.loginSeller(cleanId, cleanPass)
    if (sellerRes.success && sellerRes.session) return sellerRes

    return {
      success: false,
      error: 'Invalid login credentials. Please check your email or password.',
    }
  },

  // ─────────────────────────────────────────────────────────
  // ADMIN AUTH
  // ─────────────────────────────────────────────────────────
  async loginAdmin(
    loginId: string,
    password: string
  ): Promise<{ success: boolean; session?: AdminSession; error?: string }> {
    const cleanId = loginId.trim().toLowerCase()
    const cleanPass = password.trim()

    try {
      // Always start from same-origin /api for login — stale Render-direct flags cause 401 confusion.
      clearForcedRenderApi()
      const response = await apiFetch('/auth/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ loginId: cleanId, password: cleanPass }),
      })

      const data = await response.json().catch(() => ({}))

      // Auth failures must not fall through to a tokenless demo session — otherwise
      // GET /admin/applications silently 401s and marketing signups never appear.
      if (!response.ok) {
        if (DEMO_MODE && response.status >= 500) throw new Error('auth server unavailable')
        if (response.status === 429) {
          return {
            success: false,
            error:
              (typeof data.error === 'string' && data.error) ||
              'Too many login attempts from this network. Wait about 15 minutes, then try once.',
          }
        }
        if (typeof data.error === 'string' && data.error) {
          return { success: false, error: data.error }
        }
        if (response.status === 401 || response.status === 403) {
          return {
            success: false,
            error: 'Invalid Super Admin credentials. Check Admin ID / email and password (not the demo password).',
          }
        }
        return {
          success: false,
          error: 'The sign-in service did not respond. Try again in a moment.',
        }
      }

      const token = data.accessToken || data.token
      if (!token || !data.session) {
        return {
          success: false,
          error: 'Admin login succeeded but no access token was returned. Check the API server.',
        }
      }

      const session: AdminSession = data.session
      try {
        localStorage.setItem(ADMIN_SESSION_KEY, JSON.stringify(session))
        localStorage.setItem(ADMIN_TOKEN_KEY, token)
        if (data.refreshToken) {
          writeRefreshToken(data.refreshToken)
        }
      } catch {
        // storage disabled
      }

      return { success: true, session }
    } catch {
      // Network / API unreachable only — optional offline demo (no JWT, no marketing sync).
      const isDemo =
        DEMO_MODE &&
        (cleanId === 'admin@orvexatech.com' || cleanId === 'admin@platform.com' || cleanId === 'admin') &&
        cleanPass === DEMO_ADMIN_CREDENTIAL.password

      if (isDemo) {
        const session: AdminSession = {
          userId: 'admin_master_001',
          name: DEMO_ADMIN_CREDENTIAL.name,
          email: cleanId.includes('@') ? cleanId : 'admin@orvexatech.com',
          role: 'super_admin',
          loginTime: new Date().toISOString(),
        }
        try {
          localStorage.setItem(ADMIN_SESSION_KEY, JSON.stringify(session))
          localStorage.removeItem(ADMIN_TOKEN_KEY)
          writeRefreshToken(null)
        } catch {
          // ignored
        }
        return { success: true, session }
      }

      return {
        success: false,
        error: 'Could not reach the authentication server. Please check your connection.',
      }
    }
  },

  getAdminSession(): AdminSession | null {
    try {
      const stored = localStorage.getItem(ADMIN_SESSION_KEY)
      if (stored) {
        return JSON.parse(stored) as AdminSession
      }
    } catch {
      return null
    }
    return null
  },

  getAdminToken(): string | null {
    try {
      return localStorage.getItem(ADMIN_TOKEN_KEY)
    } catch {
      return null
    }
  },

  async refreshAdminToken(): Promise<string | null> {
    return rotateAccessToken()
  },

  async getOwnerLoginLink(slug: string): Promise<{ url: string | null; revoked: boolean; error?: string }> {
    try {
      const token = await this.getValidAdminToken()
      if (!token) return { url: null, revoked: false, error: 'Your Super Admin session expired. Sign in again.' }
      const response = await fetch(`${apiRoot()}/admin/tenants/${encodeURIComponent(slug)}/credentials`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (response.ok) {
        const data = await response.json()
        return {
          url: typeof data.ownerLoginUrl === 'string' ? data.ownerLoginUrl : null,
          revoked: Boolean(data.ownerLoginRevoked),
        }
      }
      if (DEMO_MODE && response.status >= 500) throw new Error('auth server unavailable')
      const data = await response.json().catch(() => ({}))
      return { url: null, revoked: false, error: data.error || 'Could not load the store owner login URL.' }
    } catch {
      if (!DEMO_MODE) return { url: null, revoked: false, error: 'Could not load the store owner login URL.' }
    }
    const link = demoOwnerLogin(slug)
    return { url: absoluteOwnerLoginUrl(link.key), revoked: link.revoked }
  },

  async updateOwnerLoginLink(
    slug: string,
    action: 'rotate' | 'revoke' | 'restore'
  ): Promise<{ success: boolean; url?: string | null; revoked?: boolean; error?: string }> {
    try {
      const token = await this.getValidAdminToken()
      if (!token) return { success: false, error: 'Your Super Admin session expired. Sign in again.' }
      const response = await fetch(`${apiRoot()}/admin/tenants/${encodeURIComponent(slug)}/owner-login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ action }),
      })
      if (DEMO_MODE && response.status >= 500) throw new Error('auth server unavailable')
      const data = await response.json().catch(() => ({}))
      if (response.ok) {
        return { success: true, url: data.ownerLoginUrl ?? null, revoked: Boolean(data.ownerLoginRevoked) }
      }
      return { success: false, error: data.error || 'Could not update the store owner login URL.' }
    } catch {
      if (!DEMO_MODE) return { success: false, error: 'Could not reach the server.' }
    }
    const link = updateDemoOwnerLogin(slug, action)
    return { success: true, url: absoluteOwnerLoginUrl(link.key), revoked: link.revoked }
  },

  async getValidAdminToken(): Promise<string | null> {
    let token = this.getAdminToken()
    if (!token || isTokenExpired(token) || readTokenPayload(token)?.role !== 'super_admin') {
      token = await this.refreshAdminToken()
    }
    if (!token || isTokenExpired(token) || readTokenPayload(token)?.role !== 'super_admin') return null
    return token
  },

  /** True when a Super Admin refresh token is still stored and can restore the session. */
  hasSuperAdminRefresh(): boolean {
    return readTokenPayload(readRefreshToken())?.role === 'super_admin'
  },

  logoutAdmin() {
    try {
      localStorage.removeItem(ADMIN_SESSION_KEY)
      localStorage.removeItem(ADMIN_TOKEN_KEY)
      if (!localStorage.getItem(SELLER_SESSION_KEY)) writeRefreshToken(null)
    } catch {
      // ignored
    }
  },
}

// Backward compatibility alias
export const DEMO_SELLER_CREDENTIALS = DEFAULT_DEMO_SELLER_CREDENTIALS

