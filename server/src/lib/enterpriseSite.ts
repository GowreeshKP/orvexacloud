import { normalizePlanId } from '../config/plans.js'
import { connectMasterDatabase } from '../config/db.js'
import { getTenantModel } from '../models/master/Tenant.js'
import { isValidPublicHostname, normalizeHostname } from './hosts.js'

export const ENTERPRISE_SITE_STATUSES = ['pending', 'building', 'live', 'disconnected'] as const
export type EnterpriseSiteStatus = (typeof ENTERPRISE_SITE_STATUSES)[number]

export function isEnterprisePlan(plan: unknown): boolean {
  return normalizePlanId(plan) === 'enterprise'
}

/** Enterprise stores leave Studio templates and wait for a hand-built site connection. */
export async function retireEnterpriseStudioTemplates(): Promise<void> {
  const masterDb = await connectMasterDatabase()
  const Tenant = getTenantModel(masterDb)
  await Tenant.updateMany(
    { plan: { $in: ['enterprise', 'enterprise_plus'] } },
    {
      $set: { storefrontStudioEnabled: false },
    },
  )
  await Tenant.updateMany(
    {
      plan: { $in: ['enterprise', 'enterprise_plus'] },
      $or: [{ enterpriseSiteStatus: { $exists: false } }, { enterpriseSiteStatus: '' }, { enterpriseSiteStatus: null }],
    },
    { $set: { enterpriseSiteStatus: 'pending' } },
  )
}

export function normalizeEnterpriseSiteStatus(value: unknown, plan: unknown): EnterpriseSiteStatus | '' {
  if (!isEnterprisePlan(plan)) return ''
  const status = String(value || '').trim().toLowerCase()
  if ((ENTERPRISE_SITE_STATUSES as readonly string[]).includes(status)) return status as EnterpriseSiteStatus
  return 'pending'
}

export function parseEnterpriseSiteUrl(raw: unknown): string {
  const value = String(raw || '').trim()
  if (!value) return ''
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Enter a full site URL, like https://www.yourbrand.in')
  }
  if (url.protocol !== 'https:') throw new Error('The hand-built site must use https.')
  const host = normalizeHostname(url.hostname)
  if (!isValidPublicHostname(host)) throw new Error('Enter a public website hostname, not an Orvexa or local address.')
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

export async function probeEnterpriseSite(siteUrl: string): Promise<{ ok: boolean; status: number; error?: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const res = await fetch(siteUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { Accept: 'text/html,application/xhtml+xml' },
    })
    if (res.status >= 200 && res.status < 400) return { ok: true, status: res.status }
    return { ok: false, status: res.status, error: `Site returned HTTP ${res.status}.` }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Site could not be reached.'
    return { ok: false, status: 0, error: message }
  } finally {
    clearTimeout(timer)
  }
}
