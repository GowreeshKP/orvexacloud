import { Router, type Request, type Response, type NextFunction } from 'express'
import { connectMasterDatabase, getTenantConnection } from '../config/db.js'
import { TENANT_STATUSES, getTenantModel, tenantAllowsSignIn } from '../models/master/Tenant.js'
import { getRefreshTokenModel } from '../models/master/RefreshToken.js'
import { getApplicationModel } from '../models/master/Application.js'
import { getAdminUserModel } from '../models/master/AdminUser.js'
import { getAuditLogModel } from '../models/master/AuditLog.js'
import { getTenantOrderModel } from '../models/tenant/Order.js'
import { provisionTenantFolders } from '../services/tenantProvisioner.js'
import { optionalAuth, requireAdmin, verifyToken } from '../middleware/authMiddleware.js'
import {
  EMAIL_PATTERN,
  SLUG_PATTERN,
  ValidationError,
  escapeRegex,
  isPlainObject,
  optString,
  pagination,
  queryString,
  reqString,
} from '../lib/validate.js'
import { CACHE_TTL_MS, cacheGet, cacheSet } from '../lib/ttlCache.js'
import { PLAN_CATALOG, PLATFORM_ROOT_DOMAIN, TRIAL_DAYS, normalizePlanId, planPricePerMonth, planUsesHandBuiltSite } from '../config/plans.js'
import {
  isEnterprisePlan,
  parseEnterpriseSiteUrl,
  probeEnterpriseSite,
  retireEnterpriseStudioTemplates,
} from '../lib/enterpriseSite.js'
import { cacheDelete } from '../lib/ttlCache.js'
import { isValidPublicHostname, normalizeHostname } from '../lib/hosts.js'
import {
  getPlatformPaymentConfig,
  maskSecret,
  savePlatformPaymentConfig,
} from '../services/platformPayments.js'
import {
  paymentStateForTenant,
  sendSubscriptionReminders,
  syncSubscriptionStatuses,
} from '../services/tenantSubscriptions.js'
import {
  mailConfigStatus,
  mailFailUserMessage,
  sendEmail,
  sendEmailDetailed,
} from '../services/mailer.js'
import {
  buildWelcomeCredentialsText,
  supportContactEmail,
  type WelcomeAccessLinks,
} from '../services/welcomeEmail.js'
import { RESERVED_SLUGS } from './publicRoutes.js'
import { issueOwnerPasswordLink, publicAppUrl } from '../services/ownerPasswordLink.js'
import { ensureOwnerLoginKey, newOwnerLoginKey, ownerLoginUrl } from '../lib/ownerLogin.js'
import bcrypt from 'bcryptjs'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const router = Router()

const MIN_PASSWORD = 8

/** Reads `key` from an untrusted object as optional / required text. */
function fieldOpt(obj: unknown, key: string, max: number): string | undefined {
  return optString(isPlainObject(obj) ? obj[key] : undefined, key, max)
}
function fieldReq(obj: unknown, key: string, max: number): string {
  return reqString(isPlainObject(obj) ? obj[key] : undefined, key, max)
}

function serverError(res: Response, context: string, err: unknown, message: string) {
  if (err instanceof ValidationError) {
    res.status(400).json({ error: err.message })
    return
  }
  console.error(`[Admin] ${context}:`, err)
  res.status(500).json({ error: message })
}

