// --- Custom React Hooks for Mock API ---
// Wraps the mock store with React-friendly hooks.

import { useState, useEffect, useCallback } from 'react'
import { useTenant } from '@/context/TenantContext'
import { mockStore } from '@/api/mock-store'
import { authService, DEMO_MODE } from '@/api/auth'
import { apiClient } from '@/api/client'
import { createStoreFolder } from '@/tenants/scaffold'
import type { Product, Review, TrackedOrder } from '@/types'
import type { TenantConfig, TenantApplication, PlatformStats, DashboardStats, ThemeConfig } from '@/types/tenant'
import { normalizePlanId } from '@/data/plans'
import { normalizeTrackedOrder } from '@/lib/orders'
import { resolveApiBase } from '@/api/base'
import { fetchStoreAnalytics } from '@/api/storefront-analytics'

// =================================================================
// STOREFRONT HOOKS (scoped to current tenant)
// =================================================================

export function useTenantProducts(): { products: Product[]; loading: boolean } {
  const { tenant } = useTenant()
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (tenant) {
      setProducts(mockStore.getProducts(tenant.id))
    }
    setLoading(false)
  }, [tenant])

  return { products, loading }
}

export function useTenantReviews(): { reviews: Review[]; addReview: (r: Review) => void } {
  const { tenant } = useTenant()
  const [reviews, setReviews] = useState<Review[]>([])

  useEffect(() => {
    if (tenant) {
      setReviews(mockStore.getReviews(tenant.id))
    }
  }, [tenant])

  const addReview = useCallback((review: Review) => {
    if (tenant) {
      mockStore.submitReview(tenant.id, review)
      setReviews(mockStore.getReviews(tenant.id))
    }
  }, [tenant])

  return { reviews, addReview }
}

