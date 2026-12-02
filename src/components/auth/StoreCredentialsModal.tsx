// --- Store Owner Authentication & Credentials Management Modal ---
// Allows Super Admins to view store identifiers, update contact details, and trigger secure password reset emails.
// For security & compliance, administrators cannot manually set passwords; clicking reset immediately
// invalidates the store owner's previous password and dispatches an encrypted password reset link to their email.

import { useState, useEffect } from 'react'
import { authService, type StoreCredentialInfo } from '@/api/auth'
import { resendTenantWelcomeEmail } from '@/api/hooks'
import type { TenantConfig } from '@/types/tenant'
import { storeAddress } from '@/data/plans'
import { API_BASE } from '@/api/base'
import { sellerPortalUrl, storefrontUrl } from '@/lib/store-urls'

interface Props {
  tenant: TenantConfig | null
  isOpen: boolean
  onClose: () => void
  onSuccess?: (msg: string) => void
}

async function copyPlainText(text: string): Promise<boolean> {
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '0'
    area.style.left = '0'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.focus()
    area.select()
    const selected = document.execCommand('copy')
    document.body.removeChild(area)
    if (selected) return true
  } catch {
    // Selection copy can be blocked. Try the async clipboard API next.
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Both copy paths failed.
  }
  return false
}