// Staff routes: Super Admin OR the seller whose JWT tenantSlug matches :slug
function requireAdminOrStoreSeller(req: Request, res: Response, next: NextFunction): void {
  verifyToken(req, res, () => {
    const user = req.authUser
    if (!user) return
    if (user.role === 'super_admin') {
      next()
      return
    }
    if (user.role === 'seller') {
      const match = /^\/tenants\/([^/]+)\/staff(?:\/|$)/.exec(req.path)
      const slug = match?.[1]?.toLowerCase()
      if (slug && user.tenantSlug === slug) {
        next()
        return
      }
      res.status(403).json({ error: 'Access denied. You can only manage staff for your own store.' })
      return
    }
    res.status(403).json({ error: 'Access denied. Super Admin or store owner credentials required.' })
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// ALL routes in this router require Super Admin JWT, except write-only event logging
// and store-owner staff management for the authenticated seller's own slug.
// ─────────────────────────────────────────────────────────────────────────────
router.use((req, res, next) => {
  // Client apps record events here; identity is taken from the token, never from the body.
  if (req.path === '/audit-logs' && req.method === 'POST') {
    return optionalAuth(req, res, next)
  }
  if (/^\/tenants\/[^/]+\/staff(?:\/|$)/.test(req.path)) {
    return requireAdminOrStoreSeller(req, res, next)
  }
  return requireAdmin(req, res, next)
})

// GET platform analytics overview
router.get('/overview', async (req: Request, res: Response) => {
  try {
    const cached = cacheGet<Record<string, unknown>>('admin:overview')
    if (cached) {
      res.setHeader('X-Cache', 'HIT')
      res.json(cached)
      return
    }
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const Application = getApplicationModel(masterDb)

    const tenants = await Tenant.find().select('slug status plan subscription customMongoUri')
    const pendingApplications = await Application.countDocuments({ status: 'pending' })

    const activeCount = tenants.filter((t) => t.status === 'active').length
    const mrr = tenants
      .filter((t) => t.status === 'active')
      .reduce((sum, t) => sum + (t.subscription?.pricePerMonth ?? PLAN_CATALOG[normalizePlanId(t.plan)].pricePerMonth), 0)

    // Aggregate orders across tenant databases in parallel; totals are computed in Mongo.
    const unreachable: string[] = []
    const perTenant = await Promise.all(
      tenants.map(async (tenant) => {
        try {
          const Order = getTenantOrderModel(await getTenantConnection(tenant.slug, tenant.customMongoUri))
          const [agg] = await Order.aggregate([
            { $match: { status: { $ne: 'Cancelled' } } },
            { $group: { _id: null, orders: { $sum: 1 }, gmv: { $sum: '$total' }, customers: { $addToSet: '$shippingAddress.phone' } } },
            { $project: { orders: 1, gmv: 1, customers: { $size: '$customers' } } },
          ])
          return agg || { orders: 0, gmv: 0, customers: 0 }
        } catch {
          unreachable.push(tenant.slug)
          return { orders: 0, gmv: 0, customers: 0 }
        }
      })
    )

    const payload = {
      totalGmv: perTenant.reduce((s, t) => s + t.gmv, 0),
      activeStores: activeCount,
      mrr,
      pendingApplications,
      totalOrders: perTenant.reduce((s, t) => s + t.orders, 0),
      totalCustomers: perTenant.reduce((s, t) => s + t.customers, 0),
      tenantsCount: tenants.length,
      unreachableStores: unreachable,
    }
    cacheSet('admin:overview', payload, CACHE_TTL_MS.overview)
    res.setHeader('X-Cache', 'MISS')
    res.json(payload)
  } catch (err) {
    serverError(res, 'overview', err, 'Failed to fetch platform overview')
  }
})

// GET all tenants
router.get('/tenants', async (req: Request, res: Response) => {
  try {
    await syncSubscriptionStatuses()
    // Fire-and-forget expiry / upcoming payment emails (idempotent per day).
    void sendSubscriptionReminders().catch((err) => console.error('[Billing] reminders:', err))
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    await retireEnterpriseStudioTemplates().catch((err) => console.warn('[Enterprise] studio retire:', err))
    const tenants = await Tenant.find().sort({ createdAt: -1 })
    res.json(
      tenants.map((t) => {
        const json = t.toJSON() as Record<string, unknown>
        return {
          ...json,
          billingPaymentState: paymentStateForTenant(t),
        }
      }),
    )
  } catch (err) {
    serverError(res, 'list tenants', err, 'Failed to fetch stores')
  }
})

// GET tenant env file content
router.get('/tenants/:slug/env', async (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || '').toLowerCase()
    if (!SLUG_PATTERN.test(slug)) {
      res.status(400).json({ error: 'Invalid store slug.' })
      return
    }
    const rootDir = path.resolve(__dirname, '../../../')
    const envPath = path.join(rootDir, 'src', 'tenants', slug, 'tenant.env')

    if (fs.existsSync(envPath)) {
      // Older provisioner versions wrote password material into this file; never return it.
      const content = fs
        .readFileSync(envPath, 'utf-8')
        .split('\n')
        .filter((line) => !/PASSWORD|SECRET|MONGODB_URI/i.test(line))
        .join('\n')
      res.json({
        slug,
        folderPath: `src/tenants/${slug}`,
        envContent: content,
        dbName: `orvexa_tenant_${slug}`,
      })
    } else {
      res.json({
        slug,
        folderPath: `src/tenants/${slug}`,
        envContent: `# Tenant environment for ${slug}\nTENANT_SLUG=${slug}\nMONGODB_DB_NAME=orvexa_tenant_${slug}\nMONGODB_URI=mongodb://localhost:27017/orvexa_tenant_${slug}\nSTORE_PORTAL=${PLATFORM_ROOT_DOMAIN}/${slug}\nSELLER_PORTAL=app.${PLATFORM_ROOT_DOMAIN}/dashboard/${slug}`,
        dbName: `orvexa_tenant_${slug}`,
      })
    }
  } catch (err) {
    serverError(res, 'tenant env', err, 'Failed to read tenant environment')
  }
})

function categorySlug(name: string): string {
  return name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

// POST create new tenant — admin only. Only whitelisted fields are accepted; password hashes,
// staff accounts, database URIs and ids are never taken from the request body.
router.post('/tenants', requireAdmin, async (req: Request, res: Response) => {
  try {
    const b = req.body ?? {}
    const slug = fieldReq(b, 'slug', 30).toLowerCase()
    if (!SLUG_PATTERN.test(slug)) throw new ValidationError('Store address must be 3-30 lower-case letters, digits or hyphens.')
    if (RESERVED_SLUGS.has(slug)) throw new ValidationError(`"${slug}" is reserved by the platform.`)
    const ownerEmail = fieldReq(b, 'ownerEmail', 254).toLowerCase()
    if (!EMAIL_PATTERN.test(ownerEmail)) throw new ValidationError('ownerEmail is not a valid email address.')
    const initialPassword = b.initialPassword
    if (initialPassword !== undefined && initialPassword !== '' && (typeof initialPassword !== 'string' || initialPassword.length < MIN_PASSWORD || initialPassword.length > 200)) {
      throw new ValidationError(`initialPassword must be ${MIN_PASSWORD}-200 characters.`)
    }

    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    if (await Tenant.exists({ slug })) {
      res.status(409).json({ error: `The store address "${slug}" is already in use.` })
      return
    }

    const categories = Array.isArray(b.categories)
      ? b.categories
          .map((c: unknown) => (typeof c === 'string' ? c : c && typeof (c as any).name === 'string' ? (c as any).name : ''))
          .map((name: string) => name.trim().slice(0, 60))
          .filter(Boolean)
          .slice(0, 50)
          .map((name: string) => ({ id: `cat_${categorySlug(name)}`, name, slug: categorySlug(name), desc: '', image: '' }))
      : []
    const plan = normalizePlanId(b.plan)
    const trialEnds = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
    const theme = b.theme && typeof b.theme === 'object' ? b.theme : {}

    const newTenant = new Tenant({
      id: `tenant_${slug}_${Date.now()}`,
      slug,
      brandName: fieldReq(b, 'brandName', 100),
      ownerName: fieldOpt(b, 'ownerName', 100) || ownerEmail.split('@')[0],
      ownerEmail,
      ownerPhone: fieldOpt(b, 'ownerPhone', 20) || '',
      customDomain: fieldOpt(b, 'customDomain', 253)?.toLowerCase() || '',
      status: 'active',
      plan,
      storefrontStudioEnabled: false,
      enterpriseSiteStatus: planUsesHandBuiltSite(plan) ? 'pending' : undefined,
      storeType: fieldOpt(b, 'storeType', 40) || 'other',
      niche: fieldOpt(b, 'niche', 100) || '',
      categories,
      subscription: {
        plan,
        pricePerMonth: PLAN_CATALOG[plan].pricePerMonth,
        status: 'trial',
        trialEndsAt: trialEnds,
        nextBillingDate: trialEnds,
        paymentMethod: 'razorpay',
        invoices: [],
      },
      theme: {
        primaryColor: fieldOpt(theme, 'primaryColor', 20),
        accentColor: fieldOpt(theme, 'accentColor', 20),
        heroHeadline: fieldOpt(theme, 'heroHeadline', 200),
        heroSubhead: fieldOpt(theme, 'heroSubhead', 500),
      },
    })
    const saved = await newTenant.save()

    // Provision dedicated client folder, .env, and initial hashed password
    try {
      const provisionResult = await provisionTenantFolders({
        slug: saved.slug,
        brandName: saved.brandName,
        ownerName: saved.ownerName,
        ownerEmail: saved.ownerEmail,
        ownerPhone: saved.ownerPhone,
        customDomain: saved.customDomain,
        initialPassword: initialPassword || undefined,
        plan,
      })
      // Persist hashed password back to the tenant document
      if (provisionResult.passwordHash) {
        await Tenant.findOneAndUpdate(
          { slug: saved.slug },
          { $set: { passwordHash: provisionResult.passwordHash } }
        )
      }
    } catch (provisionErr) {
      console.warn('[Tenant Provisioner Warning]', provisionErr)
    }

    res.status(201).json(saved)
  } catch (err) {
    serverError(res, 'create tenant', err, 'Failed to create tenant store')
  }
})

// PUT update tenant status — admin only. Suspending a store also ends all its sessions.
router.put('/tenants/:id/status', requireAdmin, async (req: Request, res: Response) => {
  try {
    const status = req.body?.status
    if (!TENANT_STATUSES.includes(status)) {
      res.status(400).json({ error: `status must be one of: ${TENANT_STATUSES.join(', ')}` })
      return
    }
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const updated = await Tenant.findOneAndUpdate({ id: String(req.params.id) }, { $set: { status } }, { new: true })
    if (!updated) {
      res.status(404).json({ error: 'Tenant not found' })
      return
    }
    if (!tenantAllowsSignIn(status)) {
      await getRefreshTokenModel(masterDb).deleteMany({ tenantSlug: updated.slug })
    }
    res.json(updated)
  } catch (err) {
    serverError(res, 'tenant status', err, 'Failed to update tenant status')
  }
})

// PUT update tenant plan — admin only. Enterprise Plus uses a hand-built site, not Studio templates.
router.put('/tenants/:id/plan', requireAdmin, async (req: Request, res: Response) => {
  try {
    const plan = normalizePlanId(req.body?.plan)
    if (!PLAN_CATALOG[plan]) {
      res.status(400).json({ error: 'plan must be starter, pro, or enterprise' })
      return
    }
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const existing = await Tenant.findOne({ id: String(req.params.id) })
    if (!existing) {
      res.status(404).json({ error: 'Tenant not found' })
      return
    }
    const pricePerMonth =
      existing.subscription?.pricePerMonth && existing.subscription.pricePerMonth > 0
        ? existing.subscription.pricePerMonth
        : PLAN_CATALOG[plan].pricePerMonth
    const updated = await Tenant.findOneAndUpdate(
      { id: String(req.params.id) },
      {
        $set: {
          plan,
          'subscription.plan': plan,
          'subscription.pricePerMonth': pricePerMonth,
          storefrontStudioEnabled: false,
          enterpriseSiteStatus: planUsesHandBuiltSite(plan)
            ? existing.enterpriseSiteStatus === 'live'
              ? 'live'
              : 'pending'
            : '',
        },
      },
      { new: true },
    )
    cacheDelete('resolve:')
    res.json(updated)
  } catch (err) {
    serverError(res, 'tenant plan', err, 'Failed to update tenant plan')
  }
})

// PUT connect or check an Enterprise hand-built site. Starter / Growth keep the existing domain flow.
router.put('/tenants/:id/enterprise-site', requireAdmin, async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ id: String(req.params.id) })
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found' })
      return
    }
    if (!isEnterprisePlan(tenant.plan)) {
      res.status(400).json({ error: 'Hand-built site connection is only for Enterprise Plus stores.' })
      return
    }
    const body = req.body ?? {}
    const clear = body.clear === true
    if (clear) {
      tenant.enterpriseSiteStatus = 'disconnected'
      tenant.enterpriseSiteUrl = ''
      tenant.enterpriseSiteLastCheckedAt = new Date().toISOString()
      tenant.enterpriseSiteLastError = ''
      tenant.customDomainVerified = false
      await tenant.save()
      cacheDelete('resolve:')
      res.json(tenant)
      return
    }
    let siteUrl = ''
    try {
      siteUrl = parseEnterpriseSiteUrl(body.siteUrl || body.enterpriseSiteUrl)
    } catch (err) {
      throw new ValidationError(err instanceof Error ? err.message : 'Invalid site URL.')
    }
    const domain = normalizeHostname(String(body.domain || body.customDomain || new URL(siteUrl).hostname))
    if (!isValidPublicHostname(domain)) throw new ValidationError('Enter a public domain like www.yourbrand.in.')
    const clash = await Tenant.findOne({
      id: { $ne: tenant.id },
      customDomain: { $in: [domain, `www.${domain}`] },
    })
    if (clash) {
      res.status(409).json({ error: 'That domain is already connected to another store.' })
      return
    }
    tenant.enterpriseSiteUrl = siteUrl
    tenant.customDomain = domain
    tenant.enterpriseSiteStatus = 'building'
    tenant.enterpriseSiteLastError = ''
    const probe = await probeEnterpriseSite(siteUrl)
    const checkedAt = new Date().toISOString()
    tenant.enterpriseSiteLastCheckedAt = checkedAt
    if (probe.ok) {
      tenant.enterpriseSiteStatus = 'live'
      tenant.enterpriseSiteConnectedAt = tenant.enterpriseSiteConnectedAt || checkedAt
      tenant.customDomainVerified = true
      tenant.customDomainVerifiedAt = checkedAt
      tenant.enterpriseSiteLastError = ''
    } else {
      tenant.enterpriseSiteStatus = 'building'
      tenant.customDomainVerified = false
      tenant.enterpriseSiteLastError = probe.error || 'Site check failed.'
    }
    await tenant.save()
    cacheDelete('resolve:')
    res.json(tenant)
  } catch (err) {
    serverError(res, 'enterprise site', err, 'Failed to connect enterprise site')
  }
})

