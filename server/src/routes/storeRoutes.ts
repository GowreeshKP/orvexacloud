import { Router, type Request, type Response, type NextFunction } from 'express'
import rateLimit from 'express-rate-limit'
import { tenantResolver } from '../middleware/tenantResolver.js'
import { requireSeller, requireStaff, requireTenantAccess } from '../middleware/authMiddleware.js'
import { closeTenantConnection, getTenantConnection, connectMasterDatabase } from '../config/db.js'
import { getTenantModel } from '../models/master/Tenant.js'
import { getRefreshTokenModel } from '../models/master/RefreshToken.js'
import { getAuditLogModel } from '../models/master/AuditLog.js'
import { CACHE_TTL_MS, cacheDelete, cacheGet, cacheSet } from '../lib/ttlCache.js'
import { collectDataImages, mediaHash, parseDataUrl, rewriteDataImages } from '../lib/media.js'
import type { IOrderItem } from '../models/tenant/Order.js'
import { PLAN_CATALOG, PLATFORM_ROOT_DOMAIN, normalizePlanId, planAllowsStorefrontStudio, planUsesHandBuiltSite } from '../config/plans.js'
import {
  attachHandbuiltProductIds,
  decrementHandbuiltStock,
  handbuiltStockPayload,
  isLiveHandbuiltTenant,
  reconcileHandbuiltOrders,
  restoreHandbuiltStock,
  syncHandbuiltCatalog,
} from '../services/handbuiltCatalog.js'
import {
  createRazorpayOrder,
  createRazorpayOrderWithKeys,
  getPlatformPaymentConfig,
  verifyRazorpaySignature,
  verifyRazorpaySignatureWithSecret,
} from '../services/platformPayments.js'
import { trackCourierShipment } from '../services/courierTracking.js'
import {
  applyTenantSubscriptionPayment,
  billingSummary,
  pricedSubscriptionForTenant,
  subscriptionNeedsPayment,
  syncSubscriptionStatuses,
} from '../services/tenantSubscriptions.js'
import { STORE_EVENT_TYPES } from '../models/tenant/StoreEvent.js'
import { domainPointsAtPlatform, hostLookupKeys, isValidPublicHostname, normalizeHostname, platformCnameTarget } from '../lib/hosts.js'
import {
  ValidationError,
  EMAIL_PATTERN,
  escapeRegex,
  isPlainObject,
  normalizePhone,
  optBoolean,
  optImageUrl,
  optNumber,
  optString,
  optStringArray,
  pagination,
  queryString,
  reqNumber,
  reqString,
} from '../lib/validate.js'
import bcrypt from 'bcryptjs'
import crypto from 'crypto'

const router = Router({ mergeParams: true })

// Apply dynamic tenant database resolver to all routes
router.use(tenantResolver)

/** Store staff (or owner) of the resolved tenant. */
const staffOfTenant = [requireStaff, requireTenantAccess]
/** Store owner of the resolved tenant (or super admin). */
const ownerOfTenant = [requireSeller, requireTenantAccess]

const checkoutLimiter = rateLimit({
  skip: () => process.env.DISABLE_RATE_LIMITS === 'true' && process.env.NODE_ENV !== 'production',
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a minute and try again.' },
})

function sendError(res: Response, err: unknown, fallback: string, context: string): void {
  if (err instanceof ValidationError) {
    res.status(400).json({ error: err.message })
    return
  }
  if ((err as any)?.name === 'ValidationError' || (err as any)?.name === 'CastError') {
    res.status(400).json({ error: 'Some of the submitted values are invalid.' })
    return
  }
  console.error(`[Store API] ${context}:`, err)
  const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  res.status(500).json({
    error: fallback,
    ...(detail && detail !== fallback ? { detail: detail.slice(0, 240) } : {}),
  })
}

// ====================================================================
// 1. PRODUCTS (Stored in tenant's isolated MongoDB)
// ====================================================================

const PRODUCT_SORTS: Record<string, Record<string, 1 | -1>> = {
  default: { id: 1 },
  newest: { createdAt: -1 },
  price_asc: { price: 1 },
  price_desc: { price: -1 },
  name: { name: 1 },
}

// GET products — public catalog. Supports ?category, ?search, ?inStock=true, ?sort, ?limit, ?page.
router.get('/products', async (req: Request, res: Response) => {
  try {
    const category = queryString(req.query.category)
    const search = queryString(req.query.search)?.trim()
    const filter: Record<string, unknown> = {}

    if (category && category !== 'all') filter.category = category
    if (req.query.inStock === 'true') filter.stockCount = { $gt: 0 }
    if (search) {
      const pattern = { $regex: escapeRegex(search), $options: 'i' }
      filter.$or = [{ name: pattern }, { category: pattern }, { fabricTech: pattern }]
    }

    const { limit, skip } = pagination(req.query, 200, 500)
    const sort = PRODUCT_SORTS[queryString(req.query.sort) || 'default'] || PRODUCT_SORTS.default
    const lite = queryString(req.query.lite) === '1'
    const cacheKey = `catalog:${req.tenant!.slug}:products:${lite ? 'lite' : 'full'}:${category || ''}:${search || ''}:${req.query.inStock || ''}:${queryString(req.query.sort) || ''}:${limit}:${skip}`
    if (lite) {
      const cached = cacheGet<{ products: unknown[]; total: number }>(cacheKey)
      if (cached) {
        res.setHeader('X-Total-Count', String(cached.total))
        res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
        res.setHeader('X-Cache', 'HIT')
        res.json(cached.products)
        return
      }
    }
    if (isLiveHandbuiltTenant(req.tenant!)) {
      await syncHandbuiltCatalog(req.tenant!, req.tenantDb!.Product)
      await reconcileHandbuiltOrders(req.tenantDb!.Product, req.tenantDb!.Order)
    }
    const [products, total] = await Promise.all([
      req.tenantDb!.Product.find(filter).sort(sort).skip(skip).limit(limit).lean(),
      req.tenantDb!.Product.countDocuments(filter),
    ])
    const payload = lite ? rewriteDataImages(products, req, req.tenant!.slug) : products
    if (lite) cacheSet(cacheKey, { products: payload, total }, CACHE_TTL_MS.catalog)
    res.setHeader('X-Total-Count', String(total))
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
    res.setHeader('X-Cache', lite ? 'MISS' : 'BYPASS')
    res.json(payload)
  } catch (err) {
    sendError(res, err, 'Failed to fetch products', 'list products')
  }
})

function parseProductId(raw: unknown): number {
  const id = Number(raw)
  if (!Number.isInteger(id) || id < 1) throw new ValidationError('Invalid product id.')
  return id
}

// GET live stock for a connected hand-built site. Public, and limited to site slugs.
router.get('/handbuilt-stock', async (req: Request, res: Response) => {
  try {
    if (!isLiveHandbuiltTenant(req.tenant!)) {
      res.status(404).json({ error: 'This store does not publish hand-built site stock.' })
      return
    }
    await syncHandbuiltCatalog(req.tenant!, req.tenantDb!.Product)
    await reconcileHandbuiltOrders(req.tenantDb!.Product, req.tenantDb!.Order)
    res.setHeader('Cache-Control', 'no-store')
    res.json(await handbuiltStockPayload(req.tenantDb!.Product))
  } catch (err) {
    sendError(res, err, 'Failed to load hand-built site stock', 'handbuilt stock')
  }
})

// GET single product
router.get('/products/:id', async (req: Request, res: Response) => {
  try {
    const product = await req.tenantDb!.Product.findOne({ id: parseProductId(req.params.id) }).lean()
    if (!product) {
      res.status(404).json({ error: 'Product not found' })
      return
    }
    const lite = queryString(req.query.lite) === '1'
    res.json(lite ? rewriteDataImages(product, req, req.tenant!.slug) : product)
  } catch (err) {
    sendError(res, err, 'Failed to fetch product', 'get product')
  }
})

/** Whitelists and validates merchant-editable product fields. `partial` allows updates of a subset. */
function productFields(body: unknown, partial: boolean): Record<string, unknown> {
  if (!isPlainObject(body)) throw new ValidationError('Request body must be a JSON object.')
  const out: Record<string, unknown> = {}
  const set = (key: string, value: unknown) => {
    if (value !== undefined) out[key] = value
  }

  set('name', partial ? optString(body.name, 'name', 200) : reqString(body.name, 'name', 200))
  set('category', partial ? optString(body.category, 'category', 100) : reqString(body.category, 'category', 100))
  const price = partial
    ? optNumber(body.price, 'price', { min: 0.01, max: 10_000_000 })
    : reqNumber(body.price, 'price', { min: 0.01, max: 10_000_000 })
  set('price', price)
  set('mrp', optNumber(body.mrp ?? body.originalPrice, 'mrp', { min: 0, max: 10_000_000 }))
  set('stockCount', optNumber(body.stockCount, 'stockCount', { min: 0, max: 1_000_000, integer: true }))
  set('imgMain', partial ? optImageUrl(body.imgMain, 'imgMain') : optImageUrl(body.imgMain, 'imgMain') ?? '')
  if (body.images !== undefined) {
    if (!Array.isArray(body.images) || body.images.length > 12) throw new ValidationError('images must be a list of at most 12 images.')
    set('images', body.images.map((img, i) => optImageUrl(img, `images[${i}]`) || '').filter(Boolean))
  }
  for (const key of ['sculptLevel', 'fabricTech', 'compression', 'badge'] as const) set(key, optString(body[key], key, 100))
  set('fabricDesc', optString(body.fabricDesc, 'fabricDesc', 2000))
  set('desc', optString(body.desc, 'desc', 5000))
  set('fitInfo', optString(body.fitInfo, 'fitInfo', 2000))
  set('details', optStringArray(body.details, 'details', 30, 500))
  set('sizes', optStringArray(body.sizes, 'sizes', 30, 30))
  set('isFeatured', optBoolean(body.isFeatured, 'isFeatured'))
  if (body.colors !== undefined) {
    if (!Array.isArray(body.colors) || body.colors.length > 30) throw new ValidationError('colors must be a list of at most 30 colours.')
    set(
      'colors',
      body.colors.map((c, i) => {
        if (!isPlainObject(c)) throw new ValidationError(`colors[${i}] must have a name and hex value.`)
        const hex = reqString(c.hex, `colors[${i}].hex`, 9)
        if (!/^#[0-9a-fA-F]{3,8}$/.test(hex)) throw new ValidationError(`colors[${i}].hex must be a hex colour like #AABBCC.`)
        return { name: reqString(c.name, `colors[${i}].name`, 50), hex }
      })
    )
  }
  if (price !== undefined) out.priceFormatted = `₹${price.toLocaleString('en-IN')}`
  if (partial && Object.keys(out).length === 0) throw new ValidationError('No editable product fields were provided.')
  return out
}

// POST create new product — store owner only
router.post('/products', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    if (isLiveHandbuiltTenant(req.tenant!)) {
      res.status(403).json({ error: 'This store sells the products on its connected site. Update stock here instead of adding a new product.' })
      return
    }
    const Product = req.tenantDb!.Product
    const fields = productFields(req.body, false)
    const plan = PLAN_CATALOG[normalizePlanId(req.tenant!.plan)]
    if (plan.maxProducts !== null && (await Product.countDocuments()) >= plan.maxProducts) {
      res.status(403).json({
        error: `The ${plan.label} plan includes up to ${plan.maxProducts} products. Upgrade to Growth Pro for unlimited products.`,
        upgradeRequired: true,
      })
      return
    }
    // Ids are per-store sequence numbers; retry if two creates race for the same id.
    for (let attempt = 0; attempt < 5; attempt++) {
      const highest = await Product.findOne().sort({ id: -1 }).select('id')
      try {
        const saved = await new Product({ ...fields, id: (highest?.id || 0) + 1 }).save()
        cacheDelete(`catalog:${req.tenant!.slug}:`)
        cacheDelete(`media:${req.tenant!.slug}:`)
        res.status(201).json(saved)
        return
      } catch (err: any) {
        if (err?.code !== 11000) throw err
      }
    }
    res.status(503).json({ error: 'Could not allocate a product id. Please retry.' })
  } catch (err) {
    sendError(res, err, 'Failed to create product', 'create product')
  }
})