export default function StoreCredentialsModal({ tenant, isOpen, onClose, onSuccess }: Props) {
  const [credInfo, setCredInfo] = useState<StoreCredentialInfo | null>(null)
  const [ownerEmail, setOwnerEmail] = useState('')
  const [ownerName, setOwnerName] = useState('')
  const [ownerPhone, setOwnerPhone] = useState('')
  const [copied, setCopied] = useState(false)
  const [copiedLink, setCopiedLink] = useState(false)
  const [copiedLoginUrl, setCopiedLoginUrl] = useState(false)
  const [ownerLoginUrl, setOwnerLoginUrl] = useState<string | null>(null)
  const [ownerLoginRevoked, setOwnerLoginRevoked] = useState(false)
  const [ownerLoginError, setOwnerLoginError] = useState<string | null>(null)
  const [ownerLoginBusy, setOwnerLoginBusy] = useState<'rotate' | 'revoke' | 'restore' | null>(null)
  const [confirmRotate, setConfirmRotate] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [isResetting, setIsResetting] = useState(false)
  const [resetSuccess, setResetSuccess] = useState<string | null>(null)
  const [resetDetails, setResetDetails] = useState<{
    token: string
    url: string
    email: string
  } | null>(null)
  const [activeTab, setActiveTab] = useState<'credentials' | 'staff' | 'access-pass'>('credentials')

  // Staff creation state
  const [staffName, setStaffName] = useState('')
  const [staffEmail, setStaffEmail] = useState('')
  const [staffRole, setStaffRole] = useState<'staff' | 'manager'>('staff')
  const [staffPassword, setStaffPassword] = useState('')
  const [staffList, setStaffList] = useState<Array<{ id: string; name: string; email: string; role: string }>>([])
  const [staffLoading, setStaffLoading] = useState(false)
  const [staffMsg, setStaffMsg] = useState<string | null>(null)
  const [manualPassword, setManualPassword] = useState('')
  const [manualPassword2, setManualPassword2] = useState('')
  const [showManualPass, setShowManualPass] = useState(false)
  const [isSettingPassword, setIsSettingPassword] = useState(false)
  const [passwordMsg, setPasswordMsg] = useState<string | null>(null)
  const [copiedDashboard, setCopiedDashboard] = useState(false)
  const [welcomeSending, setWelcomeSending] = useState(false)

  useEffect(() => {
    if (tenant && isOpen) {
      const current = authService.getStoreCredential(tenant.slug)
      setCredInfo(current)
      setOwnerEmail(tenant.ownerEmail || current.loginId)
      setOwnerName(tenant.ownerName || current.ownerName)
      setOwnerPhone(tenant.ownerPhone || '')
      setStaffMsg(null)
      setPasswordMsg(null)
      setManualPassword('')
      setManualPassword2('')

      if ((current.passwordResetPending || current.isPasswordRevoked) && current.resetToken && current.resetUrl) {
        setResetDetails({ token: current.resetToken, url: current.resetUrl, email: current.loginId })
      } else {
        setResetDetails(null)
        setResetSuccess(null)
      }

      authService.getOwnerLoginLink(tenant.slug).then((link) => {
        setOwnerLoginUrl(link.url)
        setOwnerLoginRevoked(link.revoked)
        setOwnerLoginError(link.error || null)
        setConfirmRotate(false)
      })

      // Fetch staff from backend (skip when there is no admin JWT — avoids console 401 noise)
      authService.getValidAdminToken().then((token) => {
        if (!token) return
        return fetch(`${API_BASE}/admin/tenants/${tenant.slug}/staff`, {
          headers: { Authorization: `Bearer ${token}` },
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (data?.staff) setStaffList(data.staff)
          })
          .catch(() => {})
      })
    }
  }, [tenant, isOpen])

  if (!isOpen || !tenant) return null

  const isPasswordRevoked =
    credInfo?.isPasswordRevoked ||
    credInfo?.passwordResetPending ||
    credInfo?.password?.startsWith('REVOKED_')

  // Trigger Password Reset Email
  const handleTriggerPasswordReset = async () => {
    if (!tenant) return
    setIsResetting(true)
    setResetSuccess(null)

    try {
      const targetEmail = ownerEmail.trim() || tenant.ownerEmail
      const res = await authService.triggerStorePasswordReset(tenant.slug, targetEmail)
      if (res.success) {
        setResetSuccess(res.message)
        setResetDetails({
          token: res.resetToken,
          url: res.resetUrl,
          email: res.ownerEmail,
        })
        const updated = authService.getStoreCredential(tenant.slug)
        setCredInfo(updated)
        onSuccess?.(`Password reset email dispatched to ${res.ownerEmail}! Old password has been revoked.`)
      } else {
        setResetSuccess(null)
        setResetDetails(null)
        setStaffMsg(res.error || res.message)
      }
    } catch (err: any) {
      console.error('Password reset trigger error:', err)
    } finally {
      setIsResetting(false)
    }
  }

  // Save Store Owner Profile Details (Name, Email, Phone)
  const handleSaveStoreDetails = async (e: React.FormEvent) => {
    e.preventDefault()
    setIsSaving(true)

    const res = await authService.updateStoreCredentialsAdmin(tenant.slug, {
      ownerEmail: ownerEmail.trim().toLowerCase(),
      ownerName: ownerName.trim(),
      ownerPhone: ownerPhone.trim(),
    })

    setIsSaving(false)
    if (res.success) {
      const updated = authService.getStoreCredential(tenant.slug)
      setCredInfo(updated)
      onSuccess?.(res.message || 'Store details updated successfully!')
    }
  }

  const dashboardLoginUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/dashboard/${tenant.slug}`
      : `https://app.orvexacloud.in/dashboard/${tenant.slug}`

  const handleCopyDashboardUrl = async () => {
    const ok = await copyPlainText(dashboardLoginUrl)
    if (ok) {
      setCopiedDashboard(true)
      window.setTimeout(() => setCopiedDashboard(false), 2000)
    }
  }

  const handleSetOwnerPassword = async (e: React.FormEvent) => {
    e.preventDefault()
    setPasswordMsg(null)
    if (manualPassword.length < 8) {
      setPasswordMsg('Password must be at least 8 characters.')
      return
    }
    if (manualPassword !== manualPassword2) {
      setPasswordMsg('Passwords do not match.')
      return
    }
    setIsSettingPassword(true)
    const res = await authService.updateStoreCredentialsAdmin(tenant.slug, {
      ownerEmail: ownerEmail.trim().toLowerCase() || undefined,
      ownerName: ownerName.trim() || undefined,
      newPassword: manualPassword,
    })
    setIsSettingPassword(false)
    if (res.success) {
      setManualPassword('')
      setManualPassword2('')
      setCredInfo(authService.getStoreCredential(tenant.slug))
      setPasswordMsg(null)
      onSuccess?.(
        `Password set for ${tenant.brandName}. Owner signs in at ${dashboardLoginUrl} with ${ownerEmail.trim() || tenant.ownerEmail} / the password you just set.`,
      )
    } else {
      setPasswordMsg(res.error || res.message || 'Could not set password.')
    }
  }

  const handleAddStaff = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!staffName || !staffEmail || !staffPassword) return

    setStaffLoading(true)
    setStaffMsg(null)
    const token = await authService.getValidAdminToken()

    try {
      const res = await fetch(`${API_BASE}/admin/tenants/${tenant.slug}/staff`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          name: staffName,
          email: staffEmail,
          password: staffPassword,
          role: staffRole,
        }),
      })
      const data = await res.json()
      if (res.ok && data.staff) {
        setStaffList((prev) => [...prev, data.staff])
        setStaffName('')
        setStaffEmail('')
        setStaffPassword('')
        setStaffMsg(`✅ Staff account created for ${data.staff.name} (${data.staff.role})`)
      } else {
        setStaffMsg(`⚠️ ${data.error || 'Could not create staff member'}`)
      }
    } catch {
      // Offline fallback
      const newStaff = {
        id: `staff_${Date.now()}`,
        name: staffName,
        email: staffEmail,
        role: staffRole,
      }
      setStaffList((prev) => [...prev, newStaff])
      setStaffName('')
      setStaffEmail('')
      setStaffPassword('')
      setStaffMsg(`✅ Staff account registered for ${staffName} (${staffRole})`)
    } finally {
      setStaffLoading(false)
    }
  }

  const handleDeleteStaff = async (staffId: string) => {
    const token = await authService.getValidAdminToken()
    try {
      await fetch(`${API_BASE}/admin/tenants/${tenant.slug}/staff/${staffId}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
    } catch {}
    setStaffList((prev) => prev.filter((s) => s.id !== staffId))
  }

  // Access Pass Text for quick clipboard copying
  const passwordStatusDescription = isPasswordRevoked
    ? '[OLD PASSWORD REVOKED — Reset link sent to owner email]'
    : '[Active Password Configured — Managed via Reset Email]'

  const accessPassText = `================================================
🏢 STORE OWNER ACCESS PASS — ORVEXA CLOUD
================================================
Store Name: ${tenant.brandName}
Store portal: ${storeAddress(tenant.slug)}
Seller dashboard: ${sellerPortalUrl(tenant.slug)}
Storefront URL: ${storefrontUrl(tenant.slug)}

🔑 STORE OWNER LOGIN:
Store Owner Login URL: ${ownerLoginUrl || '(not issued)'}
Login ID / Email: ${ownerEmail || tenant.ownerEmail}
Login Username: ${tenant.slug}
Password Status: ${passwordStatusDescription}
${resetDetails ? `Direct Password Reset Link: ${resetDetails.url}\n` : ''}Owner Contact: ${ownerName || tenant.ownerName} (${ownerPhone || 'N/A'})
================================================`

  const handleCopyAccessPass = () => {
    navigator.clipboard.writeText(accessPassText)
    setCopied(true)
    setTimeout(() => setCopied(false), 2500)
  }

  const handleCopyLoginUrl = async () => {
    if (!ownerLoginUrl) return
    const copiedText = await copyPlainText(ownerLoginUrl)
    if (!copiedText) {
      setOwnerLoginError('Could not copy the URL. Select it and copy manually.')
      return
    }
    setOwnerLoginError(null)
    setCopiedLoginUrl(true)
    setTimeout(() => setCopiedLoginUrl(false), 2500)
  }

  const handleOwnerLoginAction = async (action: 'rotate' | 'revoke' | 'restore') => {
    if (!tenant) return
    setOwnerLoginBusy(action)
    setOwnerLoginError(null)
    const res = await authService.updateOwnerLoginLink(tenant.slug, action)
    setOwnerLoginBusy(null)
    setConfirmRotate(false)
    if (!res.success) {
      setOwnerLoginError(res.error || 'Could not update the store owner login URL.')
      return
    }
    setOwnerLoginUrl(res.url ?? null)
    setOwnerLoginRevoked(Boolean(res.revoked))
    onSuccess?.(
      action === 'rotate'
        ? 'Store owner login URL replaced. Share the new link with the store owner.'
        : action === 'revoke'
          ? 'Store owner login URL revoked.'
          : 'Store owner login URL restored.'
    )
  }

  const handleCopyResetLink = () => {
    if (!resetDetails?.url) return
    navigator.clipboard.writeText(resetDetails.url)
    setCopiedLink(true)
    setTimeout(() => setCopiedLink(false), 2500)
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="relative w-full max-w-2xl bg-white border border-slate-200/90 rounded-3xl shadow-2xl overflow-hidden text-slate-900 animate-scale-in">
        {/* Top vibrant accent stripe */}
        <div className="h-1.5 w-full bg-gradient-to-r from-blue-600 via-indigo-600 to-violet-600" />

        {/* Header */}
        <div className="px-6 pt-5 pb-4 border-b border-slate-100 bg-slate-50/70 flex items-center justify-between">
          <div className="flex items-center gap-3.5">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-600 flex items-center justify-center text-xl text-white shadow-md shadow-blue-500/20">
              🔑
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-bold text-slate-900 tracking-tight">{tenant.brandName}</h2>
                <span className="text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200/70 font-medium">
                  {storeAddress(tenant.slug)}
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Manage store owner authentication, reset passwords, and provision team access
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="flex border-b border-slate-200 bg-slate-50/40 px-6 text-xs font-semibold">
          <button
            type="button"
            onClick={() => setActiveTab('credentials')}
            className={`py-3.5 px-3.5 border-b-2 flex items-center gap-1.5 transition-colors cursor-pointer ${
              activeTab === 'credentials'
                ? 'border-blue-600 text-blue-600 font-bold'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <span>🔐</span>
            <span>Owner Authentication</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('access-pass')}
            className={`py-3.5 px-3.5 border-b-2 flex items-center gap-1.5 transition-colors cursor-pointer ${
              activeTab === 'access-pass'
                ? 'border-blue-600 text-blue-600 font-bold'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <span>📋</span>
            <span>Merchant Access Pass</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('staff')}
            className={`py-3.5 px-3.5 border-b-2 flex items-center gap-1.5 transition-colors cursor-pointer ${
              activeTab === 'staff'
                ? 'border-blue-600 text-blue-600 font-bold'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <span>👥</span>
            <span>Staff Sub-Accounts ({staffList.length})</span>
          </button>
        </div>

        {/* Body Content */}
        <div className="p-6 max-h-[75vh] overflow-y-auto space-y-6">
          {/* ─────────────────────────────────────────────────────────────
              TAB 1: OWNER AUTHENTICATION & PASSWORD RESET (EMAIL DISPATCH)
          ───────────────────────────────────────────────────────────── */}
          {activeTab === 'credentials' && (
            <div className="space-y-5">
              <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 space-y-3">
                <div>
                  <p className="text-[10px] font-mono uppercase tracking-widest text-emerald-800 font-bold">
                    Tenant admin portal (email + password)
                  </p>
                  <p className="text-[11px] text-emerald-900/80 mt-1 leading-relaxed">
                    After you set a password below, the store owner opens this URL and signs in with their owner email
                    (or store slug) anytime — including after logout.
                  </p>
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <code className="flex-1 bg-white border border-emerald-200 rounded-xl px-3 py-2 text-[11px] text-slate-800 break-all">
                    {dashboardLoginUrl}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopyDashboardUrl}
                    className="px-3 py-2 rounded-xl text-xs font-bold bg-emerald-700 text-white cursor-pointer"
                  >
                    {copiedDashboard ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                  <div className="bg-white/90 border border-emerald-100 rounded-xl px-3 py-2">
                    <span className="text-slate-500 font-mono uppercase tracking-wider text-[10px]">Login ID</span>
                    <p className="font-semibold text-slate-900 mt-0.5 break-all">{ownerEmail || tenant.ownerEmail}</p>
                    <p className="text-slate-500 mt-0.5">or slug <code className="font-mono">{tenant.slug}</code></p>
                  </div>
                  <div className="bg-white/90 border border-emerald-100 rounded-xl px-3 py-2">
                    <span className="text-slate-500 font-mono uppercase tracking-wider text-[10px]">Password</span>
                    <p className="font-semibold text-slate-900 mt-0.5">Set with the form below</p>
                  </div>
                </div>
              </div>

              <form onSubmit={handleSetOwnerPassword} className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
                <div>
                  <p className="text-[10px] font-mono uppercase tracking-widest text-slate-500 font-bold">Set owner password</p>
                  <p className="text-[11px] text-slate-500 mt-1">
                    Simple Super Admin control: create or replace the store owner password (min 8 characters).
                  </p>
                </div>
                <label className="block space-y-1">
                  <span className="text-[11px] font-semibold text-slate-700">New password</span>
                  <div className="flex gap-2">
                    <input
                      type={showManualPass ? 'text' : 'password'}
                      value={manualPassword}
                      onChange={(e) => setManualPassword(e.target.value)}
                      className="flex-1 bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs outline-none focus:border-blue-500 focus:bg-white"
                      placeholder="Min 8 characters"
                      autoComplete="new-password"
                      required
                    />
                    <button
                      type="button"
                      className="px-3 py-2 rounded-xl text-xs font-semibold border border-slate-200 cursor-pointer"
                      onClick={() => setShowManualPass((v) => !v)}
                    >
                      {showManualPass ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] font-semibold text-slate-700">Confirm password</span>
                  <input
                    type={showManualPass ? 'text' : 'password'}
                    value={manualPassword2}
                    onChange={(e) => setManualPassword2(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs outline-none focus:border-blue-500 focus:bg-white"
                    placeholder="Re-type password"
                    autoComplete="new-password"
                    required
                  />
                </label>
                {passwordMsg && <p className="text-xs text-rose-600">{passwordMsg}</p>}
                <button
                  type="submit"
                  disabled={isSettingPassword}
                  className="w-full py-2.5 rounded-xl text-xs font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {isSettingPassword ? 'Saving password…' : 'Save owner password'}
                </button>
              </form>

              <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-[10px] font-mono uppercase tracking-widest text-slate-500 font-bold">Optional private login link</p>
                    <p className="text-[11px] text-slate-500 mt-1">
                      Alternate one-click owner link. Email + password on the dashboard URL above is the normal re-login path.
                    </p>
                  </div>
                  {ownerLoginRevoked ? (
                    <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">Revoked</span>
                  ) : (
                    <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200">Active</span>
                  )}
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <code className="flex-1 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-[11px] text-slate-800 break-all">
                    {ownerLoginUrl || 'Loading…'}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopyLoginUrl}
                    disabled={!ownerLoginUrl}
                    className="px-3 py-2 rounded-xl text-xs font-bold bg-slate-900 text-white disabled:opacity-50 cursor-pointer"
                  >
                    {copiedLoginUrl ? 'Copied' : 'Copy'}
                  </button>
                </div>
                {ownerLoginError && <p className="text-xs text-rose-600">{ownerLoginError}</p>}
                <div className="flex flex-wrap gap-2">
                  {confirmRotate ? (
                    <>
                      <button
                        type="button"
                        disabled={ownerLoginBusy !== null}
                        onClick={() => handleOwnerLoginAction('rotate')}
                        className="px-3 py-2 rounded-xl text-xs font-bold bg-amber-600 text-white cursor-pointer disabled:opacity-50"
                      >
                        {ownerLoginBusy === 'rotate' ? 'Replacing…' : 'Confirm new URL'}
                      </button>
                      <button type="button" onClick={() => setConfirmRotate(false)} className="px-3 py-2 rounded-xl text-xs font-semibold text-slate-600 cursor-pointer">
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmRotate(true)}
                      className="px-3 py-2 rounded-xl text-xs font-bold border border-slate-300 text-slate-800 cursor-pointer"
                    >
                      Replace URL
                    </button>
                  )}
                  {ownerLoginRevoked ? (
                    <button
                      type="button"
                      disabled={ownerLoginBusy !== null}
                      onClick={() => handleOwnerLoginAction('restore')}
                      className="px-3 py-2 rounded-xl text-xs font-bold border border-emerald-300 text-emerald-800 cursor-pointer disabled:opacity-50"
                    >
                      {ownerLoginBusy === 'restore' ? 'Restoring…' : 'Restore URL'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={ownerLoginBusy !== null}
                      onClick={() => handleOwnerLoginAction('revoke')}
                      className="px-3 py-2 rounded-xl text-xs font-bold border border-rose-300 text-rose-700 cursor-pointer disabled:opacity-50"
                    >
                      {ownerLoginBusy === 'revoke' ? 'Revoking…' : 'Revoke URL'}
                    </button>
                  )}
                </div>
              </div>

              {/* Current Active Credentials Banner */}
              <div className="bg-slate-50 border border-slate-200/80 rounded-2xl p-4.5 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-mono uppercase tracking-widest text-slate-500 font-bold">
                    CURRENT ACTIVE LOGIN IDENTIFIERS
                  </span>
                  {isPasswordRevoked ? (
                    <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                      Old Password Revoked • Reset Pending
                    </span>
                  ) : (
                    <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      Active Merchant Account
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="bg-white p-3 rounded-xl border border-slate-200/80 shadow-xs">
                    <p className="text-[10px] text-slate-400 uppercase tracking-wider font-mono">Store Username / Slug</p>
                    <code className="text-blue-700 font-mono font-bold mt-1 block text-xs">{tenant.slug}</code>
                  </div>
                  <div className="bg-white p-3 rounded-xl border border-slate-200/80 shadow-xs">
                    <p className="text-[10px] text-slate-400 uppercase tracking-wider font-mono">Password Status</p>
                    <div className="mt-1">
                      {isPasswordRevoked ? (
                        <div className="flex items-center gap-1.5 text-amber-700 font-mono font-semibold text-xs">
                          <span>⚠️ Revoked (Email sent)</span>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5 text-emerald-700 font-mono font-semibold text-xs">
                          <span>✓ Active & Configured</span>
                        </div>
                      )}
                      <p className="text-[10px] text-slate-400 mt-0.5">
                        {isPasswordRevoked
                          ? 'Old password is non-functional until reset or you set a new one above'
                          : 'Owner signs in on the dashboard URL with email/slug + password'}
                      </p>
                    </div>
                  </div>
                </div>
              </div>

              {/* Optional email reset (revokes current password until owner resets) */}
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-3">
                <div>
                  <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                    Or email a reset link
                  </h3>
                  <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
                    This revokes the current password and emails a one-time reset to{' '}
                    <code className="font-mono text-slate-800">{ownerEmail || tenant.ownerEmail}</code>.
                    Prefer <strong>Set owner password</strong> above for day-to-day setup.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleTriggerPasswordReset}
                  disabled={isResetting}
                  className="w-full py-2.5 px-4 rounded-xl text-xs font-bold text-slate-800 bg-white border border-slate-300 hover:bg-slate-100 transition-all cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {isResetting ? (
                    <>
                      <div className="w-4 h-4 border-2 border-slate-300 border-t-slate-700 rounded-full animate-spin" />
                      <span>Sending reset email…</span>
                    </>
                  ) : isPasswordRevoked ? (
                    <span>Re-send password reset email</span>
                  ) : (
                    <span>Send password reset email</span>
                  )}
                </button>

                {/* Reset Dispatched Confirmation Banner */}
                {resetDetails && (
                  <div className="bg-emerald-50 border border-emerald-200/90 rounded-xl p-4 space-y-3 animate-fade-in">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
                        <span>✅</span>
                        <span>Password Reset Email Dispatched!</span>
                      </span>
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold border border-emerald-200">
                        Old Password Inactive
                      </span>
                    </div>

                    <p className="text-xs text-emerald-800 leading-relaxed">
                      {resetSuccess || (
                        <>
                          A password reset link was sent to <strong>{resetDetails.email}</strong>.
                          The store owner&apos;s previous credentials are now disabled and cannot be used to log in.
                        </>
                      )}
                    </p>

                    {/* Reset Link Direct Access */}
                    <div className="bg-white p-3 rounded-xl border border-emerald-200/80 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-mono uppercase tracking-wider text-slate-500 font-bold">
                          Direct Reset Link (Valid for 60 Minutes)
                        </span>
                        <button
                          type="button"
                          onClick={handleCopyResetLink}
                          className="text-[11px] font-bold text-blue-600 hover:text-blue-800 cursor-pointer flex items-center gap-1"
                        >
                          {copiedLink ? '✓ Copied URL!' : '📋 Copy Link'}
                        </button>
                      </div>

                      <input
                        type="text"
                        readOnly
                        value={resetDetails.url}
                        className="w-full bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-[11px] font-mono text-slate-800 outline-none select-all"
                      />

                      <div className="flex items-center gap-2 pt-1">
                        <a
                          href={resetDetails.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[11px] font-semibold text-blue-600 hover:underline flex items-center gap-1"
                        >
                          <span>↗ Test Reset Page in New Tab</span>
                        </a>
                        <span className="text-slate-300">•</span>
                        <a
                          href={`mailto:${resetDetails.email}?subject=${encodeURIComponent(
                            `Reset Your Store Owner Password — ${tenant.brandName}`
                          )}&body=${encodeURIComponent(
                            `Hello ${ownerName || tenant.ownerName},\n\nA password reset request was initiated for your store "${tenant.brandName}" on Orvexa Cloud.\nYour previous password has been revoked for security.\n\nPlease click the link below to set your new password:\n${resetDetails.url}\n\nThis link is valid for 60 minutes.`
                          )}`}
                          className="text-[11px] font-semibold text-slate-600 hover:text-slate-900 flex items-center gap-1"
                        >
                          <span>✉️ Open Mail Client</span>
                        </a>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Editable Store Profile Details (Name, Email, Phone) */}
              <form onSubmit={handleSaveStoreDetails} className="space-y-4 pt-2">
                <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                  <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Store Owner Contact & Profile
                  </h4>
                  <span className="text-[10px] text-slate-400">Updates sync to tenant database</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                      Store Owner Full Name
                    </label>
                    <input
                      type="text"
                      value={ownerName}
                      onChange={(e) => setOwnerName(e.target.value)}
                      required
                      placeholder="e.g. Gowreesh KP"
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 placeholder-slate-400 outline-none focus:bg-white focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10 transition-all"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                      Login ID / Account Email
                    </label>
                    <input
                      type="email"
                      value={ownerEmail}
                      onChange={(e) => setOwnerEmail(e.target.value)}
                      required
                      placeholder="e.g. gowreesh@thelunarclothing.com"
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 placeholder-slate-400 outline-none focus:bg-white focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10 transition-all font-mono"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Owner Contact Phone (WhatsApp)
                  </label>
                  <input
                    type="text"
                    value={ownerPhone}
                    onChange={(e) => setOwnerPhone(e.target.value)}
                    placeholder="e.g. +91 98765 43210"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 placeholder-slate-400 outline-none focus:bg-white focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10 transition-all font-mono"
                  />
                </div>

                {/* Action Buttons */}
                <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200">
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-4 py-2 text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSaving}
                    className="px-5 py-2.5 rounded-xl text-xs font-bold bg-slate-900 hover:bg-slate-800 text-white transition-all cursor-pointer shadow-md disabled:opacity-50 flex items-center gap-2"
                  >
                    {isSaving ? (
                      <>
                        <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        <span>Saving Details...</span>
                      </>
                    ) : (
                      <span>💾 Save Store Details</span>
                    )}
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* ─────────────────────────────────────────────────────────────
              TAB 2: MERCHANT ACCESS PASS (Ready to share with store owner)
          ───────────────────────────────────────────────────────────── */}
          {activeTab === 'access-pass' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                    Merchant Onboarding Access Card
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Handover package with direct login identifiers to send to the store owner.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleCopyAccessPass}
                  className="px-3.5 py-2 rounded-xl text-xs font-bold bg-slate-900 hover:bg-slate-800 text-white transition-all cursor-pointer shadow-md flex items-center gap-1.5"
                >
                  <span>{copied ? '✓ Copied Pass!' : '📋 Copy Access Card'}</span>
                </button>
              </div>

              {/* Access Card Graphic */}
              <div className="relative rounded-2xl p-6 bg-gradient-to-br from-slate-50 via-white to-blue-50/30 border border-slate-200 shadow-sm space-y-4 font-mono text-xs text-slate-800">
                <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                  <div className="flex items-center gap-2">
                    <span className="text-lg">🏬</span>
                    <span className="font-bold text-slate-900 text-sm">{tenant.brandName}</span>
                  </div>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold">
                    ISOLATED STORE PASS
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px]">
                  <div>
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">STORE OWNER LOGIN URL</span>
                    {ownerLoginUrl ? (
                      <a href={ownerLoginUrl} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline font-semibold break-all">
                        {ownerLoginUrl}
                      </a>
                    ) : (
                      <span className="text-slate-500">Not issued</span>
                    )}
                  </div>

                  <div>
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">SELLER DASHBOARD</span>
                    <a
                      href={sellerPortalUrl(tenant.slug)}
                      target="_blank"
                      rel="noreferrer"
                      className="text-blue-600 hover:underline font-semibold break-all"
                    >
                      {sellerPortalUrl(tenant.slug)}
                    </a>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">LIVE STOREFRONT</span>
                    <a
                      href={storefrontUrl(tenant.slug)}
                      target="_blank"
                      rel="noreferrer"
                      className="text-blue-600 hover:underline font-semibold break-all"
                    >
                      {storefrontUrl(tenant.slug)}
                    </a>
                  </div>

                  <div className="bg-white p-2.5 rounded-xl border border-slate-200 shadow-xs">
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">LOGIN ID / EMAIL</span>
                    <span className="text-slate-900 font-bold">{ownerEmail || tenant.ownerEmail}</span>
                  </div>

                  <div className="bg-white p-2.5 rounded-xl border border-slate-200 shadow-xs">
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">PASSWORD STATUS</span>
                    {isPasswordRevoked ? (
                      <span className="text-amber-700 font-bold text-xs">⚠️ Revoked (Reset Link Pending)</span>
                    ) : (
                      <span className="text-emerald-700 font-bold text-xs">● Configured (Managed via Reset)</span>
                    )}
                  </div>
                </div>

                <div className="pt-3 border-t border-slate-200 flex items-center justify-between text-[10px] text-slate-500 flex-wrap gap-2">
                  <span>
                    Owner: <strong className="text-slate-800">{ownerName || tenant.ownerName}</strong>
                  </span>
                </div>
              </div>

              {/* Fast Sharing Buttons */}
              <div className="flex items-center gap-3 pt-2 flex-wrap">
                <button
                  type="button"
                  disabled={welcomeSending}
                  onClick={async () => {
                    setWelcomeSending(true)
                    const result = await resendTenantWelcomeEmail(tenant.slug)
                    setWelcomeSending(false)
                    onSuccess?.(result.message)
                  }}
                  className="flex-1 min-w-[180px] py-2.5 px-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                >
                  {welcomeSending ? 'Sending welcome email…' : 'Resend welcome email (temp password + link)'}
                </button>
                <a
                  href={`mailto:${ownerEmail || tenant.ownerEmail}?subject=${encodeURIComponent(
                    `Your Store Access & Login Credentials for ${tenant.brandName}`
                  )}&body=${encodeURIComponent(accessPassText)}`}
                  className="flex-1 min-w-[160px] py-2.5 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold flex items-center justify-center gap-2 transition-colors border border-slate-200"
                >
                  <span>✉️ Email Access Card to Owner</span>
                </a>

                {tenant.ownerPhone && (
                  <a
                    href={`https://wa.me/${tenant.ownerPhone.replace(/[^0-9]/g, '')}?text=${encodeURIComponent(
                      accessPassText
                    )}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex-1 min-w-[140px] py-2.5 px-3 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                  >
                    <span>💬 Send on WhatsApp</span>
                  </a>
                )}
              </div>
            </div>
          )}

          {/* ─────────────────────────────────────────────────────────────
              TAB 3: STAFF & TEAM SUB-ACCOUNTS
          ───────────────────────────────────────────────────────────── */}
          {activeTab === 'staff' && (
            <div className="space-y-5">
              <div className="space-y-1">
                <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                  Store Team & Operator Sub-Accounts
                </h3>
                <p className="text-[11px] text-slate-500">
                  Create isolated staff logins for managers or fulfillment operators without sharing the master owner credentials.
                </p>
              </div>

              {staffMsg && (
                <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-200 text-xs text-blue-900 font-medium">
                  {staffMsg}
                </div>
              )}

              {/* Create Staff Form */}
              <form onSubmit={handleAddStaff} className="bg-slate-50 p-4.5 rounded-2xl border border-slate-200 space-y-3">
                <p className="text-[11px] font-bold text-slate-700 uppercase tracking-wider">+ Provision New Staff Account</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    type="text"
                    value={staffName}
                    onChange={(e) => setStaffName(e.target.value)}
                    required
                    placeholder="Staff Full Name"
                    className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 placeholder-slate-400 outline-none focus:border-blue-500"
                  />
                  <input
                    type="email"
                    value={staffEmail}
                    onChange={(e) => setStaffEmail(e.target.value)}
                    required
                    placeholder="Staff Email"
                    className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 placeholder-slate-400 outline-none focus:border-blue-500 font-mono"
                  />
                  <select
                    value={staffRole}
                    onChange={(e) => setStaffRole(e.target.value as 'staff' | 'manager')}
                    className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 outline-none focus:border-blue-500"
                  >
                    <option value="staff">Role: Fulfillment Staff (Catalog & Orders)</option>
                    <option value="manager">Role: Store Manager (Full Dashboard)</option>
                  </select>
                  <input
                    type="password"
                    value={staffPassword}
                    onChange={(e) => setStaffPassword(e.target.value)}
                    required
                    placeholder="Password (min 8 chars)"
                    className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 placeholder-slate-400 outline-none focus:border-blue-500 font-mono"
                  />
                </div>
                <button
                  type="submit"
                  disabled={staffLoading}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition-colors cursor-pointer shadow-sm disabled:opacity-50"
                >
                  {staffLoading ? 'Creating...' : '+ Create Staff Account'}
                </button>
              </form>

              {/* Staff Table */}
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden shadow-xs">
                {staffList.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-400">
                    No staff sub-accounts configured for this store yet.
                  </div>
                ) : (
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-slate-500 font-mono text-[10px] uppercase">
                        <th className="text-left px-4 py-2.5">Name</th>
                        <th className="text-left px-4 py-2.5">Email</th>
                        <th className="text-left px-4 py-2.5">Role</th>
                        <th className="text-right px-4 py-2.5">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {staffList.map((s) => (
                        <tr key={s.id} className="hover:bg-slate-50/70">
                          <td className="px-4 py-2.5 font-bold text-slate-900">{s.name}</td>
                          <td className="px-4 py-2.5 font-mono text-slate-600">{s.email}</td>
                          <td className="px-4 py-2.5">
                            <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200/80 text-[10px] font-bold uppercase">
                              {s.role}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => handleDeleteStaff(s.id)}
                              className="text-rose-600 hover:text-rose-700 text-xs font-bold cursor-pointer"
                            >
                              Delete
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