// POST create an application from Super Admin so the queue can provision from this dashboard.
router.post('/applications', requireAdmin, async (req: Request, res: Response) => {
  try {
    const b = req.body ?? {}
    const brandName = fieldReq(b, 'brandName', 100)
    const ownerEmail = fieldReq(b, 'ownerEmail', 254).toLowerCase()
    if (!EMAIL_PATTERN.test(ownerEmail)) throw new ValidationError('ownerEmail is not a valid email address.')
    const requestedSubdomain = fieldReq(b, 'requestedSubdomain', 30).toLowerCase()
    if (!SLUG_PATTERN.test(requestedSubdomain)) {
      throw new ValidationError('Store address must be 3-30 lower-case letters, digits or hyphens.')
    }
    if (RESERVED_SLUGS.has(requestedSubdomain)) throw new ValidationError(`"${requestedSubdomain}" is reserved by the platform.`)
    const plan = normalizePlanId(b.plan)
    const masterDb = await connectMasterDatabase()
    const Application = getApplicationModel(masterDb)
    const Tenant = getTenantModel(masterDb)
    if (await Tenant.exists({ slug: requestedSubdomain })) {
      res.status(409).json({ error: `The store address "${requestedSubdomain}" is already in use.` })
      return
    }
    if (await Application.exists({ requestedSubdomain, status: { $in: ['pending', 'needs_info', 'approved'] } })) {
      res.status(409).json({ error: `An application already uses "${requestedSubdomain}".` })
      return
    }
    const created = await Application.create({
      id: `app_admin_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      channel: 'admin',
      brandName,
      ownerName: fieldOpt(b, 'ownerName', 100) || ownerEmail.split('@')[0],
      ownerEmail,
      ownerPhone: fieldOpt(b, 'ownerPhone', 20) || '',
      category: fieldOpt(b, 'category', 100) || fieldOpt(b, 'niche', 100) || '',
      storeType: fieldOpt(b, 'storeType', 40) || '',
      description: fieldOpt(b, 'description', 2000) || '',
      requestedSubdomain,
      status: 'pending',
      submittedAt: new Date().toISOString(),
      requestedPlan: { id: plan, name: PLAN_CATALOG[plan].label, cycle: 'monthly' },
      slugCheck: { available: true },
    })
    res.status(201).json(created)
  } catch (err) {
    serverError(res, 'create application', err, 'Failed to create application')
  }
})

// GET all applications
router.get('/applications', async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Application = getApplicationModel(masterDb)
    const applications = await Application.find().sort({ createdAt: -1 })
    res.json(applications)
  } catch (err) {
    serverError(res, 'list applications', err, 'Failed to fetch applications')
  }
})

// PUT update application status (approve / reject) — admin only
// Body: { status: 'approved' | 'rejected' | 'needs_info', reviewNotes?, slug? } — `slug` replaces a
// clashing store address; 'needs_info' requires reviewNotes, which are emailed as the question.
router.put('/applications/:id/status', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { status } = req.body ?? {}
    const reviewNotes = fieldOpt(req.body ?? {}, 'reviewNotes', 2000)
    if (status !== 'approved' && status !== 'rejected' && status !== 'needs_info') {
      res.status(400).json({ error: "status must be 'approved', 'rejected' or 'needs_info'" })
      return
    }
    if (status === 'needs_info' && !reviewNotes) {
      res.status(400).json({ error: 'reviewNotes must say what information is needed.' })
      return
    }
    const masterDb = await connectMasterDatabase()
    const Application = getApplicationModel(masterDb)
    const Tenant = getTenantModel(masterDb)

    const application = await Application.findOne({ id: String(req.params.id) })
    if (!application) {
      res.status(404).json({ error: 'Application not found' })
      return
    }
    if (application.status === 'approved') {
      res.status(409).json({ error: 'This application has already been approved.' })
      return
    }
    if (status !== 'rejected' && application.status === 'waitlist') {
      res.status(409).json({ error: 'Early-access entries cannot be provisioned until their country launches.' })
      return
    }

    const slug = String(fieldOpt(req.body, 'slug', 30) || application.requestedSubdomain).trim().toLowerCase()
    if (status === 'approved') {
      if (!SLUG_PATTERN.test(slug)) {
        res.status(400).json({ error: 'Store address must be 3-30 lower-case letters, digits or hyphens.' })
        return
      }
      if (await Tenant.exists({ slug })) {
        res.status(409).json({ error: `The store address "${slug}" is already in use. Approve with a different slug.` })
        return
      }
    }

    // Conditional on the current status so two concurrent approvals cannot both provision.
    const updated = await Application.findOneAndUpdate(
      { id: application.id, status: { $ne: 'approved' } },
      {
        $set: {
          status,
          reviewNotes,
          requestedSubdomain: slug,
          reviewedAt: new Date().toISOString(),
          ...(status === 'approved' ? { slugCheck: { available: true } } : {}),
        },
      },
      { new: true }
    )
    if (!updated) {
      res.status(409).json({ error: 'This application has already been approved.' })
      return
    }

    let accessLinks: WelcomeAccessLinks | null = null
    let welcomeEmailSent = false

    // If approved, automatically provision new tenant in Master DB and create dedicated client folder
    if (status === 'approved') {
      const plan = normalizePlanId(updated.requestedPlan?.id)
      const trialEnds = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
      const newTenant = new Tenant({
        id: `tenant_${updated.requestedSubdomain}_${Date.now()}`,
        slug: updated.requestedSubdomain,
        brandName: updated.brandName,
        ownerName: updated.ownerName || updated.ownerEmail.split('@')[0],
        ownerEmail: updated.ownerEmail,
        ownerPhone: updated.ownerPhone,
        status: 'active',
        plan,
        storefrontStudioEnabled: false,
        enterpriseSiteStatus: planUsesHandBuiltSite(plan) ? 'pending' : undefined,
        subscription: {
          plan,
          cycle: updated.requestedPlan?.cycle === 'yearly' ? 'yearly' : 'monthly',
          // Recomputed from our own catalogue; the price in the signup payload is never trusted.
          pricePerMonth: planPricePerMonth(plan, updated.requestedPlan?.cycle === 'yearly' ? 'yearly' : 'monthly'),
          status: 'trial',
          trialEndsAt: trialEnds,
          nextBillingDate: trialEnds,
          paymentMethod: 'razorpay',
          invoices: [],
        },
        storeType: updated.storeType || 'other',
        niche: updated.category,
        categories: Array.from(
          new Map(
            (updated.categories || [])
              .map((name) => name.trim())
              .filter(Boolean)
              .map((name) => {
                const slug = name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
                return [slug, { id: `cat_${slug}`, name, slug, desc: '', image: '' }] as const
              })
          ).values()
        ),
        theme: {
          primaryColor: '#1F2937',
          accentColor: '#6B7280',
          backgroundColor: '#FAFAF8',
          fontDisplay: "'Instrument Serif', Georgia, serif",
          fontSans: "'Work Sans', system-ui, sans-serif",
          heroImage: '',
          heroHeadline: updated.brandName,
          heroSubhead: updated.channel === 'website' ? '' : updated.description,
          heroCtaText: 'SHOP NOW →',
          announcementMessages: [`WELCOME TO ${updated.brandName.toUpperCase()}`],
        },
      })
      await newTenant.save()

      // Automatically create dedicated store folder & isolated database config file
      try {
        const provisionResult = await provisionTenantFolders({
          slug: updated.requestedSubdomain,
          brandName: updated.brandName,
          ownerName: updated.ownerName,
          ownerEmail: updated.ownerEmail,
          ownerPhone: updated.ownerPhone,
          description: updated.channel === 'website' ? '' : updated.description,
          plan,
        })
        // Persist hashed password to the tenant record
        if (provisionResult.passwordHash) {
          const Tenant2 = getTenantModel(masterDb)
          await Tenant2.findOneAndUpdate(
            { slug: updated.requestedSubdomain },
            { $set: { passwordHash: provisionResult.passwordHash } }
          )
        }
      } catch (provisionErr) {
        console.warn('[Tenant Provisioner Warning on Approval]', provisionErr)
      }

      const appBase = publicAppUrl(req.headers.origin)
      const TenantModel = getTenantModel(masterDb)
      const provisioned = await TenantModel.findOne({ slug: updated.requestedSubdomain })
      const withLoginKey = provisioned ? await ensureOwnerLoginKey(TenantModel, provisioned) : null
      const passwordLink = await issueOwnerPasswordLink(
        masterDb,
        updated.requestedSubdomain,
        appBase,
        7 * 24 * 60 * 60 * 1000
      )
      const ownerKey = withLoginKey?.ownerLoginKey || newTenant.ownerLoginKey
      const slug = updated.requestedSubdomain
      accessLinks = {
        storefrontUrl: `https://${PLATFORM_ROOT_DOMAIN}/${slug}`,
        dashboardUrl: `https://app.${PLATFORM_ROOT_DOMAIN}/dashboard/${slug}`,
        // Private owner key on the app host; dashboard is app.orvexacloud.in/dashboard/{slug}.
        ownerLoginUrl: ownerKey
          ? ownerLoginUrl(ownerKey, appBase)
          : `https://app.${PLATFORM_ROOT_DOMAIN}/dashboard/${slug}`,
        passwordLink,
      }
    }

    try {
      welcomeEmailSent = await sendApplicationDecision(updated, accessLinks)
    } catch (err: any) {
      console.error('[Applications] Decision email failed for', updated.id, err?.message || err)
      welcomeEmailSent = false
    }

    const payload =
      typeof (updated as { toObject?: () => Record<string, unknown> }).toObject === 'function'
        ? (updated as { toObject: () => Record<string, unknown> }).toObject()
        : updated
    res.json({ ...payload, welcomeEmailSent })
  } catch (err) {
    serverError(res, 'application status', err, 'Failed to update application')
  }
})