// PUT update product — store owner only
router.put('/products/:id', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    if (isLiveHandbuiltTenant(req.tenant!)) {
      const current = await req.tenantDb!.Product.findOne({ id: parseProductId(req.params.id) })
      if (!current) {
        res.status(404).json({ error: 'Product not found' })
        return
      }
      if (current.siteKind === 'bundle') {
        res.status(403).json({ error: 'Bundle stock follows the spices inside it. Update those spice stocks instead.' })
        return
      }
      const stockCount = optNumber(isPlainObject(req.body) ? req.body.stockCount : undefined, 'stockCount', { min: 0, max: 1_000_000, integer: true })
      if (stockCount === undefined) {
        res.status(400).json({ error: 'Enter the stock quantity for this site product.' })
        return
      }
      current.stockCount = stockCount
      await current.save()
      await syncHandbuiltCatalog(req.tenant!, req.tenantDb!.Product)
      await handbuiltStockPayload(req.tenantDb!.Product)
      cacheDelete(`catalog:${req.tenant!.slug}:`)
      cacheDelete(`media:${req.tenant!.slug}:`)
      res.json(await req.tenantDb!.Product.findOne({ id: current.id }).lean())
      return
    }
    const updated = await req.tenantDb!.Product.findOneAndUpdate(
      { id: parseProductId(req.params.id) },
      { $set: productFields(req.body, true) },
      { new: true, runValidators: true }
    )
    if (!updated) {
      res.status(404).json({ error: 'Product not found' })
      return
    }
    cacheDelete(`catalog:${req.tenant!.slug}:`)
    cacheDelete(`media:${req.tenant!.slug}:`)
    res.json(updated)
  } catch (err) {
    sendError(res, err, 'Failed to update product', 'update product')
  }
})

// DELETE product — store owner only. Existing orders keep their own snapshot of the item.
router.delete('/products/:id', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    if (isLiveHandbuiltTenant(req.tenant!)) {
      res.status(403).json({ error: 'Products on the connected site stay in this catalog. Set stock to 0 to mark one sold out.' })
      return
    }
    const deleted = await req.tenantDb!.Product.findOneAndDelete({ id: parseProductId(req.params.id) })
    if (!deleted) {
      res.status(404).json({ error: 'Product not found' })
      return
    }
    cacheDelete(`catalog:${req.tenant!.slug}:`)
    cacheDelete(`media:${req.tenant!.slug}:`)
    res.json({ success: true, message: 'Product deleted from store database' })
  } catch (err) {
    sendError(res, err, 'Failed to delete product', 'delete product')
  }
})

// ====================================================================
// 2. STOREFRONT THEME & HOMEPAGE PICTURE CUSTOMIZER
// ====================================================================

router.get('/theme', async (req: Request, res: Response) => {
  try {
    const lite = queryString(req.query.lite) === '1'
    const cacheKey = `catalog:${req.tenant!.slug}:theme:${lite ? 'lite' : 'full'}`
    if (lite) {
      const cached = cacheGet<unknown>(cacheKey)
      if (cached) {
        res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
        res.setHeader('X-Cache', 'HIT')
        res.json(cached)
        return
      }
    }
    const themeDoc = await req.tenantDb!.ThemeConfig.findOne().lean()
    const raw = themeDoc || req.tenant!.theme
    const payload = lite ? rewriteDataImages(raw, req, req.tenant!.slug) : raw
    if (lite) cacheSet(cacheKey, payload, CACHE_TTL_MS.catalog)
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
    res.setHeader('X-Cache', lite ? 'MISS' : 'BYPASS')
    res.json(payload)
  } catch (err) {
    sendError(res, err, 'Failed to fetch theme', 'get theme')
  }
})

/** Public decoded catalog/theme images. JSON payloads stay small; browsers cache the bytes. */
router.get('/media/:hash', async (req: Request, res: Response) => {
  try {
    const hash = String(req.params.hash || '')
    if (!/^[a-f0-9]{24}$/.test(hash)) {
      res.status(400).json({ error: 'Invalid media id.' })
      return
    }
    const slug = req.tenant!.slug
    const cacheKey = `media:${slug}:${hash}`
    const cached = cacheGet<{ mime: string; buffer: Buffer }>(cacheKey)
    const send = (mime: string, buffer: Buffer) => {
      res.setHeader('Content-Type', mime)
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800')
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
      res.send(buffer)
    }
    if (cached) {
      send(cached.mime, cached.buffer)
      return
    }

    const [products, themeDoc, orders] = await Promise.all([
      req.tenantDb!.Product.find().select('imgMain images').lean(),
      req.tenantDb!.ThemeConfig.findOne().lean(),
      req.tenantDb!.Order.find().select('items.image').limit(200).lean(),
    ])
    const found = collectDataImages(products)
    collectDataImages(themeDoc, found)
    collectDataImages(req.tenant!.theme, found)
    collectDataImages(orders, found)
    const dataUrl = found.get(hash)
    const parsed = dataUrl ? parseDataUrl(dataUrl) : null
    if (!parsed) {
      res.status(404).json({ error: 'Media not found.' })
      return
    }
    cacheSet(cacheKey, parsed, CACHE_TTL_MS.media)
    send(parsed.mime, parsed.buffer)
  } catch (err) {
    sendError(res, err, 'Failed to load media', 'media')
  }
})

const THEME_COLOR_KEYS = ['primaryColor', 'accentColor', 'backgroundColor'] as const
const THEME_TEXT_KEYS = [
  'fontDisplay',
  'fontSans',
  'heroHeadline',
  'heroSubhead',
  'heroCtaText',
  'secondaryCtaText',
  'discountCode',
  'tagline',
  'aboutStory',
] as const
const THEME_FLAG_KEYS = ['enableAnimations', 'enableReviews', 'enableOrderTracking'] as const
const HOME_SECTION_IDS = new Set(['trustBar', 'bestsellers', 'categories', 'featured', 'triptych', 'mission'])

function themeFields(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) throw new ValidationError('Request body must be a JSON object.')
  const out: Record<string, unknown> = {}
  for (const key of THEME_COLOR_KEYS) {
    const v = optString(body[key], key, 30)
    if (v !== undefined) {
      if (!/^#[0-9a-fA-F]{3,8}$/.test(v)) throw new ValidationError(`${key} must be a hex colour like #AABBCC.`)
      out[key] = v
    }
  }
  for (const key of THEME_TEXT_KEYS) {
    const v = optString(body[key], key, 300)
    if (v !== undefined) out[key] = v
  }
  for (const key of THEME_FLAG_KEYS) {
    const v = optBoolean(body[key], key)
    if (v !== undefined) out[key] = v
  }
  for (const key of ['heroImage', 'logoUrl'] as const) {
    const v = optImageUrl(body[key], key)
    if (v !== undefined) out[key] = v
  }
  const announcements = optStringArray(body.announcementMessages, 'announcementMessages', 10, 200)
  if (announcements) out.announcementMessages = announcements
  const percent = optNumber(body.discountPercent, 'discountPercent', { min: 0, max: 90 })
  if (percent !== undefined) out.discountPercent = percent
  const threshold = optNumber(body.freeShippingThreshold, 'freeShippingThreshold', { min: 0, max: 10_000_000 })
  if (threshold !== undefined) out.freeShippingThreshold = threshold
  const fee = optNumber(body.shippingFee, 'shippingFee', { min: 0, max: 100_000 })
  if (fee !== undefined) out.shippingFee = fee

  // Homepage content editor fields (StorefrontContentEditor → extrasToTheme)
  if (isPlainObject(body.copy)) {
    const copy: Record<string, string> = {}
    for (const [k, v] of Object.entries(body.copy)) {
      if (typeof k !== 'string' || k.length > 60) continue
      if (typeof v === 'string') copy[k] = v.slice(0, 2000)
    }
    out.copy = copy
  }
  if (Array.isArray(body.trustItems)) {
    out.trustItems = body.trustItems.slice(0, 12).map((item, i) => {
      if (!isPlainObject(item)) throw new ValidationError(`trustItems[${i}] is invalid.`)
      return {
        icon: optString(item.icon, `trustItems[${i}].icon`, 16) || '✨',
        text: optString(item.text, `trustItems[${i}].text`, 80) || '',
      }
    }).filter((t) => t.text)
  }
  if (Array.isArray(body.homeSections)) {
    const sections: { id: string; visible: boolean }[] = []
    for (let i = 0; i < Math.min(body.homeSections.length, 12); i++) {
      const item = body.homeSections[i]
      if (!isPlainObject(item)) throw new ValidationError(`homeSections[${i}] is invalid.`)
      const id = optString(item.id, `homeSections[${i}].id`, 40) || ''
      if (!HOME_SECTION_IDS.has(id)) continue
      sections.push({ id, visible: item.visible !== false })
    }
    out.homeSections = sections
  }
  if (isPlainObject(body.pdpOptions)) {
    const pdp: Record<string, boolean> = {}
    for (const key of ['zoom', 'guarantee', 'details', 'shipping', 'related'] as const) {
      const v = optBoolean(body.pdpOptions[key], `pdpOptions.${key}`)
      if (v !== undefined) pdp[key] = v
    }
    out.pdpOptions = pdp
  }
  if (isPlainObject(body.footerOptions)) {
    const footer: Record<string, boolean> = {}
    for (const key of ['trustStrip', 'newsletter'] as const) {
      const v = optBoolean(body.footerOptions[key], `footerOptions.${key}`)
      if (v !== undefined) footer[key] = v
    }
    out.footerOptions = footer
  }
  if (isPlainObject(body.socialLinks)) {
    const social: Record<string, string> = {}
    for (const key of ['instagram', 'whatsapp', 'pinterest', 'facebook'] as const) {
      const v = optString(body.socialLinks[key], `socialLinks.${key}`, 300)
      if (v !== undefined) social[key] = v
    }
    out.socialLinks = social
  }
  // Embedded Storefront Studio document (orvexa-storefront-studio theme JSON).
  if (body.studioDraft !== undefined) {
    if (body.studioDraft !== null && !isPlainObject(body.studioDraft)) {
      throw new ValidationError('studioDraft must be a theme object.')
    }
    out.studioDraft = body.studioDraft
  }
  if (body.studioPublished !== undefined) {
    if (body.studioPublished !== null && !isPlainObject(body.studioPublished)) {
      throw new ValidationError('studioPublished must be a theme object.')
    }
    out.studioPublished = body.studioPublished
  }
  const draftRev = optNumber(body.studioDraftRevision, 'studioDraftRevision', { min: 0, max: 1_000_000_000, integer: true })
  if (draftRev !== undefined) out.studioDraftRevision = draftRev
  const pubVer = optNumber(body.studioPublishedVersion, 'studioPublishedVersion', { min: 0, max: 1_000_000_000, integer: true })
  if (pubVer !== undefined) out.studioPublishedVersion = pubVer
  const pubAt = optString(body.studioPublishedAt, 'studioPublishedAt', 40)
  if (pubAt !== undefined) out.studioPublishedAt = pubAt
  const pubNote = optString(body.studioPublishedNote, 'studioPublishedNote', 200)
  if (pubNote !== undefined) out.studioPublishedNote = pubNote
  return out
}

