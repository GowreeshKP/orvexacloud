// --- Orvexa Tech Express Application ---
// Pure app configuration — no listen() call so it can be used
// both by the local dev server (index.ts) and the Vercel serverless handler (api/index.ts)

import express, { type NextFunction, type Request, type Response } from 'express'
import cors from 'cors'
import rateLimit from 'express-rate-limit'
import masterRoutes from './routes/masterRoutes.js'
import storeRoutes from './routes/storeRoutes.js'
import authRoutes from './routes/authRoutes.js'
import publicRoutes from './routes/publicRoutes.js'
import publicPaymentRoutes from './routes/publicPaymentRoutes.js'
import studioWebhook from './routes/studioWebhook.js'
import { emailConfigured } from './services/mailer.js'
import { PLATFORM_ROOT_DOMAIN } from './config/plans.js'
import { hostLookupKeys } from './lib/hosts.js'
import { compression } from './middleware/compression.js'

class CorsRejected extends Error {}

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(compression())

  // Cloudflare Pages/Worker → Render is two hops. Default 2 on Render so req.ip is the browser,
  // not the shared Worker egress (that single bucket caused recurring login 429s for everyone).
  const trustProxy = Number(
    process.env.TRUST_PROXY ?? (process.env.RENDER ? 2 : process.env.VERCEL ? 1 : 0),
  )
  if (trustProxy > 0) app.set('trust proxy', trustProxy)

  /** Prefer real browser IP from CF / XFF; never key all visitors on one Worker egress address. */
  const clientIpKey = (req: Request): string => {
    const cf = String(req.get('cf-connecting-ip') || req.get('x-real-ip') || '').trim()
    if (cf) return cf
    const xff = String(req.get('x-forwarded-for') || '')
      .split(',')
      .map((p) => p.trim())
      .find(Boolean)
    if (xff) return xff
    return req.ip || req.socket.remoteAddress || 'unknown'
  }
  const rateKeyOpts = {
    keyGenerator: (req: Request) => clientIpKey(req),
    // Custom keyGenerator reads XFF itself; disable the built-in XFF validator warning.
    validate: { xForwardedForHeader: false },
  } as const
  /** Auth buckets are per IP + login id so one office NAT / shared proxy cannot lock every account. */
  const authRateKey = (req: Request): string => {
    const id = String(
      (req.body && (req.body.loginId || req.body.email || req.body.username)) || '',
    )
      .trim()
      .toLowerCase()
      .slice(0, 80)
    return `${clientIpKey(req)}:${id || req.path || 'auth'}`
  }

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site')
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
    }
    next()
  })

  // Allowed origins — extend via CORS_ORIGIN env var (comma-separated). Vercel preview
  // deployments are only trusted when CORS_ALLOW_VERCEL_PREVIEWS=true: any Vercel user can
  // create a *.vercel.app site.
  const allowedOrigins = (
    process.env.CORS_ORIGIN ||
    `http://localhost:5173,http://localhost:8443,https://${PLATFORM_ROOT_DOMAIN},https://www.${PLATFORM_ROOT_DOMAIN},https://app.${PLATFORM_ROOT_DOMAIN}`
  )
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
  const allowVercelPreviews = process.env.CORS_ALLOW_VERCEL_PREVIEWS === 'true'
  let customHostCache = { at: 0, values: new Set<string>() }
  async function originAllowed(origin: string): Promise<boolean> {
    if (
      allowedOrigins.includes(origin) ||
      (allowedOrigins.includes('*') && process.env.NODE_ENV !== 'production') ||
      (allowVercelPreviews && /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin))
    ) {
      return true
    }
    let host = ''
    try {
      host = new URL(origin).hostname.toLowerCase()
    } catch {
      return false
    }
    if (host === PLATFORM_ROOT_DOMAIN || host === `www.${PLATFORM_ROOT_DOMAIN}` || host.endsWith(`.${PLATFORM_ROOT_DOMAIN}`)) {
      return true
    }
    const now = Date.now()
    if (now - customHostCache.at > 60_000) {
      try {
        const { connectMasterDatabase } = await import('./config/db.js')
        const { getTenantModel } = await import('./models/master/Tenant.js')
        const db = await connectMasterDatabase()
        const rows = await getTenantModel(db).find({ customDomain: { $gt: '' } }).select('customDomain').lean()
        const values = new Set<string>()
        for (const row of rows) {
          for (const h of hostLookupKeys(String((row as { customDomain?: string }).customDomain || ''))) values.add(h)
        }
        customHostCache = { at: now, values }
      } catch {
        customHostCache = { at: now, values: customHostCache.values }
      }
    }
    const bare = host.startsWith('www.') ? host.slice(4) : host
    return customHostCache.values.has(host) || customHostCache.values.has(bare)
  }

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true)
          return
        }
        originAllowed(origin).then((ok) => {
          if (ok) callback(null, true)
          else callback(new CorsRejected('Origin not allowed'))
        }).catch(() => callback(new CorsRejected('Origin not allowed')))
      },
      credentials: true,
      exposedHeaders: ['X-Total-Count'],
    })
  )

  // Automated test suites only; ignored in production.
  const skip = () => process.env.DISABLE_RATE_LIMITS === 'true' && process.env.NODE_ENV !== 'production'
  const isPreflight = (req: Request) => req.method === 'OPTIONS'
  const isCredentialAuthPath = (path: string) =>
    path.includes('/api/auth/') &&
    /\/(login|forgot-password|reset-password|change-password|bootstrap)(\?|$)/.test(path)

  // Global rate limit — storefront + admin + probes often share one office/NAT IP.
  // AUTH_RATE_LIMIT_MAX / API_RATE_LIMIT_MAX = 0 disables that limiter (production login must stay usable).
  const parseLimit = (raw: string | undefined, fallback: number) => {
    if (raw === undefined || raw === '') return fallback
    const n = Number(raw)
    if (!Number.isFinite(n)) return fallback
    return Math.floor(n)
  }
  const globalMax = parseLimit(process.env.API_RATE_LIMIT_MAX, 100000)
  // Production default: auth login is never rate-limited (Worker egress + office NAT kept locking everyone out).
  const authMax = parseLimit(
    process.env.AUTH_RATE_LIMIT_MAX,
    process.env.NODE_ENV === 'production' ? 0 : 500,
  )

  const globalLimiter = rateLimit({
    ...rateKeyOpts,
    windowMs: 15 * 60 * 1000,
    max: globalMax <= 0 ? 10_000_000 : globalMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down and try again later.' },
    // Bootstrap + health + audit + login must never burn (or be burned by) the shared budget.
    skip: (req) => {
      if (skip() || globalMax <= 0 || isPreflight(req)) return true
      const path = req.originalUrl || req.path || ''
      if (path.includes('/api/health')) return true
      if (path.includes('/api/public/resolve')) return true
      if (path.includes('/api/public/slug-available')) return true
      if (isCredentialAuthPath(path)) return true
      return req.method === 'POST' && path.includes('/admin/audit-logs')
    },
  })

  // Credential endpoints — off by default in production. When enabled, key per IP + login id.
  const authLimiter = rateLimit({
    ...rateKeyOpts,
    keyGenerator: authRateKey,
    skip: (req) => skip() || authMax <= 0 || isPreflight(req),
    windowMs: 15 * 60 * 1000,
    max: authMax <= 0 ? 10_000_000 : authMax,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts. Please wait 15 minutes before trying again.' },
  })
  const credentialPaths = /\/(login|forgot-password|reset-password|change-password|bootstrap)$/

  // Soft ceiling only — resolve is the store bootstrap path and must stay available in production.
  const publicReadLimiter = rateLimit({
    ...rateKeyOpts,
    skip: (req) => skip() || isPreflight(req),
    windowMs: 60 * 1000,
    max: Number(process.env.PUBLIC_READ_RATE_LIMIT_MAX || 2000),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please retry shortly.' },
  })
  // Signup connector writes only — do not stack this onto GET resolve/slug-available.
  const publicWriteLimiter = rateLimit({
    ...rateKeyOpts,
    skip: (req) => skip() || req.method === 'GET' || req.method === 'HEAD' || isPreflight(req),
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please retry shortly.' },
  })

  // Ensure browser CORS still works when a limiter (or upstream) returns 429.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = String(req.get('origin') || '')
    if (!origin) {
      next()
      return
    }
    void originAllowed(origin).then((ok) => {
      if (ok) {
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.setHeader('Access-Control-Allow-Credentials', 'true')
        res.setHeader('Vary', 'Origin')
      }
      next()
    }).catch(() => next())
  })

  app.use(globalLimiter)
  // Must precede express.json(): signup signatures are verified against the raw body bytes.
  // Resolve is exempt from the stacked read limiter — edge cache + client cache handle abuse.
  app.use('/api/public/slug-available', publicReadLimiter)
  app.use('/api/public', publicWriteLimiter, publicRoutes)
  // Studio publish webhook must see the raw body for HMAC verification.
  app.use('/api/webhooks/studio', express.raw({ type: 'application/json' }), studioWebhook)
  // Product images may be inline data URLs (≤ ~1.5 MB each); nothing legitimate needs more.
  app.use(express.json({ limit: '5mb' }))
  app.use(express.urlencoded({ extended: false, limit: '100kb' }))

  // Plan checkout for marketing applicants (needs JSON body; mounted after parser).
  app.use('/api/public/payments', publicWriteLimiter, publicPaymentRoutes)

  // Health check
  app.get('/api/health', (_req: Request, res: Response) => {
    const mailOn = emailConfigured()
    res.json({
      status: 'healthy',
      platform: 'Orvexa Tech Multi-Tenant Engine',
      timestamp: new Date().toISOString(),
      runtime: process.env.VERCEL ? 'vercel-serverless' : 'node',
      signupIntake: process.env.SIGNUP_SIGNING_SECRETS ? 'on' : 'off',
      decisionEmail: mailOn ? 'on' : 'off',
      mailHasApiKey: Boolean(process.env.RESEND_API_KEY?.trim()),
      mailHasFrom: Boolean(process.env.MAIL_FROM?.trim()),
      platformPayments: 'on',
    })
  })

  // Route groups
  app.use('/api/auth', (req, res, next) => (credentialPaths.test(req.path) ? authLimiter(req, res, next) : next()), authRoutes)
  app.use('/api/admin', masterRoutes)
  app.use('/api/stores/:tenantSlug', storeRoutes)

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' })
  })

  // Fallback error handler — never echoes internal error messages to the client.
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof CorsRejected) {
      res.status(403).json({ error: 'Origin not allowed' })
      return
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request body is too large.' })
      return
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Request body is not valid JSON.' })
      return
    }
    console.error('[Server Error]:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  })

  return app
}

// Singleton instance — re-used across warm serverless invocations
export const app = createApp()
export default app