export function useTenantOrders(): {
  orders: TrackedOrder[]
  placeOrder: (o: TrackedOrder) => void
  updateOrderStatus: (
    orderId: string,
    status: TrackedOrder['status'],
    courier?: string,
    awb?: string,
  ) => Promise<TrackedOrder | null>
  refresh: () => void
} {
  const { tenant } = useTenant()
  const [orders, setOrders] = useState<TrackedOrder[]>([])

  const refresh = useCallback(() => {
    if (!tenant) return
    void (async () => {
      const token = await authService.getStoreAccessToken()
      // No JWT yet (login screen / dead session) — do not spam 401s every 20s.
      if (!token) {
        setOrders(
          [...mockStore.getOrders(tenant.id)].map(normalizeTrackedOrder).filter(Boolean) as TrackedOrder[],
        )
        return
      }
      try {
        const res = await authService.storeAuthFetch(
          `${resolveApiBase()}/stores/${encodeURIComponent(tenant.slug)}/orders?limit=200`,
        )
        const data = res.ok ? await res.json() : null
        if (Array.isArray(data)) {
          const live = data.map(normalizeTrackedOrder).filter(Boolean) as TrackedOrder[]
          mockStore.setOrders(tenant.id, live)
          setOrders(live)
          return
        }
        // Authenticated store: keep an empty list on API failure — never show demo orders.
        if (res.status === 401 || res.status === 403) setOrders([])
      } catch {
        // Keep previous orders on transient network errors.
      }
    })()
  }, [tenant])

  useEffect(() => {
    refresh()
    // Keep seller Orders in sync with live storefront checkouts (slow poll — avoid edge 429s).
    const timer = window.setInterval(refresh, 120_000)
    const onFocus = () => refresh()
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  const placeOrder = useCallback((order: TrackedOrder) => {
    if (tenant) {
      mockStore.placeOrder(tenant.id, order)
      refresh()
    }
  }, [tenant, refresh])

  const updateOrderStatus = useCallback(async (
    orderId: string,
    status: TrackedOrder['status'],
    courier?: string,
    awb?: string,
  ): Promise<TrackedOrder | null> => {
    if (!tenant) return null
    const payload: Record<string, string> = { status }
    if (courier !== undefined) payload.courier = courier
    if (awb !== undefined) payload.awb = awb

    const res = await authService.storeAuthFetch(
      `${resolveApiBase()}/stores/${encodeURIComponent(tenant.slug)}/orders/${encodeURIComponent(orderId)}/status`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `Could not update order (${res.status}).`)
    }
    const normalized = normalizeTrackedOrder(data) || null
    if (normalized) {
      mockStore.updateOrderStatus(tenant.id, orderId, status, courier, awb)
      setOrders((prev) => {
        const idx = prev.findIndex((o) => o.id === orderId)
        if (idx < 0) return [normalized, ...prev]
        const next = [...prev]
        next[idx] = { ...prev[idx], ...normalized }
        return next
      })
    } else {
      refresh()
    }
    return normalized
  }, [tenant, refresh])

  return { orders, placeOrder, updateOrderStatus, refresh }
}

// =================================================================
// DASHBOARD HOOKS (tenant owner managing their store)
// =================================================================

export function useDashboardStats(): { stats: DashboardStats | null; loading: boolean } {
  const { tenant } = useTenant()
  const [stats, setStats] = useState<DashboardStats | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!tenant) {
      setStats(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void (async () => {
      const fallback = mockStore.getDashboardStats(tenant.id)
      try {
        const token = await authService.getStoreAccessToken()
        if (!token) {
          if (!cancelled) {
            setStats(fallback)
            setLoading(false)
          }
          return
        }
        const [ordersRes, analytics] = await Promise.all([
          authService.storeAuthFetch(
            `${resolveApiBase()}/stores/${encodeURIComponent(tenant.slug)}/orders?limit=200`,
          ),
          fetchStoreAnalytics(tenant.slug, 30).catch(() => null),
        ])
        const rawOrders = ordersRes.ok ? await ordersRes.json() : null
        const orders = Array.isArray(rawOrders)
          ? (rawOrders.map(normalizeTrackedOrder).filter(Boolean) as TrackedOrder[])
          : []

        const revenue = orders.reduce((sum, o) => sum + (Number(o.total) || 0), 0)
        const customers = new Set(
          orders
            .map((o) => (o.customerEmail || o.shippingAddress?.phone || o.shippingAddress?.name || '').toLowerCase())
            .filter(Boolean),
        )
        const byDayMap = new Map<string, { date: string; amount: number; orders: number }>()
        for (let i = 29; i >= 0; i--) {
          const date = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10)
          byDayMap.set(date, { date, amount: 0, orders: 0 })
        }
        for (const o of orders) {
          const date = String(o.date || '').slice(0, 10)
          if (!byDayMap.has(date)) byDayMap.set(date, { date, amount: 0, orders: 0 })
          const bucket = byDayMap.get(date)!
          bucket.amount += Number(o.total) || 0
          bucket.orders += 1
        }
        const productMap = new Map<string, { name: string; revenue: number; orders: number }>()
        for (const o of orders) {
          for (const item of o.items || []) {
            const name = item.name || 'Product'
            const row = productMap.get(name) || { name, revenue: 0, orders: 0 }
            row.revenue += (Number(item.price) || 0) * (Number(item.quantity) || 0)
            row.orders += 1
            productMap.set(name, row)
          }
        }
        const live: DashboardStats = {
          revenue: analytics?.revenue ?? revenue,
          revenueChange: fallback.revenueChange,
          orderCount: analytics?.orders ?? orders.length,
          orderCountChange: fallback.orderCountChange,
          averageOrderValue: orders.length ? Math.round(revenue / orders.length) : 0,
          customerCount: customers.size || fallback.customerCount,
          topProducts: [...productMap.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 5),
          recentOrders: orders.slice(0, 8).map((o) => ({
            id: o.id,
            customer: o.shippingAddress?.name || 'Customer',
            total: Number(o.total) || 0,
            status: o.status,
            date: o.date,
          })),
          revenueByDay: [...byDayMap.values()],
        }
        if (!cancelled) setStats(live)
      } catch {
        if (!cancelled) setStats(fallback)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [tenant])

  return { stats, loading }
}

export function useDashboardProducts(): {
  products: Product[]
  addProduct: (p: Product) => Promise<Product>
  updateProduct: (id: number, data: Partial<Product>) => Promise<Product>
  deleteProduct: (id: number) => Promise<void>
  refresh: () => Promise<void>
} {
  const { tenant } = useTenant()
  const [products, setProducts] = useState<Product[]>([])

  const refresh = useCallback(async () => {
    if (!tenant) return
    const list = await apiClient.getProducts(tenant.slug)
    if (!Array.isArray(list)) {
      setProducts([...mockStore.getProducts(tenant.id)])
      return
    }
    const normalized = list.map((p) => ({
      ...p,
      originalPrice: p.originalPrice ?? p.mrp,
      stockCount: p.stockCount ?? 0,
    }))
    // API catalog is source of truth — do not keep orphan local-only rows.
    mockStore.setProducts(tenant.id, normalized)
    setProducts([...normalized])
  }, [tenant])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const addProduct = useCallback(async (product: Product) => {
    if (!tenant) throw new Error('Store is not loaded.')
    const saved = await apiClient.addProduct(tenant.slug, product)
    await refresh()
    return saved
  }, [tenant, refresh])

  const updateProduct = useCallback(async (id: number, data: Partial<Product>) => {
    if (!tenant) throw new Error('Store is not loaded.')
    const saved = await apiClient.updateProduct(tenant.slug, id, data)
    await refresh()
    return saved
  }, [tenant, refresh])

  const deleteProduct = useCallback(async (id: number) => {
    if (!tenant) throw new Error('Store is not loaded.')
    await apiClient.deleteProduct(tenant.slug, id)
    await refresh()
  }, [tenant, refresh])

  return { products, addProduct, updateProduct, deleteProduct, refresh }
}

export function useThemeCustomizer(): {
  theme: ThemeConfig | null
  tenant: TenantConfig | null
  updateTheme: (updates: Partial<ThemeConfig>) => void
  updateTenant: (updates: Partial<TenantConfig>) => void
} {
  const { tenant, patchTenant } = useTenant()

  const updateTheme = useCallback((updates: Partial<ThemeConfig>) => {
    if (!tenant) return
    // Optimistic local update for the live preview — soft-patch keeps storefront editor mounted.
    mockStore.updateTheme(tenant.id, updates)
    patchTenant({ theme: { ...tenant.theme, ...updates } })
    void apiClient.updateTheme(tenant.slug, updates).then((saved) => {
      if (saved) {
        mockStore.updateTheme(tenant.id, saved)
        patchTenant({ theme: { ...tenant.theme, ...saved } })
      }
    })
  }, [tenant, patchTenant])

  const updateTenant = useCallback((updates: Partial<TenantConfig>) => {
    if (!tenant) return
    patchTenant(updates)
    void apiClient.updateStoreProfile(tenant.slug, updates)
  }, [tenant, patchTenant])

  return {
    theme: tenant?.theme || null,
    tenant,
    updateTheme,
    updateTenant,
  }
}

// =================================================================
// ADMIN HOOKS (Super Admin — platform owner)
// =================================================================

function fromBackendTenant(t: Record<string, any>): TenantConfig {
  const theme = t.theme || {}
  return {
    id: t.id,
    slug: t.slug,
    brandName: t.brandName,
    ownerName: t.ownerName || '',
    ownerEmail: t.ownerEmail || '',
    ownerPhone: t.ownerPhone || '',
    logo: t.logo || '',
    status: t.status || 'active',
    plan: normalizePlanId(t.plan),
    storefrontStudioEnabled: Boolean(t.storefrontStudioEnabled),
    storefrontMode: t.storefrontMode === 'handbuilt' || normalizePlanId(t.plan) === 'enterprise' ? 'handbuilt' : 'template',
    enterpriseSiteStatus: t.enterpriseSiteStatus || (normalizePlanId(t.plan) === 'enterprise' ? 'pending' : ''),
    enterpriseSiteUrl: t.enterpriseSiteUrl || '',
    enterpriseSiteConnectedAt: t.enterpriseSiteConnectedAt || '',
    enterpriseSiteLastCheckedAt: t.enterpriseSiteLastCheckedAt || '',
    enterpriseSiteLastError: t.enterpriseSiteLastError || '',
    customDomain: t.customDomain || '',
    customDomainVerified: Boolean(t.customDomainVerified),
    customMongoUri: t.customMongoUri || undefined,
    storeType: t.storeType || undefined,
    niche: t.niche || '',
    categories: t.categories || [],
    createdAt: (t.createdAt || '').toString().slice(0, 10),
    theme: {
      primaryColor: theme.primaryColor || '#1F2937',
      accentColor: theme.accentColor || '#6B7280',
      backgroundColor: theme.backgroundColor || '#FAFAF8',
      fontDisplay: theme.fontDisplay || "'Instrument Serif', Georgia, serif",
      fontSans: theme.fontSans || "'Work Sans', system-ui, sans-serif",
      heroImage: theme.heroImage || '',
      heroHeadline: theme.heroHeadline || t.brandName || '',
      heroSubhead: theme.heroSubhead || '',
      heroCtaText: theme.heroCtaText || 'SHOP NOW →',
      logoUrl: theme.logoUrl || t.logo || '',
      announcementMessages: theme.announcementMessages || [],
      enableAnimations: theme.enableAnimations !== false,
      enableReviews: theme.enableReviews !== false,
      enableOrderTracking: theme.enableOrderTracking !== false,
    },
    subscription: t.subscription || {
      plan: normalizePlanId(t.plan),
      pricePerMonth: 0,
      status: 'trial',
      nextBillingDate: '',
      paymentMethod: 'razorpay',
      invoices: [],
    },
    databaseConfig: t.databaseConfig,
  }
}

export function useAdminTenants(): {
  tenants: TenantConfig[]
  syncing: boolean
  syncError: string | null
  suspend: (id: string) => void
  reactivate: (id: string) => void
  changePlan: (id: string, plan: 'starter' | 'pro' | 'enterprise') => void
  connectEnterpriseSite: (id: string, data: { siteUrl: string; domain?: string; clear?: boolean }) => Promise<{ error?: string; status?: string; lastError?: string }>
  provisionTenant: (data: {
    brandName: string
    slug: string
    ownerName: string
    ownerEmail: string
    ownerPhone?: string
    plan?: 'starter' | 'pro' | 'enterprise'
    niche?: string
    storeType?: string
    categories?: string[]
    primaryColor?: string
    accentColor?: string
    customDomain?: string
  }) => Promise<TenantConfig>
  refresh: () => void
} {
  const [tenants, setTenants] = useState<TenantConfig[]>([])
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)

  const refresh = useCallback(() => {
    setTenants([...mockStore.getAllTenants()])
  }, [])

  const syncFromBackend = useCallback(async () => {
    setSyncing(true)
    try {
      // Never hit protected admin APIs without a JWT — the login screen mounts this hook too.
      const token = await authService.getValidAdminToken()
      if (!token) {
        setSyncError('Sign in again to load allocated tenants from the platform API.')
        return
      }
      const res = await adminApiFetch('/admin/tenants')
      if (res.status === 401 || res.status === 403) {
        setSyncError('Admin session expired. Sign out and sign in again.')
        return
      }
      if (!res.ok) {
        setSyncError(`Could not load tenants (HTTP ${res.status}).`)
        return
      }
      const remote = await res.json()
      if (Array.isArray(remote)) {
        const mapped = remote.map(fromBackendTenant)
        mockStore.replaceTenants(mapped)
        setTenants(mapped)
        setSyncError(null)
      }
    } catch {
      setSyncError('Platform API unreachable. Allocated tenants will appear when the server is online.')
    } finally {
      setSyncing(false)
    }
  }, [])

  useEffect(() => {
    void syncFromBackend()
    const onProvisioned = () => {
      void syncFromBackend()
    }
    const onFocus = () => { void syncFromBackend() }
    window.addEventListener('orvexa:tenant-provisioned', onProvisioned)
    window.addEventListener('focus', onFocus)
    const poll = window.setInterval(onFocus, 60_000)
    return () => {
      window.removeEventListener('orvexa:tenant-provisioned', onProvisioned)
      window.removeEventListener('focus', onFocus)
      window.clearInterval(poll)
    }
  }, [syncFromBackend])

  const suspend = useCallback((id: string) => {
    mockStore.suspendTenant(id)
    refresh()
  }, [refresh])

  const reactivate = useCallback((id: string) => {
    mockStore.reactivateTenant(id)
    refresh()
  }, [refresh])

  const changePlan = useCallback((id: string, plan: 'starter' | 'pro' | 'enterprise') => {
    mockStore.changePlan(id, plan)
    setTenants([...mockStore.getAllTenants()])
    void (async () => {
      try {
        const res = await adminApiFetch(`/admin/tenants/${encodeURIComponent(id)}/plan`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan }),
        })
        if (!res.ok) {
          const err = await res.json().catch(() => ({}))
          setSyncError((err as { error?: string }).error || `Could not save plan (HTTP ${res.status}).`)
          return
        }
        await syncFromBackend()
      } catch {
        setSyncError('Platform API unreachable. Plan change was not saved to the cloud.')
      }
    })()
  }, [syncFromBackend])

  const connectEnterpriseSite = useCallback(async (id: string, data: { siteUrl: string; domain?: string; clear?: boolean }) => {
    try {
      const res = await adminApiFetch(`/admin/tenants/${encodeURIComponent(id)}/enterprise-site`, {
        method: 'PUT',
        body: JSON.stringify(data),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) return { error: (body as { error?: string }).error || `Could not connect site (HTTP ${res.status}).` }
      await syncFromBackend()
      return {
        status: (body as { enterpriseSiteStatus?: string }).enterpriseSiteStatus,
        lastError: (body as { enterpriseSiteLastError?: string }).enterpriseSiteLastError,
      }
    } catch {
      return { error: 'Platform API unreachable. Site connection was not saved.' }
    }
  }, [syncFromBackend])

  const provisionTenant = useCallback(
    async (data: {
      brandName: string
      slug: string
      ownerName: string
      ownerEmail: string
      ownerPhone?: string
      plan?: 'starter' | 'pro' | 'enterprise'
      niche?: string
      storeType?: string
      categories?: string[]
      primaryColor?: string
      accentColor?: string
      customDomain?: string
    }): Promise<TenantConfig> => {
      const cleanSlug = data.slug.trim().toLowerCase().replace(/[^a-z0-9-]/g, '')
      const token = typeof window !== 'undefined' ? localStorage.getItem('lunar_admin_token') : null

      try {
        await fetch(`${resolveApiBase()}/admin/tenants`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            id: `tenant_${cleanSlug}`,
            slug: cleanSlug,
            brandName: data.brandName,
            ownerName: data.ownerName,
            ownerEmail: data.ownerEmail,
            ownerPhone: data.ownerPhone || '',
            plan: data.plan || 'starter',
            customDomain: data.customDomain || '',
            niche: data.niche || '',
            storeType: data.storeType || '',
            categories: data.categories || [],
          }),
        })
      } catch (err) {
        console.warn('Backend tenant create offline, using mock store:', err)
      }

      const created = mockStore.provisionTenant(data)
      await createStoreFolder(created.slug, created.brandName)
      refresh()
      return created
    },
    [refresh]
  )

  const reload = useCallback(() => {
    refresh()
    void syncFromBackend()
  }, [refresh, syncFromBackend])

  return { tenants, syncing, syncError, suspend, reactivate, changePlan, connectEnterpriseSite, provisionTenant, refresh: reload }
}