// PUT update theme & hero picture — store owner only
router.put('/theme', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const updates = themeFields(req.body)
    const studioKeys = ['studioDraft', 'studioPublished', 'studioDraftRevision', 'studioPublishedVersion', 'studioPublishedAt', 'studioPublishedNote']
    if (!planAllowsStorefrontStudio(req.tenant!.plan) && studioKeys.some((k) => updates[k] !== undefined)) {
      res.status(403).json({
        error: 'Storefront Studio templates are retired. Enterprise Plus stores use a hand-built site connected by Super Admin.',
        upgradeRequired: true,
        plan: normalizePlanId(req.tenant!.plan),
      })
      return
    }
    const ThemeConfig = req.tenantDb!.ThemeConfig
    const savedTheme = await ThemeConfig.findOneAndUpdate({}, { $set: updates }, { new: true, upsert: true, runValidators: true })

    // Mirror to the master tenant record for fast initial storefront loads
    const masterDb = await connectMasterDatabase()
    const mirror = Object.fromEntries(Object.entries(updates).map(([k, v]) => [`theme.${k}`, v]))
    await getTenantModel(masterDb).updateOne({ slug: req.tenant!.slug }, { $set: mirror })

    cacheDelete(`catalog:${req.tenant!.slug}:`)
    cacheDelete(`media:${req.tenant!.slug}:`)
    res.json({ success: true, theme: savedTheme })
  } catch (err) {
    sendError(res, err, 'Failed to update theme', 'update theme')
  }
})

// POST publish embedded Storefront Studio theme — flips live flag on the tenant
router.post('/studio-publish', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    if (!planAllowsStorefrontStudio(req.tenant!.plan)) {
      res.status(403).json({
        error: 'Storefront Studio publishing is retired. Enterprise Plus stores use a hand-built site connected by Super Admin.',
        upgradeRequired: true,
        plan: normalizePlanId(req.tenant!.plan),
      })
      return
    }
    if (!isPlainObject(req.body)) throw new ValidationError('Request body must be a JSON object.')
    const theme = isPlainObject(req.body.theme) ? req.body.theme : null
    if (!theme) throw new ValidationError('theme is required.')
    const version = optNumber(req.body.version, 'version', { min: 1, max: 1_000_000_000, integer: true }) || 1
    const note = optString(req.body.note, 'note', 200) || ''
    const publishedAt = optString(req.body.publishedAt, 'publishedAt', 40) || new Date().toISOString()

    const ThemeConfig = req.tenantDb!.ThemeConfig
    await ThemeConfig.findOneAndUpdate(
      {},
      {
        $set: {
          studioPublished: theme,
          studioDraft: theme,
          studioPublishedVersion: version,
          studioPublishedAt: publishedAt,
          studioPublishedNote: note,
        },
      },
      { upsert: true },
    )

    const masterDb = await connectMasterDatabase()
    await getTenantModel(masterDb).updateOne(
      { slug: req.tenant!.slug },
      {
        $set: {
          storefrontStudioEnabled: true,
          storefrontThemeVersion: version,
          storefrontPublishedAt: publishedAt,
          'theme.studioPublished': theme,
          'theme.studioDraft': theme,
          'theme.studioPublishedVersion': version,
          'theme.studioPublishedAt': publishedAt,
        },
      },
    )

    cacheDelete(`catalog:${req.tenant!.slug}:`)
    cacheDelete(`media:${req.tenant!.slug}:`)
    cacheDelete(`resolve:${req.tenant!.slug}:`)
    res.json({ success: true, version, publishedAt })
  } catch (err) {
    sendError(res, err, 'Failed to publish storefront', 'studio publish')
  }
})

// PUT store profile (brand, logo, contact) — store owner only
router.put('/profile', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    if (!isPlainObject(req.body)) throw new ValidationError('Request body must be a JSON object.')
    const body = req.body
    const $set: Record<string, unknown> = {}
    const brandName = optString(body.brandName ?? body.name, 'brandName', 100)
    if (brandName !== undefined) $set.brandName = brandName
    const tagline = optString(body.tagline, 'tagline', 300)
    if (tagline !== undefined) $set.tagline = tagline
    const aboutStory = optString(body.aboutStory, 'aboutStory', 5000)
    if (aboutStory !== undefined) $set.aboutStory = aboutStory
    const logo = optImageUrl(body.logo ?? body.logoUrl, 'logo')
    if (logo !== undefined) {
      $set.logo = logo
      $set['theme.logoUrl'] = logo
    }
    if (isPlainObject(body.contact)) {
      const phone = optString(body.contact.phone, 'contact.phone', 40)
      const email = optString(body.contact.email, 'contact.email', 254)
      const address = optString(body.contact.address, 'contact.address', 500)
      const workingHours = optString(body.contact.workingHours, 'contact.workingHours', 120)
      const shippingThresholdFormatted = optString(body.contact.shippingThresholdFormatted, 'contact.shippingThresholdFormatted', 80)
      if (phone !== undefined) $set['contact.phone'] = phone
      if (email !== undefined) $set['contact.email'] = email
      if (address !== undefined) $set['contact.address'] = address
      if (workingHours !== undefined) $set['contact.workingHours'] = workingHours
      if (shippingThresholdFormatted !== undefined) $set['contact.shippingThresholdFormatted'] = shippingThresholdFormatted
    }
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    if (Object.keys($set).length === 0) {
      const current = await Tenant.findOne({ slug: req.tenant!.slug })
      res.json({ success: true, tenant: current, unchanged: true })
      return
    }
    const updated = await Tenant.findOneAndUpdate(
      { slug: req.tenant!.slug },
      { $set },
      { new: true }
    )
    if (logo !== undefined) {
      await req.tenantDb!.ThemeConfig.findOneAndUpdate({}, { $set: { logoUrl: logo } }, { upsert: true })
    }
    cacheDelete(`resolve:${req.tenant!.slug}`)
    cacheDelete(`catalog:${req.tenant!.slug}:`)
    res.json({ success: true, tenant: updated })
  } catch (err) {
    sendError(res, err, 'Failed to update store profile', 'update profile')
  }
})

// ====================================================================
// 3. ORDERS (Isolated per tenant database)
// ====================================================================

// GET orders — store staff only (contains customer names, phones and addresses). Paginated.
router.get('/orders', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const status = queryString(req.query.status)
    const filter = status ? { status } : {}
    const { limit, skip } = pagination(req.query, 50, 200)
    const [orders, total] = await Promise.all([
      req.tenantDb!.Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      req.tenantDb!.Order.countDocuments(filter),
    ])
    res.setHeader('X-Total-Count', String(total))
    res.json(rewriteDataImages(orders, req, req.tenant!.slug))
  } catch (err) {
    sendError(res, err, 'Failed to fetch orders', 'list orders')
  }
})

/**
 * GET shopper order history — public with email + phone that match checkout details.
 * Logged-in buyers use this so orders stay on their account with tracking.
 */
router.get('/orders/mine', checkoutLimiter, async (req: Request, res: Response) => {
  try {
    const email = (queryString(req.query.email, 254) || '').toLowerCase()
    const phone = queryString(req.query.phone, 30) || ''
    if (!email || !EMAIL_PATTERN.test(email)) {
      res.status(400).json({ error: 'A valid account email is required.' })
      return
    }
    if (!phone || normalizePhone(phone).length < 10) {
      res.status(400).json({ error: 'The phone number used at checkout is required.' })
      return
    }
    const phoneNorm = normalizePhone(phone)
    const orders = await req.tenantDb!.Order.find({ customerEmail: email })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean()
    const mine = orders.filter((o) => normalizePhone(o.shippingAddress?.phone || '') === phoneNorm)
    res.json(
      mine.map((order) => ({
        id: order.id,
        date: order.date,
        status: order.status,
        courier: order.courier,
        awb: order.awb,
        estimatedDelivery: order.estimatedDelivery,
        items: rewriteDataImages(order.items, req, req.tenant!.slug),
        subtotal: order.subtotal,
        discount: order.discount,
        shipping: order.shipping,
        total: order.total,
        paymentMethod: order.paymentMethod,
        timeline: order.timeline,
        customerEmail: order.customerEmail,
        shippingAddress: order.shippingAddress,
      })),
    )
  } catch (err) {
    sendError(res, err, 'Failed to load your orders', 'shopper orders')
  }
})

// GET order tracking — public, but only with the order id AND the phone number used at checkout.
// Returns no other customer's data and the same 404 for "wrong id" and "wrong phone".
router.get('/orders/track', checkoutLimiter, async (req: Request, res: Response) => {
  try {
    const id = queryString(req.query.id, 40)
    const phone = queryString(req.query.phone, 30)
    if (!id || !phone) {
      res.status(400).json({ error: 'Order id and phone number are required.' })
      return
    }
    const order = await req.tenantDb!.Order.findOne({ id: id.trim().toUpperCase() })
    if (!order || normalizePhone(order.shippingAddress.phone) !== normalizePhone(phone) || normalizePhone(phone).length < 10) {
      res.status(404).json({ error: 'No order matches that id and phone number.' })
      return
    }
    let liveTracking: Awaited<ReturnType<typeof trackCourierShipment>> = null
    if (order.awb) {
      try {
        liveTracking = await trackCourierShipment(req.tenant?.courierIntegration, order.awb)
      } catch {
        liveTracking = null
      }
    }

    res.json({
      id: order.id,
      date: order.date,
      status: order.status,
      courier: order.courier,
      awb: order.awb,
      estimatedDelivery: order.estimatedDelivery,
      items: rewriteDataImages(order.items, req, req.tenant!.slug),
      subtotal: order.subtotal,
      discount: order.discount,
      shipping: order.shipping,
      total: order.total,
      paymentMethod: order.paymentMethod,
      timeline: order.timeline,
      shippingAddress: { name: order.shippingAddress.name, city: order.shippingAddress.city, pincode: order.shippingAddress.pincode },
      liveTracking: liveTracking || undefined,
    })
  } catch (err) {
    sendError(res, err, 'Failed to look up order', 'track order')
  }
})

