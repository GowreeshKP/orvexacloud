import type { Model } from 'mongoose'
import { planUsesHandBuiltSite } from '../config/plans.js'
import type { IProduct } from '../models/tenant/Product.js'
import type { IOrder, IOrderItem } from '../models/tenant/Order.js'

export interface HandbuiltTenant {
  slug: string
  plan?: string
  enterpriseSiteStatus?: string
  enterpriseSiteUrl?: string
}

interface SiteSize {
  g: number
  price: number
}

interface SiteProduct {
  slug: string
  name: string
  form?: string
  short?: string
  badge?: string
  image?: string
  defaultSize?: number
  available?: boolean
  sizes: SiteSize[]
}

interface SiteBundle {
  slug: string
  name: string
  items: string[]
  price: number
  note?: string
}

export interface SiteCatalog {
  products: SiteProduct[]
  bundles: SiteBundle[]
}

const SEED_STOCK = 25

export function isLiveHandbuiltTenant(tenant: HandbuiltTenant | undefined): boolean {
  return Boolean(
    tenant &&
      planUsesHandBuiltSite(tenant.plan) &&
      tenant.enterpriseSiteStatus === 'live' &&
      tenant.enterpriseSiteUrl,
  )
}

function siteOrigin(tenant: HandbuiltTenant): string | null {
  try {
    const site = new URL(String(tenant.enterpriseSiteUrl || ''))
    if (site.protocol !== 'https:') return null
    return site.origin
  } catch {
    return null
  }
}

function asSizes(raw: unknown): SiteSize[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((row) => {
      if (!row || typeof row !== 'object') return null
      const item = row as Record<string, unknown>
      const g = Number(item.g)
      const price = Number(item.price)
      if (!Number.isFinite(g) || g <= 0 || !Number.isFinite(price) || price <= 0) return null
      return { g, price }
    })
    .filter((row): row is SiteSize => Boolean(row))
}

