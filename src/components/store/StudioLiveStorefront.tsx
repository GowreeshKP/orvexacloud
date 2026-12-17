import { useEffect, useMemo, useState } from 'react'
import { Storefront, storefrontHead } from '@orvexa/storefront-ui'
import { fromOrvexaProducts, type Theme } from '@orvexa/theme'
import '@orvexa/storefront-ui/storefront.css'
import { apiClient } from '@/api/client'
import type { TenantConfig } from '@/types/tenant'
import StudioLiveCommerce from '@/components/store/StudioLiveCommerce'

type PageId = 'home' | 'product' | 'collection' | 'about' | 'contact'

function parsePage(pathname: string, slug: string): { page: PageId; productHandle?: string; collectionHandle?: string; basePath: string } {
  const parts = pathname.split('/').filter(Boolean)
  const slugIdx = parts[0] === slug ? 0 : parts[0] === 't' && parts[1] === slug ? 1 : -1
  const basePath = slugIdx === 1 ? `/t/${slug}` : slugIdx === 0 ? `/${slug}` : ''
  const rest = slugIdx >= 0 ? parts.slice(slugIdx + 1) : parts

  if (rest[0] === 'products' && rest[1]) return { page: 'product', productHandle: rest[1], basePath }
  if (rest[0] === 'collections' && rest[1]) {
    return { page: 'collection', collectionHandle: rest[1] === 'all' ? undefined : rest[1], basePath }
  }
  if (rest[0] === 'pages' && rest[1] === 'about') return { page: 'about', basePath }
  if (rest[0] === 'pages' && rest[1] === 'contact') return { page: 'contact', basePath }
  if (rest[0] === 'about') return { page: 'about', basePath }
  if (rest[0] === 'contact') return { page: 'contact', basePath }
  return { page: 'home', basePath }
}