const PAYMENT_METHODS = ['UPI', 'COD', 'Card', 'NetBanking', 'Razorpay'] as const

function newOrderId(): string {
  const day = new Date().toISOString().slice(2, 10).replace(/-/g, '')
  return `ORD-${day}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`
}

/**
 * POST /orders/handbuilt — paid checkout from a connected Enterprise hand-built site.
 * The payment signature is checked by that site, and the order contents are read
 * back from the site's payment record, so the browser cannot change items or totals.
 */
router.post('/orders/handbuilt', checkoutLimiter, async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant!
    if (!planUsesHandBuiltSite(tenant.plan) || tenant.enterpriseSiteStatus !== 'live' || !tenant.enterpriseSiteUrl) {
      res.status(404).json({ error: 'This store does not accept hand-built site orders.' })
      return
    }
    if (tenant.status === 'read_only') {
      res.status(403).json({ error: 'This store is not taking new orders right now.', readOnly: true })
      return
    }

    const body = isPlainObject(req.body) ? req.body : {}
    const orderId = optString(body.razorpay_order_id, 'razorpay_order_id', 80) || ''
    const paymentId = optString(body.razorpay_payment_id, 'razorpay_payment_id', 80) || ''
    const signature = optString(body.razorpay_signature, 'razorpay_signature', 200) || ''
    if (!/^order_[A-Za-z0-9]+$/.test(orderId) || !/^pay_[A-Za-z0-9]+$/.test(paymentId) || !/^[0-9a-f]{64}$/.test(signature)) {
      res.status(400).json({ error: 'Payment confirmation is required.' })
      return
    }

    let siteOrigin = ''
    try {
      const site = new URL(tenant.enterpriseSiteUrl)
      if (site.protocol !== 'https:') throw new Error('https required')
      siteOrigin = site.origin
    } catch {
      res.status(409).json({ error: 'The hand-built site URL is not valid.' })
      return
    }

    const Order = req.tenantDb!.Order
    const existing = await Order.findOne({ 'timeline.desc': { $regex: escapeRegex(paymentId) } }).lean()
    if (existing) {
      res.json({ success: true, duplicate: true, order: existing })
      return
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10000)
    let details: any
    try {
      const response = await fetch(`${siteOrigin}/api/order-details`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signature,
        }),
        signal: controller.signal,
      })
      details = await response.json().catch(() => ({}))
      if (!response.ok || !details?.verified || !details?.order) {
        res.status(400).json({ error: 'The hand-built site could not confirm this payment.' })
        return
      }
    } catch {
      res.status(502).json({ error: 'Could not reach the hand-built site to confirm this payment.' })
      return
    } finally {
      clearTimeout(timer)
    }

    const paid = details.order
    const customer = isPlainObject(paid.customer) ? paid.customer : {}
    const text = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max)
    const phoneDigits = normalizePhone(text(customer.phone, 20))
    const email = text(customer.email, 254).toLowerCase()
    const addressParts = [text(customer.address, 400), text(customer.district, 100)].filter(Boolean)
    const shippingAddress = {
      name: text(customer.name, 100) || 'Customer',
      phone: phoneDigits.length === 10 ? phoneDigits : text(customer.phone, 20) || 'Not provided',
      address: addressParts.join(', ').slice(0, 500) || 'Not provided',
      city: text(customer.town, 100) || text(customer.district, 100) || 'Not provided',
      state: text(customer.state, 100) || 'Not provided',
      pincode: /^\d{6}$/.test(text(customer.pin, 10)) ? text(customer.pin, 10) : '000000',
    }

    const rawItems = Array.isArray(paid.items) ? paid.items.slice(0, 50) : []
    await syncHandbuiltCatalog(tenant, req.tenantDb!.Product)
    await reconcileHandbuiltOrders(req.tenantDb!.Product, req.tenantDb!.Order)
    const mappedItems = rawItems
      .filter((item: unknown) => isPlainObject(item))
      .map((item: Record<string, unknown>) => ({
        key: text(item.key, 80),
        name: text(item.name, 200) || 'Item',
        price: Math.max(0, Number(item.price) || 0),
        quantity: Math.min(99, Math.max(1, Math.floor(Number(item.quantity) || 1))),
        size: text(item.size, 30),
        image: '',
      }))
    const items: IOrderItem[] = await attachHandbuiltProductIds(req.tenantDb!.Product, mappedItems)
    if (items.length === 0) {
      res.status(400).json({ error: 'The paid order has no items.' })
      return
    }

    const subtotal = Number.isFinite(Number(paid.subtotal)) && Number(paid.subtotal) > 0
      ? Number(paid.subtotal)
      : items.reduce((sum, item) => sum + item.price * item.quantity, 0)
    const shipping = Math.max(0, Number(paid.delivery) || 0)
    const total = Number.isFinite(Number(paid.amount)) && Number(paid.amount) > 0 ? Number(paid.amount) : subtotal + shipping
    const receipt = text(paid.receipt, 40)
    const id = receipt && /^[A-Za-z0-9-]+$/.test(receipt) ? receipt : `QLB-${paymentId}`

    const again = await Order.findOne({ $or: [{ id }, { 'timeline.desc': { $regex: escapeRegex(paymentId) } }] }).lean()
    if (again) {
      res.json({ success: true, duplicate: true, order: again })
      return
    }

    const now = new Date()
    const eta = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000)
    let order
    try {
      order = await new Order({
        id,
        date: now.toISOString(),
        status: 'Processing',
        courier: '',
        awb: '',
        estimatedDelivery: eta.toISOString().slice(0, 10),
        subtotal,
        discount: 0,
        discountCode: '',
        shipping,
        total,
        paymentMethod: 'Razorpay',
        customerEmail: email && EMAIL_PATTERN.test(email) ? email : '',
        shippingAddress,
        items,
        timeline: [
          {
            title: 'Order Placed',
            time: now.toISOString(),
            desc: `Payment received on the hand-built site. Payment reference: ${paymentId}.`,
            completed: true,
          },
        ],
      }).save()
    } catch (err: any) {
      if (err?.code === 11000) {
        const saved = await Order.findOne({ id }).lean()
        res.json({ success: true, duplicate: true, order: saved })
        return
      }
      throw err
    }

    try {
      await decrementHandbuiltStock(req.tenantDb!.Product, order.items)
      order.stockApplied = true
      await order.save()
    } catch (err) {
      console.error('[Store API] Failed to reduce hand-built stock', err)
    }
    cacheDelete(`catalog:${tenant.slug}:`)
    res.status(201).json({ success: true, order })
    req.tenantDb!.StoreEvent.create({ type: 'order_placed', path: '/checkout', sessionId: '' }).catch(() => undefined)
    const emailKey = (email && EMAIL_PATTERN.test(email) ? email : `${phoneDigits || paymentId}@orders.local`).toLowerCase()
    req.tenantDb!.Customer.findOneAndUpdate(
      { email: emailKey },
      {
        $set: { name: shippingAddress.name, email: emailKey, phone: phoneDigits.length === 10 ? phoneDigits : '' },
        $inc: { orderCount: 1, totalSpent: order.total },
      },
      { upsert: true },
    ).catch(() => undefined)
  } catch (err) {
    sendError(res, err, 'Failed to save hand-built site order', 'handbuilt order')
  }
})

/**
 * POST place order — public (customers check out on the storefront).
 * The client sends only product ids, quantities, options and the delivery address.
 * Prices, totals, discount, shipping, status and the order id are computed here; stock is
 * reserved atomically so two shoppers cannot buy the last unit.
 */