// POST /api/admin/waitlist/notify — admin only. Body: { country: 'AE' }
// Emails each early-access entry for that country (once) that signups are open. Run it after the
// country has been added to the website's LAUNCHED_COUNTRIES, so a new signup counts as live.
router.post('/waitlist/notify', requireAdmin, async (req: Request, res: Response) => {
  try {
    const country = String(req.body?.country || '').trim().toUpperCase()
    if (!/^[A-Z]{2}$/.test(country)) {
      res.status(400).json({ error: 'country must be a two-letter country code, e.g. AE.' })
      return
    }
    const masterDb = await connectMasterDatabase()
    const Application = getApplicationModel(masterDb)
    const entries = await Application.find({
      status: 'waitlist',
      'launch.country': country,
      launchNotifiedAt: { $in: [null, ''] },
    }).limit(500)

    let notified = 0
    let failed = 0
    for (const entry of entries) {
      const sent = await sendEmail({
        to: entry.ownerEmail,
        subject: `Orvexa Cloud is now open in your country`,
        idempotencyKey: `launch-${entry.id}`,
        text: [
          `Hi ${entry.ownerName || 'there'},`,
          '',
          `You joined the Orvexa Cloud early-access list for ${entry.brandName}. Good news: we are now open in your country.`,
          '',
          'To open your store, complete a new sign-up on our website. Your 7-day free trial starts when your store is approved, and nothing is charged before it ends.',
          '',
          `Your early-access reference: ${entry.id}`,
          '',
          'The Orvexa Cloud team',
        ].join('\n'),
      })
      if (sent) {
        notified++
        await Application.updateOne({ id: entry.id }, { $set: { launchNotifiedAt: new Date().toISOString() } })
      } else {
        failed++
      }
    }

    await getAuditLogModel(masterDb).create({
      id: `log_${crypto.randomUUID()}`,
      actorId: req.authUser!.userId,
      actorName: req.authUser!.email,
      actorRole: 'super_admin',
      action: 'EARLY_ACCESS_COUNTRY_NOTIFIED',
      category: 'provisioning',
      severity: failed ? 'warning' : 'info',
      details: `Early-access list for ${country}: ${notified} notified, ${failed} not sent.`,
      ipAddress: req.ip || '',
      userAgent: req.get('user-agent') || '',
    })

    // Batches of 500; call again while hasMore is true.
    res.json({ country, notified, failed, hasMore: entries.length === 500 })
  } catch (err) {
    serverError(res, 'waitlist notify', err, 'Failed to notify the early-access list')
  }
})