function readStoreCache(slug: string): { theme: Theme; products: any[] } | null {
  try {
    const raw = sessionStorage.getItem(`orvexa_sf_cache_${slug}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { theme?: Theme; products?: any[]; ts?: number }
    if (!parsed?.theme || !Array.isArray(parsed.products)) return null
    if (Date.now() - (parsed.ts || 0) > 5 * 60_000) return null
    return { theme: parsed.theme, products: parsed.products }
  } catch {
    return null
  }
}

function writeStoreCache(slug: string, theme: Theme, products: any[]) {
  try {
    sessionStorage.setItem(`orvexa_sf_cache_${slug}`, JSON.stringify({ theme, products, ts: Date.now() }))
  } catch {
    // storage quota / disabled
  }
}

/**
 * Renders a published Storefront Studio theme from the tenant theme document
 * (embedded editor publish) — no external STUDIO_URL required.
 */
export default function StudioLiveStorefront({
  tenant,
  onUnavailable,
}: {
  tenant: TenantConfig
  onUnavailable?: () => void
}) {
  const cached = useMemo(() => readStoreCache(tenant.slug), [tenant.slug])
  const [theme, setTheme] = useState<Theme | null>(() => cached?.theme || null)
  const [products, setProducts] = useState<any[]>(() => cached?.products || [])
  const [loading, setLoading] = useState(() => !cached)
  const [pathname, setPathname] = useState<string>(() =>
    typeof window !== 'undefined' ? window.location.pathname : '/',
  )
  const route = useMemo(() => parsePage(pathname, tenant.slug), [pathname, tenant.slug])

  // Instant SPA navigation for internal storefront links (avoids full page reload & API refetch).
  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname)
    const onLinkClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as HTMLElement | null)?.closest?.<HTMLAnchorElement>('a[href]')
      if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return
      const href = anchor.getAttribute('href') || ''
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return
      // Let StudioLiveCommerce handle bag / wishlist / account drawers directly.
      if (
        anchor.getAttribute('aria-label') === 'Bag' ||
        anchor.getAttribute('aria-label') === 'Wishlist' ||
        anchor.getAttribute('aria-label') === 'Account' ||
        href.includes('/wishlist') ||
        href.includes('/account')
      ) {
        return
      }
      let url: URL
      try {
        url = new URL(anchor.href, window.location.origin)
      } catch {
        return
      }
      if (url.origin !== window.location.origin) return
      const nextPath = url.pathname
      // Only intercept routes inside this tenant storefront.
      if (route.basePath && !nextPath.startsWith(route.basePath)) return
      event.preventDefault()
      if (nextPath !== window.location.pathname) {
        window.history.pushState({}, '', nextPath + url.search + url.hash)
        setPathname(nextPath)
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
      }
    }
    window.addEventListener('popstate', onPopState)
    document.addEventListener('click', onLinkClick)
    return () => {
      window.removeEventListener('popstate', onPopState)
      document.removeEventListener('click', onLinkClick)
    }
  }, [route.basePath])

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        // Always fetch ThemeConfig so Publish is visible without waiting for resolve cache.
        const [catalog, themeDoc] = await Promise.all([
          apiClient.getProducts(tenant.slug, undefined, undefined, { lite: true }).catch(() => []),
          apiClient.getTheme(tenant.slug, { lite: true }).catch(() => null),
        ])
        if (cancelled) return
        const fromTenant =
          (tenant.theme as { studioPublished?: Theme } | undefined)?.studioPublished || null
        const fromDoc = (themeDoc as { studioPublished?: Theme } | null)?.studioPublished || null
        const published = fromDoc || fromTenant
        if (!published) {
          onUnavailable?.()
          setLoading(false)
          return
        }
        const list = Array.isArray(catalog) ? catalog : []
        setTheme(published)
        setProducts(list)
        writeStoreCache(tenant.slug, published, list)
      } catch {
        if (!cancelled && !cached) onUnavailable?.()
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    // Soft refresh on focus (no loading spinner) so Publish shows up without spamming the API.
    let last = Date.now()
    const onFocus = () => {
      if (Date.now() - last < 30_000) return
      last = Date.now()
      void load()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
    }
  }, [tenant.slug, tenant.storefrontStudioEnabled, tenant.storefrontThemeVersion, tenant.theme, onUnavailable, cached])

  useEffect(() => {
    if (!theme) return
    const head = storefrontHead(theme, fromOrvexaProducts(tenant.slug, products, { zeroStockMeans: 'sold-out' }), route.page, {
      productHandle: route.productHandle,
      collectionHandle: route.collectionHandle,
    })
    document.title = head.title
    let link = document.querySelector<HTMLLinkElement>('link[data-oxs-fonts="1"]')
    if (!link) {
      link = document.createElement('link')
      link.rel = 'stylesheet'
      link.dataset.oxsFonts = '1'
      document.head.appendChild(link)
    }
    link.href = head.fontHref
  }, [theme, products, tenant.slug, route.page, route.productHandle, route.collectionHandle])

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-stone-50">
        <div className="w-8 h-8 border-2 border-black/20 border-t-black rounded-full animate-spin" />
      </div>
    )
  }

  if (!theme) return null

  const catalog = fromOrvexaProducts(tenant.slug, products, { zeroStockMeans: 'sold-out' })

  return (
    <StudioLiveCommerce slug={tenant.slug} tenantId={tenant.id} products={catalog.products} pathname={pathname}>
      <Storefront
        theme={theme}
        catalog={catalog}
        page={route.page}
        basePath={route.basePath}
        productHandle={route.productHandle}
        collectionHandle={route.collectionHandle}
        mode="live"
      />
    </StudioLiveCommerce>
  )
}

export function shouldUseStudioStorefront(tenant: TenantConfig | null | undefined): boolean {
  if (!tenant) return false
  if (tenant.storefrontMode === 'handbuilt' || tenant.plan === 'enterprise') return false
  const published = (tenant.theme as { studioPublished?: unknown } | undefined)?.studioPublished
  return Boolean(tenant.storefrontStudioEnabled || tenant.storefrontThemeVersion || published)
}