router.post('/orders', checkoutLimiter, async (req: Request, res: Response) => {
  if (req.tenant!.status === 'read_only') {
    res.status(403).json({ error: 'This store is not taking new orders right now.', readOnly: true })
    return
  }
  const reserved: Array<{ id: number; quantity: number }> = []
  const Product = req.tenantDb!.Product
  try {
    const body = req.body
    if (!isPlainObject(body)) throw new ValidationError('Request body must be a JSON object.')
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
      throw new ValidationError('An order needs between 1 and 50 items.')
    }

    const addr = isPlainObject(body.shippingAddress) ? body.shippingAddress : {}
    const shippingAddress = {
      name: reqString(addr.name, 'shippingAddress.name', 100),
      phone: reqString(addr.phone, 'shippingAddress.phone', 20),
      address: reqString(addr.address, 'shippingAddress.address', 500),
      city: reqString(addr.city, 'shippingAddress.city', 100),
      state: reqString(addr.state, 'shippingAddress.state', 100),
      pincode: reqString(addr.pincode, 'shippingAddress.pincode', 10),
    }
    if (normalizePhone(shippingAddress.phone).length !== 10) throw new ValidationError('Enter a valid 10-digit phone number.')
    if (!/^\d{6}$/.test(shippingAddress.pincode)) throw new ValidationError('Enter a valid 6-digit PIN code.')
    const customerEmail = optString(body.customerEmail, 'customerEmail', 254)
    if (customerEmail && !EMAIL_PATTERN.test(customerEmail)) throw new ValidationError('Enter a valid email address.')
    const paymentMethod = optString(body.paymentMethod, 'paymentMethod', 20) || 'UPI'
    if (!(PAYMENT_METHODS as readonly string[]).includes(paymentMethod)) throw new ValidationError('Unsupported payment method.')

    if (paymentMethod === 'Razorpay') {
      const rzOrderId = optString(body.razorpay_order_id ?? body.razorpayOrderId, 'razorpay_order_id', 80)
      const rzPaymentId = optString(body.razorpay_payment_id ?? body.razorpayPaymentId, 'razorpay_payment_id', 80)
      const rzSignature = optString(body.razorpay_signature ?? body.razorpaySignature, 'razorpay_signature', 200)
      if (!rzOrderId || !rzPaymentId || !rzSignature) {
        throw new ValidationError('Razorpay payment confirmation is required for online checkout.')
      }
      const secret = String(req.tenant?.storePayments?.razorpayKeySecret || '').trim()
      if (!secret || !req.tenant?.storePayments?.enabled) {
        throw new ValidationError('This store has not configured online payments yet.')
      }
      if (!verifyRazorpaySignatureWithSecret(secret, { orderId: rzOrderId, paymentId: rzPaymentId, signature: rzSignature })) {
        res.status(400).json({ error: 'Payment signature could not be verified.' })
        return
      }
    }

    // Merge duplicate lines for the same product + options, then validate against this store's catalog.
    const lines = new Map<string, { productId: number; quantity: number; size: string; lining?: string; zip?: string; length?: string }>()
    body.items.forEach((raw: unknown, i: number) => {
      if (!isPlainObject(raw)) throw new ValidationError(`items[${i}] is invalid.`)
      const productId = reqNumber(raw.productId ?? raw.id, `items[${i}].productId`, { min: 1, integer: true })
      const quantity = reqNumber(raw.quantity, `items[${i}].quantity`, { min: 1, max: 99, integer: true })
      const line = {
        productId,
        quantity,
        size: optString(raw.size, `items[${i}].size`, 30) || '',
        lining: optString(raw.lining, `items[${i}].lining`, 50),
        zip: optString(raw.zip, `items[${i}].zip`, 50),
        length: optString(raw.length, `items[${i}].length`, 50),
      }
      const key = JSON.stringify([productId, line.size, line.lining, line.zip, line.length])
      const prev = lines.get(key)
      if (prev) prev.quantity += quantity
      else lines.set(key, line)
    })

    const ids = [...new Set([...lines.values()].map((l) => l.productId))]
    const products = new Map((await Product.find({ id: { $in: ids } })).map((p) => [p.id, p]))
    const items: IOrderItem[] = []
    for (const line of lines.values()) {
      const product = products.get(line.productId)
      if (!product) {
        res.status(400).json({ error: 'One of the products in your cart is no longer available in this store.', productId: line.productId })
        return
      }
      if (line.size && product.sizes?.length && !product.sizes.includes(line.size)) {
        throw new ValidationError(`Size "${line.size}" is not available for ${product.name}.`)
      }
      items.push({
        productId: product.id,
        name: product.name,
        price: product.price,
        quantity: line.quantity,
        size: line.size,
        lining: line.lining,
        zip: line.zip,
        length: line.length,
        image: product.imgMain || '',
      })
    }

    // Reserve stock per product; roll back on the first shortfall.
    const qtyByProduct = new Map<number, number>()
    for (const item of items) qtyByProduct.set(item.productId!, (qtyByProduct.get(item.productId!) || 0) + item.quantity)
    for (const [id, quantity] of qtyByProduct) {
      const result = await Product.updateOne({ id, stockCount: { $gte: quantity } }, { $inc: { stockCount: -quantity } })
      if (result.modifiedCount !== 1) {
        const p = products.get(id)!
        const error = (p.stockCount ?? 0) > 0 ? `Only ${p.stockCount} of ${p.name} left in stock.` : `${p.name} is out of stock.`
        res.status(409).json({ error, productId: id })
        await releaseStock(req, reserved)
        return
      }
      reserved.push({ id, quantity })
    }

    const theme: Record<string, any> = (await req.tenantDb!.ThemeConfig.findOne())?.toObject() || req.tenant!.theme || {}
    const subtotal = items.reduce((sum, i) => sum + i.price * i.quantity, 0)
    const code = optString(body.discountCode, 'discountCode', 40)?.toUpperCase()
    const storeCode = String(theme.discountCode || '').toUpperCase()
    const percent = Math.min(Math.max(Number(theme.discountPercent) || 0, 0), 90)
    const discount = code && storeCode && code === storeCode ? Math.round((subtotal * percent) / 100) : 0
    const threshold = Number(theme.freeShippingThreshold ?? 999)
    const fee = Number(theme.shippingFee ?? 70)
    const shipping = fee <= 0 || subtotal >= threshold ? 0 : fee
    const now = new Date()
    const eta = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000)

    const order = await new req.tenantDb!.Order({
      id: newOrderId(),
      date: now.toISOString(),
      status: 'Processing',
      courier: '',
      awb: '',
      estimatedDelivery: eta.toISOString().slice(0, 10),
      subtotal,
      discount,
      discountCode: discount > 0 ? code : '',
      shipping,
      total: Math.max(subtotal - discount + shipping, 0),
      paymentMethod,
      customerEmail: customerEmail || '',
      shippingAddress,
      items,
      timeline: [{ title: 'Order Placed', time: now.toISOString(), desc: 'We have received your order.', completed: true }],
    }).save()

    res.status(201).json(order)
    req.tenantDb!.StoreEvent.create({
      type: 'order_placed',
      path: '/checkout',
      sessionId: optString(body.sessionId, 'sessionId', 80) || '',
    }).catch(() => undefined)
    // Keep a Customer row so the seller Customers page stays accurate.
    const phone = normalizePhone(shippingAddress.phone)
    const emailKey = (customerEmail || `${phone}@orders.local`).toLowerCase()
    if (phone) {
      req.tenantDb!.Customer.findOneAndUpdate(
        { email: emailKey },
        {
          $set: {
            name: shippingAddress.name,
            email: emailKey,
            phone,
          },
          $inc: { orderCount: 1, totalSpent: order.total },
        },
        { upsert: true },
      ).catch(() => undefined)
    }
  } catch (err) {
    await releaseStock(req, reserved)
    sendError(res, err, 'Failed to place order', 'place order')
  }
})

async function releaseStock(req: Request, reserved: Array<{ id: number; quantity: number }>): Promise<void> {
  for (const r of reserved.splice(0)) {
    await req.tenantDb!.Product.updateOne({ id: r.id }, { $inc: { stockCount: r.quantity } }).catch((e) =>
      console.error('[Store API] Failed to release stock for product', r.id, e)
    )
  }
}

const ORDER_STATUSES = ['Processing', 'In Transit', 'Out for Delivery', 'Delivered', 'Cancelled'] as const
const STATUS_DESCRIPTIONS: Record<string, string> = {
  Processing: 'Your order is being prepared.',
  'In Transit': 'Your order has been handed to the courier.',
  'Out for Delivery': 'Your order is out for delivery today.',
  Delivered: 'Your order has been delivered.',
  Cancelled: 'This order was cancelled.',
}

// PUT order status — store staff (fulfilment) or owner
router.put('/orders/:id/status', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const status = optString(body.status, 'status', 30)
    if (!status || !(ORDER_STATUSES as readonly string[]).includes(status)) {
      throw new ValidationError(`status must be one of: ${ORDER_STATUSES.join(', ')}.`)
    }
    const courier = optString(body.courier, 'courier', 100)
    const awb = optString(body.awb, 'awb', 100)

    const Order = req.tenantDb!.Order
    const order = await Order.findOne({ id: String(req.params.id) })
    if (!order) {
      res.status(404).json({ error: 'Order not found' })
      return
    }
    if (order.status === 'Delivered' || order.status === 'Cancelled') {
      if (order.status !== status) {
        res.status(409).json({ error: `This order is already ${order.status.toLowerCase()} and can no longer change status.` })
        return
      }
    }

    const update: Record<string, unknown> = { status }
    if (courier !== undefined) update.courier = courier
    if (awb !== undefined) update.awb = awb
    const push =
      order.status !== status
        ? { timeline: { title: status, time: new Date().toISOString(), desc: STATUS_DESCRIPTIONS[status], completed: true } }
        : undefined

    if (status === 'Cancelled' && !order.stockRestored) {
      // Claim the restock atomically so a double-submitted cancel cannot add stock twice.
      const claimed = await Order.findOneAndUpdate(
        { id: order.id, stockRestored: { $ne: true } },
        { $set: { ...update, stockRestored: true }, ...(push ? { $push: push } : {}) },
        { new: true }
      )
      if (claimed) {
        if (isLiveHandbuiltTenant(req.tenant!)) {
          if (claimed.stockApplied) await restoreHandbuiltStock(req.tenantDb!.Product, claimed.items)
        } else {
          for (const item of claimed.items) {
            if (item.productId) await req.tenantDb!.Product.updateOne({ id: item.productId }, { $inc: { stockCount: item.quantity } })
          }
        }
        res.json(claimed)
        return
      }
    }

    const updated = await Order.findOneAndUpdate({ id: order.id }, { $set: update, ...(push ? { $push: push } : {}) }, { new: true })
    res.json(updated)
  } catch (err) {
    sendError(res, err, 'Failed to update order', 'update order status')
  }
})

// ====================================================================
// 4. REVIEWS
// ====================================================================

router.get('/reviews', async (req: Request, res: Response) => {
  try {
    const filter: Record<string, unknown> = {}
    const productId = queryString(req.query.productId)
    if (productId) filter.productId = parseProductId(productId)
    const { limit, skip } = pagination(req.query, 50, 200)
    const reviews = await req.tenantDb!.Review.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)
    res.json(reviews)
  } catch (err) {
    sendError(res, err, 'Failed to fetch reviews', 'list reviews')
  }
})

// POST create review — public. Reviews are never marked "verified" by the submitter.
router.post('/reviews', checkoutLimiter, async (req: Request, res: Response) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const productId = reqNumber(body.productId, 'productId', { min: 1, integer: true })
    if (!(await req.tenantDb!.Product.exists({ id: productId }))) {
      res.status(404).json({ error: 'Product not found' })
      return
    }
    const fields = {
      productId,
      author: reqString(body.author, 'author', 80),
      rating: reqNumber(body.rating, 'rating', { min: 1, max: 5, integer: true }),
      title: optString(body.title, 'title', 150) || '',
      comment: reqString(body.comment, 'comment', 2000),
      date: new Date().toISOString().slice(0, 10),
      verified: false,
    }

    const Review = req.tenantDb!.Review
    for (let attempt = 0; attempt < 5; attempt++) {
      const highest = await Review.findOne().sort({ id: -1 }).select('id')
      try {
        const saved = await new Review({ ...fields, id: (highest?.id || 0) + 1 }).save()
        res.status(201).json(saved)
        return
      } catch (err: any) {
        if (err?.code !== 11000) throw err
      }
    }
    res.status(503).json({ error: 'Could not save the review. Please retry.' })
  } catch (err) {
    sendError(res, err, 'Failed to create review', 'create review')
  }
})

// ====================================================================
// 5. STOREFRONT STUDIO LAUNCH (signed one-time link — docs/INTEGRATION.md)
// ====================================================================

function studioPlan(plan: string | undefined): 'starter' | 'growth' | 'enterprise' {
  const id = String(plan || 'starter').toLowerCase()
  if (id === 'enterprise') return 'enterprise'
  if (id === 'pro' || id === 'growth') return 'growth'
  return 'starter'
}

function studioConfigured(): { url: string; secret: string } | null {
  const url = String(process.env.STUDIO_URL || '').replace(/\/+$/, '')
  const secret = String(process.env.STUDIO_LAUNCH_TOKEN_SECRET || process.env.LAUNCH_TOKEN_SECRET || '').trim()
  if (!url || secret.length < 32) return null
  return { url, secret }
}