export async function fetchSiteCatalog(tenant: HandbuiltTenant): Promise<SiteCatalog | null> {
  const origin = siteOrigin(tenant)
  if (!origin) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetch(`${origin}/api/site-catalog`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) return null
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || !Array.isArray(body.products)) return null
    const products = body.products
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
      .map((row) => ({
        slug: String(row.slug || '').trim(),
        name: String(row.name || '').trim(),
        form: String(row.form || '').trim(),
        short: String(row.short || '').trim(),
        badge: String(row.badge || '').trim(),
        image: String(row.image || '').trim(),
        defaultSize: Number(row.defaultSize) || undefined,
        available: row.available === true,
        sizes: asSizes(row.sizes),
      }))
      .filter((row) => row.slug && row.name && row.sizes.length > 0)
    const bundles = Array.isArray(body.bundles)
      ? body.bundles
          .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
          .map((row) => ({
            slug: String(row.slug || '').trim(),
            name: String(row.name || '').trim(),
            items: Array.isArray(row.items) ? row.items.map((item) => String(item || '').trim()).filter(Boolean) : [],
            price: Number(row.price) || 0,
            note: String(row.note || '').trim(),
          }))
          .filter((row) => row.slug && row.name && row.items.length > 0 && row.price > 0)
      : []
    if (products.length === 0) return null
    return { products, bundles }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function imageUrl(origin: string, image: string | undefined): string {
  if (!image) return ''
  if (/^https:\/\//i.test(image)) return image
  return `${origin}/media/${image}-800.jpg`
}

async function nextProductId(Product: Model<IProduct>): Promise<number> {
  const highest = await Product.findOne().sort({ id: -1 }).select('id').lean()
  return (highest?.id || 0) + 1
}

async function refreshBundleStock(Product: Model<IProduct>): Promise<void> {
  const [spices, bundles] = await Promise.all([
    Product.find({ siteKind: 'product' }).select('siteSlug stockCount').lean(),
    Product.find({ siteKind: 'bundle' }).select('id bundleItems').lean(),
  ])
  const stockBySlug = new Map(spices.map((row) => [String(row.siteSlug || ''), Math.max(0, Number(row.stockCount) || 0)]))
  for (const bundle of bundles) {
    const items = Array.isArray(bundle.bundleItems) ? bundle.bundleItems : []
    const stock = items.length ? Math.min(...items.map((slug) => stockBySlug.get(slug) ?? 0)) : 0
    await Product.updateOne({ id: bundle.id }, { $set: { stockCount: stock } })
  }
}

/** Keep the tenant catalog identical to the connected hand-built site. Stock already set by the tenant is preserved. */
export async function syncHandbuiltCatalog(tenant: HandbuiltTenant, Product: Model<IProduct>): Promise<boolean> {
  if (!isLiveHandbuiltTenant(tenant)) return false
  const catalog = await fetchSiteCatalog(tenant)
  if (!catalog) return false
  const origin = siteOrigin(tenant)
  if (!origin) return false

  const keep = new Set<string>()
  for (const product of catalog.products) {
    const siteSlug = product.slug
    keep.add(siteSlug)
    const defaultSize = product.sizes.find((size) => size.g === product.defaultSize) || product.sizes[0]
    const fields = {
      name: product.name,
      category: 'spices',
      price: defaultSize.price,
      priceFormatted: `₹${defaultSize.price.toLocaleString('en-IN')}`,
      sizes: product.sizes.map((size) => `${size.g} g`),
      imgMain: imageUrl(origin, product.image),
      images: product.image ? [imageUrl(origin, product.image)] : [],
      desc: product.short || product.form || product.name,
      fabricTech: product.form || 'Spice',
      fabricDesc: product.short || '',
      badge: product.badge || undefined,
      siteSlug,
      siteKind: 'product' as const,
      bundleItems: [],
      colors: [],
    }
    const existing = await Product.findOne({ siteSlug }).select('id').lean()
    if (existing) {
      await Product.updateOne({ id: existing.id }, { $set: fields })
    } else {
      await Product.create({
        ...fields,
        id: await nextProductId(Product),
        stockCount: product.available ? SEED_STOCK : 0,
        rating: 5,
        reviewsCount: 0,
      })
    }
  }

  for (const bundle of catalog.bundles) {
    const siteSlug = `bundle:${bundle.slug}`
    keep.add(siteSlug)
    const fields = {
      name: bundle.name,
      category: 'bundles',
      price: bundle.price,
      priceFormatted: `₹${bundle.price.toLocaleString('en-IN')}`,
      sizes: ['Gift box'],
      imgMain: '',
      images: [],
      desc: bundle.note || bundle.name,
      fabricTech: 'Bundle',
      fabricDesc: bundle.note || '',
      siteSlug,
      siteKind: 'bundle' as const,
      bundleItems: bundle.items,
      colors: [],
    }
    const existing = await Product.findOne({ siteSlug }).select('id').lean()
    if (existing) {
      await Product.updateOne({ id: existing.id }, { $set: fields })
    } else {
      await Product.create({
        ...fields,
        id: await nextProductId(Product),
        stockCount: 0,
        rating: 5,
        reviewsCount: 0,
      })
    }
  }

  await Product.deleteMany({ siteSlug: { $nin: [...keep] } })
  await refreshBundleStock(Product)
  return true
}

export async function handbuiltStockPayload(Product: Model<IProduct>) {
  await refreshBundleStock(Product)
  const rows = await Product.find({ siteSlug: { $gt: '' } }).select('siteSlug siteKind stockCount bundleItems').lean()
  const products: Record<string, { stockCount: number; available: boolean }> = {}
  const bundles: Record<string, { stockCount: number; available: boolean }> = {}
  for (const row of rows) {
    const stockCount = Math.max(0, Number(row.stockCount) || 0)
    const entry = { stockCount, available: stockCount > 0 }
    if (row.siteKind === 'bundle') bundles[String(row.siteSlug || '').replace(/^bundle:/, '')] = entry
    else products[String(row.siteSlug || '')] = entry
  }
  return { products, bundles }
}

function spiceSlugFromItem(item: { key?: unknown; name?: unknown; size?: unknown }): { kind: 'product' | 'bundle'; slug: string } | null {
  const key = String(item.key || '')
  if (key.startsWith('bundle|')) return { kind: 'bundle', slug: key.slice('bundle|'.length) }
  if (key.includes('|')) return { kind: 'product', slug: key.split('|')[0] }
  return null
}

export async function attachHandbuiltProductIds(
  Product: Model<IProduct>,
  items: Array<IOrderItem & { key?: string }>,
): Promise<IOrderItem[]> {
  const catalog = await Product.find({ siteSlug: { $gt: '' } }).select('id name siteSlug siteKind').lean()
  return items.map((item) => {
    const parsed = spiceSlugFromItem(item)
    const match = parsed
      ? catalog.find((row) =>
          parsed.kind === 'bundle' ? row.siteSlug === `bundle:${parsed.slug}` : row.siteSlug === parsed.slug,
        )
      : catalog.find((row) => row.siteKind === 'product' && row.name === item.name)
    return {
      productId: match?.id,
      name: item.name,
      price: item.price,
      quantity: item.quantity,
      size: item.size,
      image: item.image || '',
    }
  })
}

async function decrementProduct(Product: Model<IProduct>, productId: number, quantity: number): Promise<void> {
  const updated = await Product.updateOne({ id: productId, stockCount: { $gte: quantity } }, { $inc: { stockCount: -quantity } })
  if (updated.modifiedCount === 0) {
    await Product.updateOne({ id: productId }, { $set: { stockCount: 0 } })
  }
}

/** Reduce tenant stock after a paid hand-built order. Payment is already captured, so stock never blocks saving the order. */
export async function decrementHandbuiltStock(Product: Model<IProduct>, items: IOrderItem[]): Promise<void> {
  for (const item of items) {
    if (!item.productId) continue
    const product = await Product.findOne({ id: item.productId }).select('id siteKind bundleItems').lean()
    if (!product) continue
    if (product.siteKind === 'bundle') {
      const spices = await Product.find({ siteSlug: { $in: product.bundleItems || [] }, siteKind: 'product' }).select('id').lean()
      for (const spice of spices) await decrementProduct(Product, spice.id, item.quantity)
    } else {
      await decrementProduct(Product, product.id, item.quantity)
    }
  }
  await refreshBundleStock(Product)
}

/** Apply stock for paid hand-built orders that arrived before the tenant catalog was ready. */
export async function reconcileHandbuiltOrders(Product: Model<IProduct>, Order: Model<IOrder>): Promise<void> {
  const pending = await Order.find({
    stockApplied: { $ne: true },
    status: { $ne: 'Cancelled' },
    'timeline.desc': { $regex: 'hand-built site' },
  })
  for (const order of pending) {
    const items = await attachHandbuiltProductIds(
      Product,
      order.items.map((item) => ({
        productId: item.productId,
        name: item.name,
        price: item.price,
        quantity: item.quantity,
        size: item.size,
        image: item.image || '',
      })),
    )
    if (!items.some((item) => item.productId)) continue
    order.items = items
    await decrementHandbuiltStock(Product, items)
    order.stockApplied = true
    await order.save()
  }
}

export async function restoreHandbuiltStock(Product: Model<IProduct>, items: IOrderItem[]): Promise<void> {
  for (const item of items) {
    if (!item.productId) continue
    const product = await Product.findOne({ id: item.productId }).select('id siteKind bundleItems').lean()
    if (!product) continue
    if (product.siteKind === 'bundle') {
      const spices = await Product.find({ siteSlug: { $in: product.bundleItems || [] }, siteKind: 'product' }).select('id').lean()
      for (const spice of spices) await Product.updateOne({ id: spice.id }, { $inc: { stockCount: item.quantity } })
    } else {
      await Product.updateOne({ id: product.id }, { $inc: { stockCount: item.quantity } })
    }
  }
  await refreshBundleStock(Product)
}