/** Returns true when Resend accepted the message. */
async function sendApplicationDecision(
  app: { id: string; brandName: string; ownerName: string; ownerEmail: string; requestedSubdomain: string; status: string; reviewNotes?: string; requestedPlan?: { id?: string } },
  accessLinks: WelcomeAccessLinks | null
): Promise<boolean> {
  const greeting = `Hi ${app.ownerName || 'there'},`
  if (app.status === 'approved' && accessLinks) {
    const plan = PLAN_CATALOG[normalizePlanId(app.requestedPlan?.id)]
    return sendEmail({
      to: app.ownerEmail,
      subject: `${app.brandName} is approved on Orvexa Cloud`,
      idempotencyKey: `decision-${app.id}-approved`,
      text: buildWelcomeCredentialsText({
        ownerName: app.ownerName,
        brandName: app.brandName,
        ownerEmail: app.ownerEmail,
        slug: app.requestedSubdomain,
        planLabel: plan.label,
        accessLinks: {
          ...accessLinks,
          dashboardUrl: accessLinks.dashboardUrl || `https://app.${PLATFORM_ROOT_DOMAIN}/dashboard/${app.requestedSubdomain}`,
        },
        reference: app.id,
      }),
    })
  }
  if (app.status === 'needs_info') {
    return sendEmail({
      to: app.ownerEmail,
      subject: `A quick question about your ${app.brandName} application`,
      text: [
        greeting,
        '',
        `Thanks for applying to Orvexa Cloud. Before we can open ${app.brandName}, we need a little more information:`,
        '',
        app.reviewNotes || '',
        '',
        'Just reply to this email with the details and we will pick your application straight back up.',
        '',
        `Reference: ${app.id}`,
        '',
        'The Orvexa Cloud team',
      ].join('\n'),
    })
  }
  if (app.status === 'rejected') {
    return sendEmail({
      to: app.ownerEmail,
      subject: `Your Orvexa Cloud application for ${app.brandName}`,
      idempotencyKey: `decision-${app.id}-rejected`,
      text: [
        greeting,
        '',
        `Thank you for applying to Orvexa Cloud. We are not able to open ${app.brandName} on the platform at this time.`,
        ...(app.reviewNotes ? ['', app.reviewNotes] : []),
        '',
        'If anything changes, or you think we got this wrong, just reply to this email.',
        '',
        `Reference: ${app.id}`,
        '',
        'The Orvexa Cloud team',
      ].join('\n'),
    })
  }
  return false
}

// Super Admin may keep the original login plus one additional login,
// so one more device can sign in with its own Super Admin credentials.
const MAX_SUPER_ADMIN_LOGINS = 2

function publicAdminLogin(admin: { id: string; name: string; email: string; role: string; lastLogin?: string; createdAt?: Date }) {
  return {
    id: admin.id,
    name: admin.name,
    email: admin.email,
    role: admin.role,
    lastLogin: admin.lastLogin || '',
    createdAt: admin.createdAt ? new Date(admin.createdAt).toISOString() : '',
  }
}

// GET /api/admin/admin-users — Super Admin logins that can access the admin portal.
router.get('/admin-users', async (_req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const admins = await getAdminUserModel(masterDb).find({ role: 'super_admin' }).sort({ createdAt: 1 })
    res.json({
      maxLogins: MAX_SUPER_ADMIN_LOGINS,
      canAdd: admins.length < MAX_SUPER_ADMIN_LOGINS,
      logins: admins.map(publicAdminLogin),
    })
  } catch (err) {
    serverError(res, 'list admin logins', err, 'Failed to load Super Admin logins')
  }
})

// POST /api/admin/admin-users — add one more Super Admin login.
// Body: { name, email, password } (password ≥ 12 chars)
router.post('/admin-users', async (req: Request, res: Response) => {
  try {
    const b = isPlainObject(req.body) ? req.body : {}
    const name = fieldOpt(b, 'name', 100) || 'Super Admin'
    const email = (fieldOpt(b, 'email', 254) || '').toLowerCase()
    const password = typeof b.password === 'string' ? b.password : ''
    if (!EMAIL_PATTERN.test(email)) throw new ValidationError('Enter a valid email address for the new login.')
    if (password.length < 12 || password.length > 200) {
      throw new ValidationError('Password must be between 12 and 200 characters.')
    }

    const masterDb = await connectMasterDatabase()
    const AdminUser = getAdminUserModel(masterDb)
    const existingCount = await AdminUser.countDocuments({ role: 'super_admin' })
    if (existingCount >= MAX_SUPER_ADMIN_LOGINS) {
      res.status(409).json({ error: 'One additional Super Admin login is already in use. The limit is two logins.' })
      return
    }
    if (await AdminUser.exists({ email })) {
      res.status(409).json({ error: 'That email is already used by a Super Admin login.' })
      return
    }

    const created = await new AdminUser({
      id: `admin_${crypto.randomBytes(6).toString('hex')}`,
      name,
      email,
      passwordHash: await bcrypt.hash(password, 12),
      role: 'super_admin',
    }).save()

    await getAuditLogModel(masterDb).create({
      id: `log_${crypto.randomUUID()}`,
      actorId: req.authUser?.userId || 'admin',
      actorName: req.authUser?.email || 'Super Admin',
      actorRole: 'super_admin',
      action: 'SUPER_ADMIN_LOGIN_ADDED',
      category: 'security',
      severity: 'security',
      details: `Added Super Admin login ${email} so one more device can sign in.`,
      ipAddress: req.ip || '',
      userAgent: req.get('user-agent') || '',
    }).catch((err) => console.warn('[Admin] audit login add:', err))

    res.status(201).json({
      success: true,
      login: publicAdminLogin(created),
      maxLogins: MAX_SUPER_ADMIN_LOGINS,
    })
  } catch (err) {
    serverError(res, 'add admin login', err, 'Failed to add Super Admin login')
  }
})

// ─────────────────────────────────────────────────────────
// GET /api/admin/tenants/:slug/staff
// List all staff members for a specific store
// ─────────────────────────────────────────────────────────
router.get('/tenants/:slug/staff', async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ slug: String(req.params.slug).toLowerCase() })

    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' })
      return
    }

    // Return staff without exposing passwordHash
    const staff = tenant.staffMembers.map(({ id, name, email, role, createdAt }) => ({
      id,
      name,
      email,
      role,
      createdAt,
    }))

    res.json({ tenantSlug: tenant.slug, staff })
  } catch (err) {
    serverError(res, 'list staff', err, 'Failed to fetch staff')
  }
})

// ─────────────────────────────────────────────────────────
// POST /api/admin/tenants/:slug/staff
// Create a staff account for a specific store
// Body: { name, email, password, role? }
// ─────────────────────────────────────────────────────────
router.post('/tenants/:slug/staff', async (req: Request, res: Response) => {
  try {
    const b = req.body ?? {}
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 100) : ''
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : ''
    const password = typeof b.password === 'string' ? b.password : ''
    const role = b.role ?? 'staff'

    if (!name || !EMAIL_PATTERN.test(email) || password.length < MIN_PASSWORD || password.length > 200) {
      res.status(400).json({ error: 'name, a valid email, and password (8-200 chars) are required.' })
      return
    }

    if (!['staff', 'manager'].includes(role)) {
      res.status(400).json({ error: 'role must be "staff" or "manager".' })
      return
    }

    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ slug: String(req.params.slug).toLowerCase() })

    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' })
      return
    }

    // Staff log in by email alone, so an address may belong to only one account platform-wide.
    if ((await Tenant.exists({ $or: [{ 'staffMembers.email': email }, { ownerEmail: email }] }))) {
      res.status(409).json({ error: 'This email is already used by another account.' })
      return
    }

    const passwordHash = await bcrypt.hash(password, 12)
    const newStaff = {
      id: `staff_${crypto.randomBytes(6).toString('hex')}`,
      name,
      email,
      passwordHash,
      role,
      createdAt: new Date().toISOString(),
    }

    await Tenant.findOneAndUpdate(
      { slug: tenant.slug },
      { $push: { staffMembers: newStaff } }
    )

    res.status(201).json({
      success: true,
      staff: { id: newStaff.id, name: newStaff.name, email: newStaff.email, role: newStaff.role, createdAt: newStaff.createdAt },
    })
  } catch (err) {
    serverError(res, 'create staff', err, 'Failed to create staff member')
  }
})