// GET studio status for the seller dashboard Storefront panel
router.get('/studio', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const cfg = studioConfigured()
    res.json({
      configured: Boolean(cfg),
      studioUrl: cfg?.url || null,
      studioEnabled: Boolean(req.tenant!.storefrontStudioEnabled),
      themeVersion: req.tenant!.storefrontThemeVersion || null,
      publishedAt: req.tenant!.storefrontPublishedAt || null,
      themeUrl: req.tenant!.storefrontThemeUrl || null,
    })
  } catch (err) {
    sendError(res, err, 'Failed to load studio status', 'studio status')
  }
})

// POST signed launch URL — store staff/owner; only owners may publish inside the studio
router.post('/studio-launch', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    if (!planAllowsStorefrontStudio(req.tenant!.plan)) {
      res.status(403).json({
        error: 'Storefront Studio templates are retired. Enterprise Plus stores use a hand-built site connected by Super Admin.',
      })
      return
    }
    const cfg = studioConfigured()
    if (!cfg) {
      res.status(503).json({
        error: 'Storefront Studio is not configured. Set STUDIO_URL and STUDIO_LAUNCH_TOKEN_SECRET on the API.',
      })
      return
    }

    const user = req.authUser!
    const tenant = req.tenant!
    const role: 'owner' | 'staff' =
      user.role === 'seller' || user.role === 'super_admin' ? 'owner' : 'staff'

    const { default: jwt } = await import('jsonwebtoken')
    const token = jwt.sign(
      {
        store: tenant.slug,
        storeName: tenant.brandName,
        role,
        plan: studioPlan(tenant.plan),
      },
      cfg.secret,
      {
        algorithm: 'HS256',
        issuer: 'orvexacloud',
        audience: 'orvexa-studio',
        subject: String(user.userId),
        jwtid: crypto.randomUUID(),
        expiresIn: '2m',
      }
    )

    res.json({ url: `${cfg.url}/launch?token=${encodeURIComponent(token)}` })
  } catch (err) {
    sendError(res, err, 'Failed to open Storefront Studio', 'studio launch')
  }
})

// ====================================================================
// 6. DATABASE SETTINGS (Bring-Your-Own-Database / Custom Mongo URI)
// ====================================================================

// GET database connection status — store staff only; never reveals hosts or connection strings.
router.get('/database-status', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const conn = req.tenantDb!.connection
    const [products, orders, reviews] = await Promise.all([
      req.tenantDb!.Product.countDocuments(),
      req.tenantDb!.Order.countDocuments(),
      req.tenantDb!.Review.countDocuments(),
    ])
    res.json({
      tenantSlug: req.tenant!.slug,
      brandName: req.tenant!.brandName,
      isCustomDatabase: Boolean(req.tenant!.customMongoUri),
      databaseName: conn.name,
      connected: conn.readyState === 1,
      stats: { products, orders, reviews },
    })
  } catch (err) {
    sendError(res, err, 'Failed to inspect database', 'database status')
  }
})

// PUT update custom MongoDB URI (Bring-Your-Own-Database) — store owner only
router.put('/database-config', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const slug = req.tenant!.slug
    const cleanUri = optString(body.customMongoUri, 'customMongoUri', 1000) || ''
    // Connecting to a merchant-supplied host lets the server be pointed at internal addresses,
    // so bring-your-own-database is opt-in per deployment and limited to SRV (DNS-published) clusters.
    if (cleanUri && process.env.ALLOW_CUSTOM_DATABASES !== 'true') {
      res.status(403).json({ error: 'Custom databases are not enabled on this platform.' })
      return
    }
    if (cleanUri && !/^mongodb\+srv:\/\/[^\s/]+\/?[^\s]*$/.test(cleanUri)) {
      throw new ValidationError('customMongoUri must be a mongodb+srv:// connection string (for example MongoDB Atlas).')
    }

    if (cleanUri) {
      try {
        const testConn = await getTenantConnection(`${slug}_test`, cleanUri)
        await testConn.close()
      } catch {
        res.status(400).json({ error: 'Could not connect to the provided MongoDB database. Check the connection string and network access.' })
        return
      }
    }

    const masterDb = await connectMasterDatabase()
    await getTenantModel(masterDb).updateOne({ slug }, { $set: { customMongoUri: cleanUri } })
    await closeTenantConnection(slug)

    res.json({
      success: true,
      isCustomDatabase: Boolean(cleanUri),
      message: cleanUri
        ? 'Connected and switched this store to your own database.'
        : 'Switched back to the Orvexa platform database.',
    })
  } catch (err) {
    sendError(res, err, 'Failed to update database config', 'database config')
  }
})

// ====================================================================
// 6. STOREFRONT EVENTS & SELLER ANALYTICS
// ====================================================================

const eventLimiter = rateLimit({
  skip: () => process.env.DISABLE_RATE_LIMITS === 'true' && process.env.NODE_ENV !== 'production',
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a minute and try again.' },
})

router.post('/events', eventLimiter, async (req: Request, res: Response) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const type = optString(body.type, 'type', 40)
    if (!type || !(STORE_EVENT_TYPES as readonly string[]).includes(type) || type === 'order_placed') {
      throw new ValidationError('type must be page_view, shopper_signin or shopper_register.')
    }
    await req.tenantDb!.StoreEvent.create({
      type,
      path: (optString(body.path, 'path', 300) || '/').slice(0, 300),
      sessionId: optString(body.sessionId, 'sessionId', 80) || '',
    })
    res.status(204).end()
  } catch (err) {
    sendError(res, err, 'Failed to record event', 'store event')
  }
})

router.get('/analytics', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90)
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    const Event = req.tenantDb!.StoreEvent
    const Order = req.tenantDb!.Order
    const [events, orders] = await Promise.all([
      Event.find({ createdAt: { $gte: since } }).select('type sessionId createdAt').lean(),
      Order.find({ createdAt: { $gte: since } }).select('total createdAt date').lean(),
    ])

    const dayKey = (d: Date) => d.toISOString().slice(0, 10)
    const byDay: Record<string, { date: string; pageViews: number; visitors: number; signIns: number; orders: number; revenue: number }> = {}
    for (let i = days - 1; i >= 0; i--) {
      const date = dayKey(new Date(Date.now() - i * 24 * 60 * 60 * 1000))
      byDay[date] = { date, pageViews: 0, visitors: 0, signIns: 0, orders: 0, revenue: 0 }
    }
    const visitorsByDay = new Map<string, Set<string>>()
    const visitorIds = new Set<string>()
    let pageViews = 0
    let signIns = 0
    for (const ev of events) {
      const date = dayKey(new Date(ev.createdAt as Date))
      const bucket = byDay[date]
      if (ev.type === 'page_view') {
        pageViews++
        if (bucket) bucket.pageViews++
        const sid = String(ev.sessionId || '')
        if (sid) {
          visitorIds.add(sid)
          if (bucket) {
            const set = visitorsByDay.get(date) || new Set()
            set.add(sid)
            visitorsByDay.set(date, set)
          }
        }
      } else if (ev.type === 'shopper_signin' || ev.type === 'shopper_register') {
        signIns++
        if (bucket) bucket.signIns++
      }
    }
    let orderCount = 0
    let revenue = 0
    for (const o of orders) {
      const date = dayKey(new Date((o as any).createdAt || (o as any).date || 0))
      const bucket = byDay[date]
      const total = Number((o as any).total) || 0
      orderCount++
      revenue += total
      if (bucket) {
        bucket.orders++
        bucket.revenue += total
      }
    }
    for (const [date, set] of visitorsByDay) {
      if (byDay[date]) byDay[date].visitors = set.size
    }

    res.json({
      days,
      pageViews,
      visitors: visitorIds.size,
      signIns,
      orders: orderCount,
      revenue,
      byDay: Object.values(byDay),
      storefrontPath: `/t/${req.tenant!.slug}`,
      dashboardPath: `/t/${req.tenant!.slug}/dashboard`,
      customDomain: req.tenant!.customDomain || '',
      customDomainVerified: Boolean(req.tenant!.customDomainVerified),
    })
  } catch (err) {
    sendError(res, err, 'Failed to load analytics', 'analytics')
  }
})

router.get('/domain', ...staffOfTenant, async (req: Request, res: Response) => {
  const slug = req.tenant!.slug
  const domain = req.tenant!.customDomain || ''
  res.json({
    portalUrl: `https://${PLATFORM_ROOT_DOMAIN}/t/${slug}`,
    dashboardUrl: `https://${PLATFORM_ROOT_DOMAIN}/t/${slug}/dashboard`,
    customDomain: domain,
    verified: Boolean(req.tenant!.customDomainVerified),
    verifiedAt: req.tenant!.customDomainVerifiedAt || '',
    cnameTarget: platformCnameTarget(),
    records: [
      { type: 'CNAME', name: domain ? domain.replace(/^www\./, '') : 'www', value: platformCnameTarget(), note: 'Point the storefront hostname at Orvexa. Proxy/CDN orange-cloud is fine once SSL is issued.' },
    ],
  })
})

router.put('/domain', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const raw = optString(body.customDomain, 'customDomain', 253) || ''
    const host = raw ? normalizeHostname(raw) : ''
    if (host && !isValidPublicHostname(host)) {
      throw new ValidationError('Enter a domain like shop.yourbrand.in (not an Orvexa address or localhost).')
    }

    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    if (host) {
      const taken = await Tenant.exists({
        slug: { $ne: req.tenant!.slug },
        customDomain: { $in: hostLookupKeys(host) },
      })
      if (taken) {
        res.status(409).json({ error: 'That domain is already connected to another store.' })
        return
      }
    }

    const verified = host ? await domainPointsAtPlatform(host) : false
    const updated = await Tenant.findOneAndUpdate(
      { slug: req.tenant!.slug },
      {
        $set: {
          customDomain: host,
          customDomainVerified: verified,
          customDomainVerifiedAt: verified ? new Date().toISOString() : '',
        },
      },
      { new: true }
    )
    res.json({
      customDomain: host,
      verified,
      cnameTarget: platformCnameTarget(),
      message: !host
        ? 'Custom domain removed. Shoppers use the Orvexa portal address.'
        : verified
          ? `${host} is pointing at Orvexa and will serve this storefront.`
          : `${host} is saved. Create a CNAME to ${platformCnameTarget()} (DNS only), wait for it to publish, then check again.`,
    })
    void updated
  } catch (err) {
    sendError(res, err, 'Failed to update domain', 'domain')
  }
})

// ====================================================================
// 7. STAFF MANAGEMENT (Merchant manages their own store's staff)
// ====================================================================

router.get('/staff', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const staff = (req.tenant!.staffMembers || []).map(({ id, name, email, role, createdAt }) => ({ id, name, email, role, createdAt }))
    res.json({ staff })
  } catch (err) {
    sendError(res, err, 'Failed to fetch staff', 'list staff')
  }
})