// Shape of an Application document returned by GET /api/admin/applications.
interface BackendApplication {
  id: string
  channel?: 'admin' | 'website'
  brandName: string
  ownerName?: string
  ownerEmail: string
  ownerPhone?: string
  category?: string
  storeType?: string
  categories?: string[]
  description?: string
  requestedSubdomain: string
  status: TenantApplication['status']
  submittedAt?: string
  createdAt?: string
  requestedPlan?: TenantApplication['requestedPlan']
  launch?: TenantApplication['launch']
  migration?: TenantApplication['migration']
  consents?: TenantApplication['consents']
  attribution?: TenantApplication['attribution']
  slugCheck?: TenantApplication['slugCheck']
}

function fromBackendApplication(a: BackendApplication): TenantApplication {
  return {
    id: a.id,
    brandName: a.brandName,
    ownerName: a.ownerName || '',
    ownerEmail: a.ownerEmail,
    phone: a.ownerPhone || '',
    niche: a.category || '',
    storeType: a.storeType || undefined,
    categories: a.categories,
    requestedSlug: a.requestedSubdomain,
    message: a.description || '',
    submittedAt: (a.submittedAt || a.createdAt || '').slice(0, 10),
    status: a.status,
    channel: a.channel,
    requestedPlan: a.requestedPlan,
    launch: a.launch,
    migration: a.migration,
    consents: a.consents && {
      marketing: a.consents.marketing,
      termsAcceptedAt: a.consents.termsAcceptedAt,
      termsVersion: a.consents.termsVersion,
    },
    attribution: a.attribution,
    slugCheck: a.slugCheck,
  }
}

