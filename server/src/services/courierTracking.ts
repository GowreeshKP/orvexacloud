// Optional courier partner lookups for customer order tracking.
// Shiprocket: email + password → token → track by AWB.

export type CourierIntegration = {
  provider?: 'shiprocket' | 'manual' | 'custom'
  apiEmail?: string
  apiPassword?: string
  apiToken?: string
  trackingUrlTemplate?: string
  enabled?: boolean
}

export type CourierTrackResult = {
  found: boolean
  provider: string
  status?: string
  currentLocation?: string
  estimatedDelivery?: string
  checkpoints?: Array<{ time?: string; location?: string; activity?: string }>
  trackingUrl?: string
  rawError?: string
}

async function shiprocketToken(email: string, password: string): Promise<string | null> {
  const res = await fetch('https://apiv2.shiprocket.in/v1/external/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(12000),
  })
  const data = (await res.json().catch(() => ({}))) as { token?: string }
  return res.ok && data.token ? data.token : null
}

async function trackShiprocket(awb: string, token: string): Promise<CourierTrackResult> {
  const res = await fetch(
    `https://apiv2.shiprocket.in/v1/external/courier/track/awb/${encodeURIComponent(awb)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12000),
    },
  )
  const data = (await res.json().catch(() => ({}))) as any
  if (!res.ok) {
    return { found: false, provider: 'shiprocket', rawError: data?.message || `HTTP ${res.status}` }
  }
  const tracking = data?.tracking_data || data?.data || data
  const shipment = tracking?.shipment_track?.[0] || tracking?.track_status || tracking
  const activities = tracking?.shipment_track_activities || tracking?.activities || []
  return {
    found: true,
    provider: 'shiprocket',
    status: String(shipment?.current_status || shipment?.status || tracking?.track_status || 'In transit'),
    currentLocation: String(shipment?.origin || shipment?.current_location || ''),
    estimatedDelivery: String(tracking?.etd || shipment?.etd || ''),
    checkpoints: Array.isArray(activities)
      ? activities.slice(0, 12).map((a: any) => ({
          time: String(a.date || a.timestamp || ''),
          location: String(a.location || ''),
          activity: String(a.activity || a.status || ''),
        }))
      : [],
  }
}

/** Best-effort courier track. Never throws — returns found:false on failure. */
export async function trackCourierShipment(
  integration: CourierIntegration | undefined | null,
  awb: string,
): Promise<CourierTrackResult | null> {
  const code = String(awb || '').trim()
  if (!code || !integration?.enabled) return null

  const template = (integration.trackingUrlTemplate || '').trim()
  const trackingUrl = template ? template.replace(/\{awb\}/gi, encodeURIComponent(code)) : undefined

  if (integration.provider === 'custom' || integration.provider === 'manual') {
    return trackingUrl
      ? { found: true, provider: integration.provider || 'manual', trackingUrl, status: 'See courier tracking page' }
      : null
  }

  if (integration.provider === 'shiprocket') {
    try {
      let token = (integration.apiToken || '').trim()
      if (!token && integration.apiEmail && integration.apiPassword) {
        token = (await shiprocketToken(integration.apiEmail, integration.apiPassword)) || ''
      }
      if (!token) {
        return { found: false, provider: 'shiprocket', rawError: 'Shiprocket credentials missing.' }
      }
      const result = await trackShiprocket(code, token)
      if (trackingUrl) result.trackingUrl = trackingUrl
      return result
    } catch (err: any) {
      return { found: false, provider: 'shiprocket', rawError: err?.message || 'Shiprocket lookup failed' }
    }
  }

  return trackingUrl ? { found: true, provider: 'manual', trackingUrl } : null
}