router.post('/staff', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const name = reqString(body.name, 'name', 100)
    const email = reqString(body.email, 'email', 254).toLowerCase()
    const password = typeof body.password === 'string' ? body.password : ''
    const role = optString(body.role, 'role', 20) || 'staff'
    if (!EMAIL_PATTERN.test(email)) throw new ValidationError('Enter a valid email address.')
    if (password.length < 8 || password.length > 200) throw new ValidationError('Password must be 8-200 characters.')
    if (!['staff', 'manager'].includes(role)) throw new ValidationError('role must be "staff" or "manager".')

    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    // Staff log in by email alone, so an email may belong to only one staff account platform-wide.
    if (await Tenant.exists({ $or: [{ 'staffMembers.email': email }, { ownerEmail: email }] })) {
      res.status(409).json({ error: 'This email is already used by another account.' })
      return
    }

    const newStaff = {
      id: `staff_${crypto.randomBytes(6).toString('hex')}`,
      name,
      email,
      passwordHash: await bcrypt.hash(password, 12),
      role,
      createdAt: new Date().toISOString(),
    }
    await Tenant.updateOne({ slug: req.tenant!.slug }, { $push: { staffMembers: newStaff } })

    const { passwordHash: _p, ...safe } = newStaff
    res.status(201).json({ success: true, staff: safe })
  } catch (err) {
    sendError(res, err, 'Failed to add staff member', 'add staff')
  }
})

router.delete('/staff/:staffId', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const result = await getTenantModel(masterDb).updateOne(
      { slug: req.tenant!.slug },
      { $pull: { staffMembers: { id: String(req.params.staffId) } } }
    )
    if (result.modifiedCount === 0) {
      res.status(404).json({ error: 'Staff member not found.' })
      return
    }
    await getRefreshTokenModel(masterDb).deleteMany({ userId: String(req.params.staffId), tenantSlug: req.tenant!.slug })
    res.json({ success: true, message: 'Staff member removed.' })
  } catch (err) {
    sendError(res, err, 'Failed to remove staff member', 'remove staff')
  }
})

