import crypto from 'crypto'
import type { Request } from 'express'

const DATA_URL = /^data:(image\/(?:png|jpe?g|webp|gif|avif));base64,([A-Za-z0-9+/=]+)$/

export function mediaHash(dataUrl: string): string {
  return crypto.createHash('sha256').update(dataUrl).digest('hex').slice(0, 24)
}

export function parseDataUrl(value: string): { mime: string; buffer: Buffer } | null {
  const match = DATA_URL.exec(value.trim())
  if (!match) return null
  try {
    return { mime: match[1], buffer: Buffer.from(match[2], 'base64') }
  } catch {
    return null
  }
}

export function isDataImage(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('data:image/')
}

/** Absolute media URL so <img> works on Cloudflare hosts and Render fallback. */
export function mediaUrl(req: Request, slug: string, hash: string): string {
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim()
  const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim()
  const path = `/api/stores/${encodeURIComponent(slug)}/media/${hash}`
  return host ? `${proto}://${host}${path}` : path
}

export function rewriteDataImages<T>(value: T, req: Request, slug: string): T {
  return rewriteNode(value, req, slug) as T
}

function rewriteNode(value: unknown, req: Request, slug: string): unknown {
  if (isDataImage(value)) return mediaUrl(req, slug, mediaHash(value))
  if (Array.isArray(value)) return value.map((item) => rewriteNode(item, req, slug))
  if (value && typeof value === 'object') {
    const maybeJson = value as { toJSON?: () => unknown }
    if (typeof maybeJson.toJSON === 'function') return maybeJson.toJSON()
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    const out: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[key] = rewriteNode(nested, req, slug)
    }
    return out
  }
  return value
}

export function collectDataImages(value: unknown, into = new Map<string, string>()): Map<string, string> {
  if (isDataImage(value)) {
    into.set(mediaHash(value), value)
    return into
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDataImages(item, into)
    return into
  }
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) collectDataImages(nested, into)
  }
  return into
}