// ─────────────────────────────────────────────────────────
// GET /api/admin/tenants/:slug/credentials
// Get store credentials and access summary for a tenant
// ─────────────────────────────────────────────────────────
router.get('/tenants/:slug/credentials', async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const found = await Tenant.findOne({ slug: String(req.params.slug).toLowerCase() })

    if (!found) {
      res.status(404).json({ error: 'Tenant not found.' })
      return
    }
    const tenant = await ensureOwnerLoginKey(Tenant, found)
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined

    res.json({
      id: tenant.id,
      slug: tenant.slug,
      brandName: tenant.brandName,
      ownerName: tenant.ownerName,
      ownerEmail: tenant.ownerEmail,
      ownerPhone: tenant.ownerPhone,
      hasPassword: !!tenant.passwordHash,
      status: tenant.status,
      staffCount: tenant.staffMembers?.length || 0,
      subdomain: `${PLATFORM_ROOT_DOMAIN}/${tenant.slug}`,
      customDomain: tenant.customDomain || null,
      customDomainVerified: Boolean(tenant.customDomainVerified),
      dashboardUrl: `https://app.${PLATFORM_ROOT_DOMAIN}/dashboard/${tenant.slug}`,
      storefrontUrl: `https://${PLATFORM_ROOT_DOMAIN}/${tenant.slug}`,
      ownerLoginRevoked: Boolean(tenant.ownerLoginRevoked),
      ownerLoginUrl: tenant.ownerLoginKey ? ownerLoginUrl(tenant.ownerLoginKey, publicAppUrl(origin)) : null,
    })
  } catch (err) {
    serverError(res, 'credentials', err, 'Failed to fetch credentials')
  }
})

// ─────────────────────────────────────────────────────────
// POST /api/admin/tenants/:slug/owner-login
// Rotate, revoke, or restore the dedicated store-owner login link.
// Body: { action: 'rotate' | 'revoke' | 'restore' }
// Saving other store details never changes this link.
// ─────────────────────────────────────────────────────────
router.post('/tenants/:slug/owner-login', async (req: Request, res: Response) => {
  try {
    const action = fieldReq(req.body ?? {}, 'action', 20)
    if (action !== 'rotate' && action !== 'revoke' && action !== 'restore') {
      res.status(400).json({ error: "action must be 'rotate', 'revoke', or 'restore'." })
      return
    }
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const currentSlug = String(req.params.slug).toLowerCase()
    const found = await Tenant.findOne({ slug: currentSlug })
    if (!found) {
      res.status(404).json({ error: 'Tenant not found.' })
      return
    }
    const tenant = await ensureOwnerLoginKey(Tenant, found)
    if (action === 'rotate') {
      tenant.ownerLoginKey = newOwnerLoginKey()
      tenant.ownerLoginRevoked = false
    } else if (action === 'revoke') {
      tenant.ownerLoginRevoked = true
    } else {
      tenant.ownerLoginRevoked = false
    }
    await tenant.save()
    if (action === 'revoke') {
      await getRefreshTokenModel(masterDb).deleteMany({ tenantSlug: currentSlug })
    }
    await getAuditLogModel(masterDb).create({
      id: `log_${crypto.randomUUID()}`,
      actorId: req.authUser?.userId || 'admin',
      actorName: req.authUser?.email || 'Super Admin',
      actorRole: 'super_admin',
      tenantSlug: tenant.slug,
      tenantName: tenant.brandName,
      action: action === 'rotate' ? 'OWNER_LOGIN_URL_ROTATED' : action === 'revoke' ? 'OWNER_LOGIN_URL_REVOKED' : 'OWNER_LOGIN_URL_RESTORED',
      category: 'security',
      severity: action === 'revoke' ? 'warning' : 'info',
      details:
        action === 'rotate'
          ? `Store owner login URL replaced for ${tenant.brandName}. The previous link no longer works.`
          : action === 'revoke'
            ? `Store owner login URL revoked for ${tenant.brandName}.`
            : `Store owner login URL restored for ${tenant.brandName}.`,
      ipAddress: req.ip || '',
      userAgent: req.get('user-agent') || '',
    })
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
    res.json({
      success: true,
      ownerLoginRevoked: Boolean(tenant.ownerLoginRevoked),
      ownerLoginUrl: tenant.ownerLoginKey ? ownerLoginUrl(tenant.ownerLoginKey, publicAppUrl(origin)) : null,
    })
  } catch (err) {
    serverError(res, 'owner login link', err, 'Failed to update the store owner login URL')
  }
})

// ─────────────────────────────────────────────────────────
// POST /api/admin/tenants/:slug/welcome-email
// Re-send approval access email (workspace URL, admin email, application-password note, support).
// Does not rotate the owner password.
// ─────────────────────────────────────────────────────────
router.post('/tenants/:slug/welcome-email', async (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase()
    if (!SLUG_PATTERN.test(slug)) {
      res.status(400).json({ error: 'Invalid store address.' })
      return
    }
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ slug })
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' })
      return
    }
    if (tenant.status !== 'active') {
      res.status(409).json({ error: 'Welcome email can only be sent for active stores.' })
      return
    }

    const appBase = publicAppUrl(typeof req.headers.origin === 'string' ? req.headers.origin : undefined)
    const withLoginKey = await ensureOwnerLoginKey(Tenant, tenant)
    const passwordLink = await issueOwnerPasswordLink(masterDb, slug, appBase, 7 * 24 * 60 * 60 * 1000)
    const ownerKey = withLoginKey?.ownerLoginKey || tenant.ownerLoginKey
    const accessLinks: WelcomeAccessLinks = {
      storefrontUrl: `https://${PLATFORM_ROOT_DOMAIN}/${slug}`,
      dashboardUrl: `https://app.${PLATFORM_ROOT_DOMAIN}/dashboard/${slug}`,
      ownerLoginUrl: ownerKey
        ? ownerLoginUrl(ownerKey, appBase)
        : `https://app.${PLATFORM_ROOT_DOMAIN}/dashboard/${slug}`,
      passwordLink,
    }

    const plan = PLAN_CATALOG[normalizePlanId(tenant.plan)]
    const mailResult = await sendEmailDetailed({
      to: tenant.ownerEmail,
      subject: `${tenant.brandName} — your Orvexa Cloud access details`,
      idempotencyKey: `welcome-${slug}-${Date.now()}`,
      text: buildWelcomeCredentialsText({
        ownerName: tenant.ownerName,
        brandName: tenant.brandName,
        ownerEmail: tenant.ownerEmail,
        slug,
        planLabel: plan.label,
        accessLinks,
        reference: tenant.id,
      }),
    })
    const welcomeEmailSent = mailResult.ok

    await getAuditLogModel(masterDb).create({
      id: `log_${crypto.randomUUID()}`,
      actorId: req.authUser!.userId,
      actorName: req.authUser!.email,
      actorRole: 'super_admin',
      tenantSlug: slug,
      tenantName: tenant.brandName,
      action: 'WELCOME_EMAIL_SENT',
      category: 'provisioning',
      severity: welcomeEmailSent ? 'info' : 'warning',
      details: welcomeEmailSent
        ? `Welcome credentials email sent to ${tenant.ownerEmail} for ${tenant.brandName}.`
        : `Welcome credentials email was not sent (${mailResult.reason || 'unknown'}${mailResult.detail ? `: ${mailResult.detail}` : ''}) for ${tenant.brandName}.`,
      ipAddress: req.ip || '',
      userAgent: req.get('user-agent') || '',
    })

    res.json({
      success: true,
      welcomeEmailSent,
      ownerEmail: tenant.ownerEmail,
      supportEmail: supportContactEmail(),
      workspaceUrl: accessLinks.dashboardUrl,
      mailReason: mailResult.reason || null,
      mailDetail: mailResult.detail || null,
      mailStatus: mailConfigStatus(),
      message: welcomeEmailSent
        ? `Welcome email sent to ${tenant.ownerEmail}.`
        : mailFailUserMessage(mailResult),
    })
  } catch (err) {
    serverError(res, 'welcome email', err, 'Failed to send welcome email')
  }
})