/** Public contact form from the live storefront → seller Messages inbox. */
router.post('/messages', checkoutLimiter, async (req: Request, res: Response) => {
  try {
    if (req.tenant!.status === 'read_only') {
      res.status(403).json({ error: 'This store is not accepting messages right now.' })
      return
    }
    const body = isPlainObject(req.body) ? req.body : {}
    const name = reqString(body.name, 'name', 120)
    const email = reqString(body.email, 'email', 254).toLowerCase()
    if (!EMAIL_PATTERN.test(email)) throw new ValidationError('Enter a valid email address.')
    const message = reqString(body.message, 'message', 4000)
    const phone = optString(body.phone, 'phone', 40) || ''
    const subject = optString(body.subject, 'subject', 200) || 'Storefront message'
    const id = `msg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
    const doc = await req.tenantDb!.StoreMessage.create({
      id, name, email, phone, subject, message, read: false,
    })
    res.status(201).json({
      id: doc.id,
      name: doc.name,
      email: doc.email,
      phone: doc.phone,
      subject: doc.subject,
      message: doc.message,
      createdAt: doc.createdAt.toISOString(),
      read: doc.read,
    })
  } catch (err) {
    sendError(res, err, 'Could not send your message.', 'store message')
  }
})

router.get('/messages', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200)
    const rows = await req.tenantDb!.StoreMessage.find().sort({ createdAt: -1 }).limit(limit).lean()
    res.json(rows.map((m) => ({
      id: m.id,
      name: m.name,
      email: m.email,
      phone: m.phone || '',
      subject: m.subject || '',
      message: m.message,
      createdAt: new Date(m.createdAt).toISOString(),
      read: Boolean(m.read),
    })))
  } catch (err) {
    sendError(res, err, 'Failed to load messages', 'list messages')
  }
})

/** Seller-scoped activity feed from the platform audit collection. */
router.get('/audit-logs', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const { limit: pageSize, page, skip } = pagination(req.query, 50, 100)
    const category = queryString(req.query.category)
    const severity = queryString(req.query.severity)
    const search = queryString(req.query.search)?.trim().slice(0, 100)
    const masterDb = await connectMasterDatabase()
    const AuditLog = getAuditLogModel(masterDb)
    const query: Record<string, unknown> = { tenantSlug: req.tenant!.slug.toLowerCase() }
    if (category && category !== 'all') query.category = category
    if (severity && severity !== 'all') query.severity = severity
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' }
      query.$or = [{ action: rx }, { details: rx }, { actorName: rx }]
    }
    const [logs, total] = await Promise.all([
      AuditLog.find(query).sort({ timestamp: -1, createdAt: -1 }).skip(skip).limit(pageSize).lean(),
      AuditLog.countDocuments(query),
    ])
    res.setHeader('X-Total-Count', String(total))
    res.setHeader('X-Page', String(page))
    res.json(logs)
  } catch (err) {
    sendError(res, err, 'Failed to load store activity', 'store audit logs')
  }
})

router.put('/messages/:id', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const $set: Record<string, unknown> = {}
    if (typeof body.read === 'boolean') $set.read = body.read
    if (Object.keys($set).length === 0) throw new ValidationError('Nothing to update.')
    const updated = await req.tenantDb!.StoreMessage.findOneAndUpdate(
      { id: String(req.params.id) },
      { $set },
      { new: true },
    )
    if (!updated) {
      res.status(404).json({ error: 'Message not found.' })
      return
    }
    res.json({
      id: updated.id,
      name: updated.name,
      email: updated.email,
      phone: updated.phone || '',
      subject: updated.subject || '',
      message: updated.message,
      createdAt: updated.createdAt.toISOString(),
      read: updated.read,
    })
  } catch (err) {
    sendError(res, err, 'Failed to update message', 'update message')
  }
})

router.delete('/messages/:id', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const deleted = await req.tenantDb!.StoreMessage.findOneAndDelete({ id: String(req.params.id) })
    if (!deleted) {
      res.status(404).json({ error: 'Message not found.' })
      return
    }
    res.json({ success: true })
  } catch (err) {
    sendError(res, err, 'Failed to delete message', 'delete message')
  }
})

/** Public newsletter signup from the live storefront. */
router.post('/newsletter', checkoutLimiter, async (req: Request, res: Response) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {}
    const email = reqString(body.email, 'email', 254).toLowerCase()
    if (!EMAIL_PATTERN.test(email)) throw new ValidationError('Enter a valid email address.')
    const existing = await req.tenantDb!.NewsletterSubscriber.findOne({ email })
    if (existing) {
      res.json({ ok: true, alreadySubscribed: true })
      return
    }
    await req.tenantDb!.NewsletterSubscriber.create({ email, subscribedAt: new Date() })
    res.status(201).json({ ok: true, alreadySubscribed: false })
  } catch (err) {
    sendError(res, err, 'Could not subscribe.', 'newsletter')
  }
})

router.get('/newsletter', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const rows = await req.tenantDb!.NewsletterSubscriber.find().sort({ subscribedAt: -1 }).limit(500).lean()
    res.json(rows.map((s) => ({
      email: s.email,
      subscribedAt: new Date(s.subscribedAt).toISOString(),
    })))
  } catch (err) {
    sendError(res, err, 'Failed to load subscribers', 'list newsletter')
  }
})

router.delete('/newsletter/:email', ...staffOfTenant, async (req: Request, res: Response) => {
  try {
    const email = decodeURIComponent(String(req.params.email || '')).trim().toLowerCase()
    if (!email) throw new ValidationError('Email is required.')
    await req.tenantDb!.NewsletterSubscriber.deleteOne({ email })
    res.json({ success: true })
  } catch (err) {
    sendError(res, err, 'Failed to remove subscriber', 'remove newsletter')
  }
})

// ====================================================================
// STOREFRONT PAYMENTS (tenant Razorpay — customers pay the merchant)
// ====================================================================

function tenantStorePaymentKeys(tenant: { storePayments?: { razorpayKeyId?: string; razorpayKeySecret?: string; enabled?: boolean } } | undefined | null) {
  const keyId = String(tenant?.storePayments?.razorpayKeyId || '').trim()
  const keySecret = String(tenant?.storePayments?.razorpayKeySecret || '').trim()
  const enabled = Boolean(tenant?.storePayments?.enabled && keyId && keySecret)
  return { keyId, keySecret, enabled }
}

/** Public: whether this store accepts online Razorpay checkout (key id only). */
router.get('/payments/public', checkoutLimiter, async (req: Request, res: Response) => {
  try {
    const keys = tenantStorePaymentKeys(req.tenant)
    res.json({
      enabled: keys.enabled,
      keyId: keys.enabled ? keys.keyId : '',
      mode: keys.keyId.startsWith('rzp_live') ? 'live' : 'test',
      methods: keys.enabled ? ['Razorpay', 'COD'] : ['UPI', 'COD', 'Card'],
    })
  } catch (err) {
    sendError(res, err, 'Could not load payment options.', 'payments public')
  }
})

router.get('/settings/payments', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ slug: req.tenant!.slug })
    if (!tenant) {
      res.status(404).json({ error: 'Store not found.' })
      return
    }
    const sp = tenant.storePayments || {}
    res.json({
      razorpayKeyId: sp.razorpayKeyId || '',
      enabled: Boolean(sp.enabled && sp.razorpayKeyId && sp.razorpayKeySecret),
      hasSecret: Boolean(sp.razorpayKeySecret),
      razorpayKeySecretMasked: sp.razorpayKeySecret
        ? `${String(sp.razorpayKeySecret).slice(0, 4)}••••`
        : '',
      mode: String(sp.razorpayKeyId || '').startsWith('rzp_live') ? 'live' : 'test',
    })
  } catch (err) {
    sendError(res, err, 'Could not load store payment settings.', 'settings payments get')
  }
})

router.put('/settings/payments', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    if (!isPlainObject(req.body)) throw new ValidationError('Request body must be a JSON object.')
    const keyId = optString(req.body.razorpayKeyId, 'razorpayKeyId', 80)
    const keySecret = optString(req.body.razorpayKeySecret, 'razorpayKeySecret', 120)
    const enabledRaw = req.body.enabled
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ slug: req.tenant!.slug })
    if (!tenant) {
      res.status(404).json({ error: 'Store not found.' })
      return
    }
    if (!tenant.storePayments) tenant.storePayments = {}
    if (keyId !== undefined) tenant.storePayments.razorpayKeyId = keyId
    if (keySecret) tenant.storePayments.razorpayKeySecret = keySecret
    if (typeof enabledRaw === 'boolean') {
      tenant.storePayments.enabled = enabledRaw
    } else if (enabledRaw === undefined && keyId) {
      tenant.storePayments.enabled = true
    }
    if (tenant.storePayments.enabled && !(tenant.storePayments.razorpayKeyId && tenant.storePayments.razorpayKeySecret)) {
      throw new ValidationError('Both Razorpay Key ID and Key Secret are required to enable store payments.')
    }
    tenant.markModified('storePayments')
    await tenant.save()
    res.json({
      razorpayKeyId: tenant.storePayments.razorpayKeyId || '',
      enabled: Boolean(tenant.storePayments.enabled && tenant.storePayments.razorpayKeyId && tenant.storePayments.razorpayKeySecret),
      hasSecret: Boolean(tenant.storePayments.razorpayKeySecret),
      razorpayKeySecretMasked: tenant.storePayments.razorpayKeySecret
        ? `${String(tenant.storePayments.razorpayKeySecret).slice(0, 4)}••••`
        : '',
      mode: String(tenant.storePayments.razorpayKeyId || '').startsWith('rzp_live') ? 'live' : 'test',
    })
  } catch (err) {
    sendError(res, err, 'Could not save store payment settings.', 'settings payments put')
  }
})

router.get('/settings/courier', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ slug: req.tenant!.slug })
    if (!tenant) {
      res.status(404).json({ error: 'Store not found.' })
      return
    }
    const c = tenant.courierIntegration || {}
    res.json({
      provider: c.provider || 'manual',
      apiEmail: c.apiEmail || '',
      enabled: Boolean(c.enabled),
      trackingUrlTemplate: c.trackingUrlTemplate || '',
      hasPassword: Boolean(c.apiPassword),
      hasToken: Boolean(c.apiToken),
    })
  } catch (err) {
    sendError(res, err, 'Could not load courier settings.', 'settings courier get')
  }
})

router.put('/settings/courier', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    if (!isPlainObject(req.body)) throw new ValidationError('Request body must be a JSON object.')
    const providerRaw = optString(req.body.provider, 'provider', 20) || 'manual'
    const provider =
      providerRaw === 'shiprocket' || providerRaw === 'custom' || providerRaw === 'manual'
        ? providerRaw
        : 'manual'
    const apiEmail = optString(req.body.apiEmail, 'apiEmail', 254)
    const apiPassword = optString(req.body.apiPassword, 'apiPassword', 200)
    const apiToken = optString(req.body.apiToken, 'apiToken', 500)
    const trackingUrlTemplate = optString(req.body.trackingUrlTemplate, 'trackingUrlTemplate', 500)
    const enabledRaw = req.body.enabled

    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ slug: req.tenant!.slug })
    if (!tenant) {
      res.status(404).json({ error: 'Store not found.' })
      return
    }
    if (!tenant.courierIntegration) tenant.courierIntegration = {}
    tenant.courierIntegration.provider = provider
    if (apiEmail !== undefined) tenant.courierIntegration.apiEmail = apiEmail
    if (apiPassword) tenant.courierIntegration.apiPassword = apiPassword
    if (apiToken) tenant.courierIntegration.apiToken = apiToken
    if (trackingUrlTemplate !== undefined) tenant.courierIntegration.trackingUrlTemplate = trackingUrlTemplate
    if (typeof enabledRaw === 'boolean') tenant.courierIntegration.enabled = enabledRaw

    tenant.markModified('courierIntegration')
    await tenant.save()
    const c = tenant.courierIntegration
    res.json({
      provider: c.provider || 'manual',
      apiEmail: c.apiEmail || '',
      enabled: Boolean(c.enabled),
      trackingUrlTemplate: c.trackingUrlTemplate || '',
      hasPassword: Boolean(c.apiPassword),
      hasToken: Boolean(c.apiToken),
    })
  } catch (err) {
    sendError(res, err, 'Could not save courier settings.', 'settings courier put')
  }
})

/**
 * Create a Razorpay order using the tenant's own keys so checkout funds go to the merchant.
 * Body mirrors POST /orders items + address so the amount matches the final order.
 */
router.post('/checkout/razorpay-order', checkoutLimiter, async (req: Request, res: Response) => {
  if (req.tenant!.status === 'read_only') {
    res.status(403).json({ error: 'This store is not taking new orders right now.', readOnly: true })
    return
  }
  try {
    const keys = tenantStorePaymentKeys(req.tenant)
    if (!keys.enabled) {
      res.status(400).json({ error: 'Online payments are not configured for this store yet.' })
      return
    }
    const body = req.body
    if (!isPlainObject(body)) throw new ValidationError('Request body must be a JSON object.')
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
      throw new ValidationError('An order needs between 1 and 50 items.')
    }

    const Product = req.tenantDb!.Product
    const lines = new Map<number, number>()
    for (let i = 0; i < body.items.length; i++) {
      const raw = body.items[i]
      if (!isPlainObject(raw)) throw new ValidationError(`items[${i}] is invalid.`)
      const productId = reqNumber(raw.productId ?? raw.id, `items[${i}].productId`, { min: 1, integer: true })
      const quantity = reqNumber(raw.quantity, `items[${i}].quantity`, { min: 1, max: 99, integer: true })
      lines.set(productId, (lines.get(productId) || 0) + quantity)
    }
    const products = new Map(
      (await Product.find({ id: { $in: [...lines.keys()] } })).map((p) => [p.id, p]),
    )
    let subtotal = 0
    for (const [productId, quantity] of lines) {
      const product = products.get(productId)
      if (!product) {
        res.status(400).json({ error: 'One of the products in your cart is no longer available.', productId })
        return
      }
      subtotal += product.price * quantity
    }

    const theme: Record<string, any> = (await req.tenantDb!.ThemeConfig.findOne())?.toObject() || req.tenant!.theme || {}
    const code = optString(body.discountCode, 'discountCode', 40)?.toUpperCase()
    const storeCode = String(theme.discountCode || '').toUpperCase()
    const percent = Math.min(Math.max(Number(theme.discountPercent) || 0, 0), 90)
    const discount = code && storeCode && code === storeCode ? Math.round((subtotal * percent) / 100) : 0
    const threshold = Number(theme.freeShippingThreshold ?? 999)
    const fee = Number(theme.shippingFee ?? 70)
    const shipping = fee <= 0 || subtotal >= threshold ? 0 : fee
    const total = Math.max(subtotal - discount + shipping, 0)
    if (total <= 0) throw new ValidationError('Order total must be greater than zero for online payment.')

    const amountPaise = Math.round(total * 100)
    const receipt = `o_${String(req.tenant!.slug).slice(0, 10)}_${Date.now()}`.slice(0, 40)
    const order = await createRazorpayOrderWithKeys(
      { keyId: keys.keyId, keySecret: keys.keySecret },
      {
        amountPaise,
        receipt,
        notes: {
          product: 'tenant_storefront_order',
          slug: String(req.tenant!.slug),
        },
      },
    )

    res.status(201).json({
      keyId: keys.keyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency || 'INR',
      subtotal,
      discount,
      shipping,
      total,
      mode: keys.keyId.startsWith('rzp_live') ? 'live' : 'test',
    })
  } catch (err) {
    sendError(res, err, 'Could not start online payment.', 'checkout razorpay order')
  }
})

// ====================================================================
// TENANT SUBSCRIPTION BILLING (Razorpay — pay from dashboard after approval)
// No auto-pay at signup. Free apply → Super Admin approve → trial → pay here.
// ====================================================================

router.get('/billing', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    await syncSubscriptionStatuses()
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const tenant = await Tenant.findOne({ slug: req.tenant!.slug })
    if (!tenant) {
      res.status(404).json({ error: 'Store not found.' })
      return
    }
    const cfg = await getPlatformPaymentConfig()
    res.json({
      ...billingSummary(tenant),
      razorpayKeyId: cfg.razorpayKeyId,
      upiVpa: cfg.upiVpa,
      mode: cfg.razorpayKeyId.startsWith('rzp_live') ? 'live' : 'test',
    })
  } catch (err) {
    sendError(res, err, 'Could not load billing.', 'billing get')
  }
})

router.post('/billing/subscribe-order', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const slug = req.tenant!.slug
    const tenant = await Tenant.findOne({ slug })
    if (!tenant) {
      res.status(404).json({ error: 'Store not found.' })
      return
    }

    const cycle =
      optString(req.body?.cycle, 'cycle', 20) === 'yearly'
        ? 'yearly'
        : tenant.subscription?.cycle === 'yearly'
          ? 'yearly'
          : 'monthly'
    if (tenant.subscription) tenant.subscription.cycle = cycle

    const priced = pricedSubscriptionForTenant(tenant)
    if (priced.amountPaise <= 0) {
      res.json({
        free: true,
        plan: priced.plan,
        label: priced.label,
        cycle,
        message: 'Enterprise Plus is billed by contract — contact Orvexa sales.',
      })
      return
    }

    const receipt = `t_${String(slug).slice(0, 12)}_${Date.now()}`.slice(0, 40)
    const order = await createRazorpayOrder({
      amountPaise: priced.amountPaise,
      receipt,
      notes: {
        product: 'orvexa_tenant_subscription',
        slug: String(slug),
        plan: priced.plan,
        cycle,
      },
    })
    const cfg = await getPlatformPaymentConfig()
    res.status(201).json({
      free: false,
      keyId: cfg.razorpayKeyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      plan: priced.plan,
      label: priced.label,
      cycle,
      amountExTax: priced.amountExTax,
      tax: priced.tax,
      total: priced.total,
      needsPayment: subscriptionNeedsPayment(tenant),
    })
  } catch (err) {
    sendError(res, err, 'Could not start subscription payment.', 'billing order')
  }
})

router.post('/billing/verify', ...ownerOfTenant, async (req: Request, res: Response) => {
  try {
    if (!isPlainObject(req.body)) throw new ValidationError('Request body must be a JSON object.')
    const orderId = optString(req.body.razorpay_order_id ?? req.body.orderId, 'razorpay_order_id', 80)
    const paymentId = optString(req.body.razorpay_payment_id ?? req.body.paymentId, 'razorpay_payment_id', 80)
    const signature = optString(req.body.razorpay_signature ?? req.body.signature, 'razorpay_signature', 200)
    if (!orderId || !paymentId || !signature) {
      throw new ValidationError('Razorpay order id, payment id and signature are required.')
    }

    const ok = await verifyRazorpaySignature({ orderId, paymentId, signature })
    if (!ok) {
      res.status(400).json({ error: 'Payment signature could not be verified.' })
      return
    }

    const masterDb = await connectMasterDatabase()
    const Tenant = getTenantModel(masterDb)
    const slug = req.tenant!.slug
    const tenant = await Tenant.findOne({ slug })
    if (!tenant) {
      res.status(404).json({ error: 'Store not found.' })
      return
    }

    const cycle = tenant.subscription?.cycle === 'yearly' ? 'yearly' : 'monthly'
    const priced = pricedSubscriptionForTenant(tenant)
    const updated = await applyTenantSubscriptionPayment({
      slug,
      orderId,
      paymentId,
      plan: priced.plan,
      cycle,
      totalInr: priced.total,
    })

    res.json({
      ok: true,
      orderId,
      paymentId,
      billing: updated ? billingSummary(updated) : null,
    })
  } catch (err) {
    sendError(res, err, 'Could not verify subscription payment.', 'billing verify')
  }
})

// Unknown store routes return JSON 404 rather than falling through.
router.use((_req: Request, res: Response, _next: NextFunction) => {
  res.status(404).json({ error: 'Not found' })
})

export default router