async function adminApiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await authService.getValidAdminToken()
  if (!token) {
    return new Response(JSON.stringify({ error: 'Not authenticated.' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return fetch(`${resolveApiBase()}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...init.headers },
  })
}

// Sends an approve/reject decision to the backend. Returns an error message when the
// backend refused it; null when it succeeded or the application only exists locally.
async function sendApplicationDecision(
  app: TenantApplication | undefined,
  body: { status: 'approved' | 'rejected'; slug?: string; reviewNotes?: string }
): Promise<{ error: string | null; welcomeEmailSent?: boolean }> {
  if (!app) return { error: 'Application not found.' }
  try {
    const res = await adminApiFetch(`/admin/applications/${app.id}/status`, { method: 'PUT', body: JSON.stringify(body) })
    if (res.ok) {
      const data = await res.json().catch(() => ({}))
      return { error: null, welcomeEmailSent: Boolean(data?.welcomeEmailSent) }
    }
    if (DEMO_MODE && app.channel !== 'website' && (res.status === 404 || res.status === 401)) {
      return { error: null, welcomeEmailSent: false }
    }
    const data = await res.json().catch(() => ({}))
    return { error: data.error || `The server refused this change (HTTP ${res.status}).` }
  } catch {
    return {
      error: app.channel === 'website'
        ? 'The platform server is unreachable. Website signups can only be decided while it is online.'
        : null,
    }
  }
}

export async function resendTenantWelcomeEmail(slug: string): Promise<{ success: boolean; message: string }> {
  try {
    const res = await adminApiFetch(`/admin/tenants/${encodeURIComponent(slug)}/welcome-email`, { method: 'POST' })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      return { success: false, message: data.error || `Could not send welcome email (HTTP ${res.status}).` }
    }
    return {
      success: Boolean(data.welcomeEmailSent ?? data.success),
      message: data.message || (data.welcomeEmailSent ? 'Welcome email sent.' : 'Email was not sent.'),
    }
  } catch {
    return { success: false, message: 'Platform API unreachable. Could not send welcome email.' }
  }
}

export function useAdminApplications(): {
  applications: TenantApplication[]
  syncError: string | null
  syncing: boolean
  approve: (id: string, slug?: string) => Promise<{ tenant: TenantConfig | null; error?: string; welcomeEmailSent?: boolean }>
  reject: (id: string, reviewNotes?: string) => Promise<{ error?: string }>
  createApplication: (data: {
    brandName: string
    ownerName: string
    ownerEmail: string
    ownerPhone?: string
    requestedSubdomain: string
    plan: 'starter' | 'pro' | 'enterprise'
    category?: string
  }) => Promise<{ error?: string }>
  refresh: () => void
} {
  const [applications, setApplications] = useState<TenantApplication[]>([])
  const [syncError, setSyncError] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)

  const refresh = useCallback(() => {
    setApplications([...mockStore.getAllApplications()])
  }, [])

  // Website applications arrive only via marketing-site-orvexacloud → POST /api/public/signups.
  const syncFromBackend = useCallback(async () => {
    setSyncing(true)
    try {
      const token = await authService.getValidAdminToken()
      if (!token) {
        setSyncError('Sign in again with the API online — marketing signups need a Super Admin token to load.')
        return
      }
      const res = await adminApiFetch('/admin/applications')
      if (res.status === 401 || res.status === 403) {
        setSyncError('Admin session expired. Sign out and sign in again to load marketing signups.')
        return
      }
      if (!res.ok) {
        setSyncError(`Could not load applications from the platform API (HTTP ${res.status}).`)
        return
      }
      const remote: BackendApplication[] = await res.json()
      if (Array.isArray(remote)) {
        mockStore.replaceApplications(remote.map(fromBackendApplication))
        setSyncError(null)
        refresh()
      }
    } catch {
      setSyncError('Platform API unreachable. Marketing signups will appear once the server on :5000 is online.')
    } finally {
      setSyncing(false)
    }
  }, [refresh])

  useEffect(() => {
    refresh()
    syncFromBackend()

    const handleChange = () => {
      refresh()
    }
    window.addEventListener('orvexa:applications-changed', handleChange)
    window.addEventListener('focus', syncFromBackend)
    const poll = window.setInterval(syncFromBackend, 60_000)
    return () => {
      window.removeEventListener('orvexa:applications-changed', handleChange)
      window.removeEventListener('focus', syncFromBackend)
      window.clearInterval(poll)
    }
  }, [refresh, syncFromBackend])

  const approve = useCallback(async (id: string, slug?: string) => {
    const app = mockStore.getAllApplications().find((a) => a.id === id)
    if (app?.status === 'waitlist') return { tenant: null, error: 'Early-access entries cannot be provisioned until their country launches.' }
    const { error, welcomeEmailSent } = await sendApplicationDecision(app, { status: 'approved', ...(slug ? { slug } : {}) })
    if (error) return { tenant: null, error }
    const tenant = mockStore.approveTenant(id, slug)
    if (tenant) await createStoreFolder(tenant.slug, tenant.brandName)
    window.dispatchEvent(new Event('orvexa:applications-changed'))
    window.dispatchEvent(new Event('orvexa:tenant-provisioned'))
    return tenant
      ? { tenant, welcomeEmailSent }
      : { tenant: null, error: `The store address "${slug || app?.requestedSlug}" is already in use.` }
  }, [])

  const reject = useCallback(async (id: string, reviewNotes?: string) => {
    const app = mockStore.getAllApplications().find((a) => a.id === id)
    const { error } = await sendApplicationDecision(app, { status: 'rejected', ...(reviewNotes ? { reviewNotes } : {}) })
    if (error) return { error }
    mockStore.rejectApplication(id)
    window.dispatchEvent(new Event('orvexa:applications-changed'))
    return {}
  }, [])

  const createApplication = useCallback(async (data: {
    brandName: string
    ownerName: string
    ownerEmail: string
    ownerPhone?: string
    requestedSubdomain: string
    plan: 'starter' | 'pro' | 'enterprise'
    category?: string
  }) => {
    try {
      const res = await adminApiFetch('/admin/applications', {
        method: 'POST',
        body: JSON.stringify({
          brandName: data.brandName,
          ownerName: data.ownerName,
          ownerEmail: data.ownerEmail,
          ownerPhone: data.ownerPhone || '',
          requestedSubdomain: data.requestedSubdomain,
          plan: data.plan,
          category: data.category || '',
        }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) return { error: (body as { error?: string }).error || `Could not create application (HTTP ${res.status}).` }
      await syncFromBackend()
      window.dispatchEvent(new Event('orvexa:applications-changed'))
      return {}
    } catch {
      return { error: 'Platform API unreachable. Application was not saved to the cloud.' }
    }
  }, [syncFromBackend])

  const reload = useCallback(() => {
    refresh()
    void syncFromBackend()
  }, [refresh, syncFromBackend])

  return { applications, syncError, syncing, approve, reject, createApplication, refresh: reload }
}

export function usePlatformStats(): { stats: PlatformStats | null; loading: boolean } {
  const [stats, setStats] = useState<PlatformStats | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setStats(mockStore.getPlatformStats())
    void (async () => {
      try {
        const token = await authService.getValidAdminToken()
        if (!token || cancelled) {
          setLoading(false)
          return
        }
        const res = await adminApiFetch('/admin/overview')
        if (!res.ok || cancelled) {
          setLoading(false)
          return
        }
        const remote = await res.json()
        if (cancelled || !remote || typeof remote !== 'object') {
          setLoading(false)
          return
        }
        setStats({
          totalGMV: Number(remote.totalGmv ?? remote.totalGMV ?? 0),
          activeStores: Number(remote.activeStores ?? 0),
          pendingApplications: Number(remote.pendingApplications ?? 0),
          monthlyRecurringRevenue: Number(remote.mrr ?? remote.monthlyRecurringRevenue ?? 0),
          totalCustomers: Number(remote.totalCustomers ?? 0),
          newApplicationsThisWeek: Number(remote.newApplicationsThisWeek ?? remote.pendingApplications ?? 0),
        })
      } catch {
        // Keep mock/local fallback already set.
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  return { stats, loading }
}
