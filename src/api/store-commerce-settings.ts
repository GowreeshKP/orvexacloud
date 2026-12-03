import { authService } from '@/api/auth'
import { resolveApiBase } from '@/api/base'

async function storeFetch(slug: string, path: string, init: RequestInit = {}) {
  return authService.storeAuthFetch(`${resolveApiBase()}/stores/${encodeURIComponent(slug)}${path}`, init)
}

export type StorePaymentSettings = {
  razorpayKeyId: string
  enabled: boolean
  hasSecret: boolean
  razorpayKeySecretMasked: string
  mode?: string
}

export type StoreCourierSettings = {
  provider: 'shiprocket' | 'manual' | 'custom'
  apiEmail: string
  enabled: boolean
  trackingUrlTemplate: string
  hasPassword: boolean
  hasToken: boolean
}

export type PublicStorePayments = {
  enabled: boolean
  keyId: string
  mode?: string
  methods: string[]
}

export async function fetchStorePaymentSettings(slug: string): Promise<StorePaymentSettings> {
  const res = await storeFetch(slug, '/settings/payments')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Could not load payment settings.')
  return data as StorePaymentSettings
}

export async function saveStorePaymentSettings(
  slug: string,
  body: { razorpayKeyId?: string; razorpayKeySecret?: string; enabled?: boolean },
): Promise<StorePaymentSettings> {
  const res = await storeFetch(slug, '/settings/payments', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Could not save payment settings.')
  return data as StorePaymentSettings
}

export async function fetchStoreCourierSettings(slug: string): Promise<StoreCourierSettings> {
  const res = await storeFetch(slug, '/settings/courier')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Could not load courier settings.')
  return data as StoreCourierSettings
}

export async function saveStoreCourierSettings(
  slug: string,
  body: {
    provider?: 'shiprocket' | 'manual' | 'custom'
    apiEmail?: string
    apiPassword?: string
    apiToken?: string
    trackingUrlTemplate?: string
    enabled?: boolean
  },
): Promise<StoreCourierSettings> {
  const res = await storeFetch(slug, '/settings/courier', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Could not save courier settings.')
  return data as StoreCourierSettings
}

export async function fetchPublicStorePayments(slug: string): Promise<PublicStorePayments> {
  const res = await fetch(`${resolveApiBase()}/stores/${encodeURIComponent(slug)}/payments/public`, {
    cache: 'no-store',
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    return { enabled: false, keyId: '', methods: ['UPI', 'COD', 'Card'] }
  }
  return data as PublicStorePayments
}

let razorpayScript: Promise<void> | null = null

function loadRazorpayCheckout(): Promise<void> {
  if ((window as unknown as { Razorpay?: unknown }).Razorpay) return Promise.resolve()
  if (!razorpayScript) {
    razorpayScript = new Promise((resolve, reject) => {
      const s = document.createElement('script')
      s.src = 'https://checkout.razorpay.com/v1/checkout.js'
      s.async = true
      s.onload = () => resolve()
      s.onerror = () => {
        razorpayScript = null
        reject(new Error('Could not load Razorpay checkout.'))
      }
      document.head.appendChild(s)
    })
  }
  return razorpayScript
}

export type StorefrontRazorpayPayment = {
  razorpay_order_id: string
  razorpay_payment_id: string
  razorpay_signature: string
}

/** Create tenant Razorpay order + open checkout; returns payment ids for POST /orders. */
export async function payStorefrontWithRazorpay(opts: {
  slug: string
  brandName: string
  items: Array<{ productId: number; quantity: number; size?: string; lining?: string; zip?: string; length?: string }>
  discountCode?: string
  prefill: { name: string; email: string; contact?: string }
}): Promise<StorefrontRazorpayPayment> {
  const res = await fetch(`${resolveApiBase()}/stores/${encodeURIComponent(opts.slug)}/checkout/razorpay-order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: opts.items, discountCode: opts.discountCode }),
  })
  const order = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(order.error || 'Could not start online payment.')
  if (!order.keyId || !order.orderId || !order.amount) {
    throw new Error('Payment order was incomplete. Ask the store to check Razorpay keys.')
  }

  await loadRazorpayCheckout()
  return new Promise((resolve, reject) => {
    const rzp = new (window as unknown as {
      Razorpay: new (cfg: Record<string, unknown>) => {
        open: () => void
        on: (event: string, cb: (e: { error?: { description?: string } }) => void) => void
      }
    }).Razorpay({
      key: order.keyId,
      amount: order.amount,
      currency: order.currency || 'INR',
      order_id: order.orderId,
      name: opts.brandName || 'Store',
      description: 'Order payment',
      prefill: opts.prefill,
      notes: { slug: opts.slug },
      theme: { color: '#111111' },
      handler: (r: StorefrontRazorpayPayment) => resolve(r),
      modal: { ondismiss: () => reject(new Error('Payment cancelled.')) },
    })
    rzp.on('payment.failed', (e) => reject(new Error(e?.error?.description || 'Payment failed.')))
    rzp.open()
  })
}