// ─────────────────────────────────────────────────────────
// PUT /api/admin/tenants/:slug/credentials
// Super admin update store owner credentials (email, name, password, slug)
// Body: { ownerEmail?, ownerName?, ownerPhone?, newPassword?, newSlug? }
// ─────────────────────────────────────────────────────────
router.put('/tenants/:slug/credentials', async (req: Request, res: Response) => {
  try {
    const b = req.body ?? {}
    const ownerEmail = fieldOpt(b, 'ownerEmail', 254)?.toLowerCase()
    const ownerName = fieldOpt(b, 'ownerName', 100)
    const ownerPhone = fieldOpt(b, 'ownerPhone', 20)
    const newPassword = b.newPassword
    const newSlug = fieldOpt(b, 'newSlug', 60)?.toLowerCase()
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const currentSlug = String(req.params.slug).toLowerCase()

    const tenant = await Tenant.findOne({ slug: currentSlug })
    if (!tenant) {
      res.status(404).json({ error: 'Tenant not found.' })
      return
    }

    // The store database is named after the slug, so renaming would orphan all products and orders.
    if (newSlug && newSlug !== currentSlug) {
      res.status(400).json({ error: 'The store address cannot be changed after provisioning. Add a custom domain instead.' })
      return
    }

    const updates: Record<string, unknown> = {}

    if (ownerEmail) {
      if (!EMAIL_PATTERN.test(ownerEmail)) {
        res.status(400).json({ error: 'ownerEmail is not a valid email address.' })
        return
      }
      if (ownerEmail !== tenant.ownerEmail && (await Tenant.exists({ $or: [{ ownerEmail }, { 'staffMembers.email': ownerEmail }] }))) {
        res.status(409).json({ error: 'This email is already used by another account.' })
        return
      }
      updates.ownerEmail = ownerEmail
    }
    if (ownerName) updates.ownerName = ownerName
    if (ownerPhone !== undefined) updates.ownerPhone = ownerPhone
    if (newPassword !== undefined && newPassword !== '') {
      if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD || newPassword.length > 200) {
        res.status(400).json({ error: `Password must be ${MIN_PASSWORD}-200 characters.` })
        return
      }
      updates.passwordHash = await bcrypt.hash(newPassword, 12)
      updates.passwordResetPending = false
      updates.passwordChangedAt = new Date()
    }

    const updated = await Tenant.findOneAndUpdate({ slug: currentSlug }, { $set: updates }, { new: true })
    if (updates.passwordHash || updates.ownerEmail) {
      await getRefreshTokenModel(masterDb).deleteMany({ userId: `usr_${currentSlug}` })
    }

    res.json({
      success: true,
      message: `Authentication credentials updated for "${updated?.brandName}".`,
      tenant: {
        id: updated?.id,
        slug: updated?.slug,
        brandName: updated?.brandName,
        ownerName: updated?.ownerName,
        ownerEmail: updated?.ownerEmail,
        ownerPhone: updated?.ownerPhone,
      },
    })
  } catch (err) {
    serverError(res, 'update credentials', err, 'Failed to update credentials')
  }
})

// ─────────────────────────────────────────────────────────
// POST /api/admin/tenants/:slug/trigger-password-reset
// Super admin initiates password reset for store owner:
// 1. Immediately invalidates old password
// 2. Revokes existing active refresh tokens
// 3. Generates cryptographically secure reset token (60 min expiry)
// 4. Dispatches reset link
// ─────────────────────────────────────────────────────────
router.post('/tenants/:slug/trigger-password-reset', async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const RefreshToken = getRefreshTokenModel(masterDb)
    const currentSlug = String(req.params.slug).toLowerCase()

    const tenant = await Tenant.findOne({ slug: currentSlug })
    if (!tenant) {
      res.status(404).json({ error: 'Tenant store not found.' })
      return
    }

    // 1. Generate secure reset token
    const rawToken = crypto.randomBytes(32).toString('hex')
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')

    // 2. Invalidate old password immediately so old password can NEVER log in
    const revokedHash = `$2a$12$REVOKED_RESET_${crypto.randomBytes(16).toString('hex')}`
    await Tenant.findOneAndUpdate(
      { slug: currentSlug },
      {
        $set: {
          passwordHash: revokedHash,
          passwordResetPending: true,
          passwordResetRequestedAt: new Date().toISOString(),
          passwordChangedAt: new Date(),
        },
      }
    )

    // 3. Purge all existing sessions and pending reset tokens for this tenant
    await RefreshToken.deleteMany({
      $or: [
        { userId: `reset_${currentSlug}` },
        { userId: `usr_${currentSlug}` },
        { tenantSlug: currentSlug },
      ],
    })

    // 4. Save new hashed reset token (valid for 60 minutes)
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
    await new RefreshToken({
      tokenHash,
      userId: `reset_${currentSlug}`,
      role: 'seller',
      tenantSlug: currentSlug,
      expiresAt,
    }).save()

    // The link is returned to the (already all-powerful) super admin for manual handover and
    // emailed to the owner. It is never written to logs.
    const resetUrl = `${publicAppUrl(req.headers.origin)}/?reset_token=${rawToken}&slug=${currentSlug}`
    const emailed = await sendEmail({
      to: tenant.ownerEmail,
      subject: `Set a new password for ${tenant.brandName}`,
      text: [
        `Hi ${tenant.ownerName || 'there'},`,
        '',
        'An Orvexa Cloud administrator reset the password for your store. Choose a new one within 60 minutes:',
        resetUrl,
        '',
        'The Orvexa Cloud team',
      ].join('\n'),
    })

    res.json({
      success: true,
      message: emailed
        ? `Password reset email sent to ${tenant.ownerEmail}. The previous password no longer works.`
        : 'The previous password no longer works. The reset email could not be sent; share the link below securely.',
      emailed,
      ownerEmail: tenant.ownerEmail,
      brandName: tenant.brandName,
      resetToken: rawToken,
      resetUrl,
      expiresAt: expiresAt.toISOString(),
    })
  } catch (err) {
    serverError(res, 'trigger reset', err, 'Failed to trigger password reset')
  }
})


// ─────────────────────────────────────────────────────────
// DELETE /api/admin/tenants/:slug/staff/:staffId
// Remove a staff member from a store
// ─────────────────────────────────────────────────────────
router.delete('/tenants/:slug/staff/:staffId', async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const result = await Tenant.findOneAndUpdate(
      { slug: String(req.params.slug).toLowerCase() },
      { $pull: { staffMembers: { id: String(req.params.staffId) } } },
      { new: true }
    )

    if (!result) {
      res.status(404).json({ error: 'Tenant not found.' })
      return
    }
    await getRefreshTokenModel(masterDb).deleteMany({ userId: String(req.params.staffId), tenantSlug: result.slug })

    res.json({ success: true, message: 'Staff member removed.' })
  } catch (err) {
    serverError(res, 'remove staff', err, 'Failed to remove staff member')
  }
})

// ─────────────────────────────────────────────────────────
// GET /api/admin/audit-logs
// Get platform and store audit logs with filtering
// Query: { tenantSlug?, category?, severity?, search?, limit?, page? }
// ─────────────────────────────────────────────────────────
router.get('/audit-logs', async (req: Request, res: Response) => {
  try {
    const tenantSlug = queryString(req.query.tenantSlug)
    const category = queryString(req.query.category)
    const severity = queryString(req.query.severity)
    const search = queryString(req.query.search)?.trim().slice(0, 100)
    const masterDb = await connectMasterDatabase()
    const AuditLog = getAuditLogModel(masterDb)

    const query: Record<string, unknown> = {}

    if (tenantSlug && tenantSlug !== 'all') query.tenantSlug = tenantSlug.toLowerCase()
    if (category && category !== 'all') query.category = category
    if (severity && severity !== 'all') query.severity = severity
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' }
      query.$or = [{ action: rx }, { details: rx }, { actorName: rx }, { tenantSlug: rx }]
    }

    const { limit: pageSize, page, skip } = pagination(req.query, 50, 100)

    const [logs, total] = await Promise.all([
      AuditLog.find(query).sort({ timestamp: -1, createdAt: -1 }).skip(skip).limit(pageSize),
      AuditLog.countDocuments(query),
    ])

    res.json({ logs, total, page, limit: pageSize, pages: Math.ceil(total / pageSize) })
  } catch (err) {
    serverError(res, 'list audit logs', err, 'Failed to fetch audit logs')
  }
})

// ─────────────────────────────────────────────────────────
// POST /api/admin/audit-logs
// Create a new audit log record
// ─────────────────────────────────────────────────────────
router.post('/audit-logs', async (req: Request, res: Response) => {
  try {
    const b = req.body ?? {}
    const user = req.authUser
    const masterDb = await connectMasterDatabase()
    const AuditLog = getAuditLogModel(masterDb)

    // Signed-in callers are recorded as themselves and can only log against their own store.
    // Anonymous entries are kept but flagged, and can never claim an admin or merchant identity.
    const verified = Boolean(user)
    const tenantSlug = user?.role === 'super_admin' ? fieldOpt(b, 'tenantSlug', 60)?.toLowerCase() || '' : user?.tenantSlug || ''
    const severity = ['info', 'warning', 'security', 'critical'].includes(b.severity) ? b.severity : 'info'
    const category = ['auth', 'security', 'products', 'orders', 'branding', 'billing', 'provisioning', 'database', 'settings'].includes(b.category)
      ? b.category
      : 'settings'

    const newLog = new AuditLog({
      id: `audit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(),
      actorId: user?.userId || 'anonymous',
      actorName: verified ? user!.email : 'Unverified client',
      actorRole: user?.role || 'system',
      tenantSlug,
      tenantName: verified ? fieldOpt(b, 'tenantName', 100) || '' : '',
      action: fieldReq(b, 'action', 100),
      category,
      severity: verified ? severity : 'info',
      details: fieldReq(b, 'details', 2000),
      ipAddress: req.ip || '',
      userAgent: (req.get('User-Agent') || '').slice(0, 300),
      metadata: { verified },
    })

    await newLog.save()
    res.status(201).json({ success: true, id: newLog.id })
  } catch (err) {
    serverError(res, 'record audit log', err, 'Failed to record audit log')
  }
})

// ─────────────────────────────────────────────────────────
// Mail delivery status + test (Resend)
// ─────────────────────────────────────────────────────────
router.get('/mail-status', requireAdmin, async (_req: Request, res: Response) => {
  try {
    const status = mailConfigStatus()
    res.json({
      ...status,
      decisionEmail: status.configured ? 'on' : 'off',
      setup: {
        renderService: 'orvexa-api-nskw (or your Render web service)',
        steps: [
          'Create/open https://resend.com → API Keys → create key',
          'In Resend → Domains, verify mail.orvexacloud.in (or your sending domain)',
          'Render → Environment: set RESEND_API_KEY = re_…',
          'Render → Environment: set MAIL_FROM = Orvexa Cloud <hello@mail.orvexacloud.in> (must match verified domain)',
          'Optional: PLATFORM_SUPPORT_EMAIL = sales@orvexatech.in',
          'Save env vars and restart/redeploy the API service',
          'Use “Send test email” below, then retry Welcome email',
        ],
      },
    })
  } catch (err) {
    serverError(res, 'mail status', err, 'Failed to load mail status')
  }
})

router.post('/mail-test', requireAdmin, async (req: Request, res: Response) => {
  try {
    const to =
      optString(req.body?.to, 'to', 254)?.toLowerCase() ||
      String(req.authUser?.email || '').trim().toLowerCase()
    if (!to || !EMAIL_PATTERN.test(to)) {
      throw new ValidationError('Provide a valid to email, or sign in with an admin email.')
    }
    const result = await sendEmailDetailed({
      to,
      subject: 'Orvexa Cloud — mail delivery test',
      idempotencyKey: `mail-test-${to}-${Date.now()}`,
      text: [
        'This is a test email from Orvexa Cloud Super Admin.',
        '',
        `If you received this, RESEND_API_KEY and MAIL_FROM are working.`,
        `From: ${mailConfigStatus().mailFrom || '(unset)'}`,
        `Support: ${supportContactEmail()}`,
        '',
        'The Orvexa Cloud team',
      ].join('\n'),
    })
    res.json({
      ok: result.ok,
      to,
      reason: result.reason || null,
      detail: result.detail || null,
      httpStatus: result.httpStatus || null,
      mailStatus: mailConfigStatus(),
      message: result.ok
        ? `Test email sent to ${to}.`
        : mailFailUserMessage(result).replace(/^Welcome email was not sent/, 'Test email was not sent'),
    })
  } catch (err) {
    serverError(res, 'mail test', err, 'Failed to send test email')
  }
})

// ─────────────────────────────────────────────────────────
// Platform Razorpay keys (applicant / tenant subscription billing)
// ─────────────────────────────────────────────────────────
router.get('/platform-payments', requireAdmin, async (_req: Request, res: Response) => {
  try {
    const cfg = await getPlatformPaymentConfig()
    res.json({
      razorpayKeyId: cfg.razorpayKeyId,
      razorpayKeySecretMasked: maskSecret(cfg.razorpayKeySecret),
      hasSecret: Boolean(cfg.razorpayKeySecret),
      upiVpa: cfg.upiVpa,
      source: cfg.source,
      mode: cfg.razorpayKeyId.startsWith('rzp_live') ? 'live' : 'test',
    })
  } catch (err) {
    serverError(res, 'get platform payments', err, 'Failed to load payment settings')
  }
})

router.put('/platform-payments', requireAdmin, async (req: Request, res: Response) => {
  try {
    const keyId = fieldOpt(req.body, 'razorpayKeyId', 80)
    const secret = fieldOpt(req.body, 'razorpayKeySecret', 120)
    const upiVpa = fieldOpt(req.body, 'upiVpa', 120)
    if (keyId !== undefined && keyId && !keyId.startsWith('rzp_')) {
      throw new ValidationError('Razorpay key id must start with rzp_test_ or rzp_live_.')
    }
    const cfg = await savePlatformPaymentConfig(
      {
        ...(keyId !== undefined ? { razorpayKeyId: keyId } : {}),
        // Empty secret string means “keep existing”.
        ...(secret ? { razorpayKeySecret: secret } : {}),
        ...(upiVpa !== undefined ? { upiVpa } : {}),
      },
      req.authUser?.email || req.authUser?.userId || 'admin',
    )
    res.json({
      success: true,
      razorpayKeyId: cfg.razorpayKeyId,
      razorpayKeySecretMasked: maskSecret(cfg.razorpayKeySecret),
      hasSecret: Boolean(cfg.razorpayKeySecret),
      upiVpa: cfg.upiVpa,
      source: cfg.source,
      mode: cfg.razorpayKeyId.startsWith('rzp_live') ? 'live' : 'test',
    })
  } catch (err) {
    serverError(res, 'save platform payments', err, 'Failed to save payment settings')
  }
})

export default router
