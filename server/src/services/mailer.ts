// --- Transactional Email (Resend) ---
// Sends through Resend when RESEND_API_KEY and MAIL_FROM are set; otherwise logs that the
// email was skipped so local development works without a provider.

export interface OutgoingEmail {
  to: string
  subject: string
  text: string
  /** Resend keeps each key for 24 hours, so a repeated call with the same key never sends twice. */
  idempotencyKey?: string
}

export type MailFailReason =
  | 'missing_api_key'
  | 'missing_mail_from'
  | 'unauthorized'
  | 'forbidden_domain'
  | 'rate_limited'
  | 'provider_error'
  | 'network'

export type MailSendResult = {
  ok: boolean
  reason?: MailFailReason
  /** Short, safe detail for operators (never includes API keys). */
  detail?: string
  httpStatus?: number
}

function maskEmail(email: string): string {
  const [user, domain] = email.split('@')
  return `${(user || '').slice(0, 2)}***@${domain || ''}`
}

export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim() && process.env.MAIL_FROM?.trim())
}

export function mailFromAddress(): string {
  return (process.env.MAIL_FROM || '').trim()
}

/** Safe status for Super Admin / health — never exposes secrets. */
export function mailConfigStatus(): {
  configured: boolean
  hasApiKey: boolean
  hasMailFrom: boolean
  mailFrom: string
  replyTo: string
  supportEmail: string
} {
  const mailFrom = mailFromAddress()
  return {
    configured: emailConfigured(),
    hasApiKey: Boolean(process.env.RESEND_API_KEY?.trim()),
    hasMailFrom: Boolean(mailFrom),
    mailFrom,
    replyTo: (process.env.MAIL_REPLY_TO || '').trim(),
    supportEmail: (
      process.env.PLATFORM_SUPPORT_EMAIL ||
      process.env.MAIL_REPLY_TO ||
      process.env.SUPPORT_EMAIL ||
      'sales@orvexatech.in'
    ).trim(),
  }
}

function classifyHttp(status: number, bodyText: string): Pick<MailSendResult, 'reason' | 'detail'> {
  const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 180)
  if (status === 401) {
    return {
      reason: 'unauthorized',
      detail: 'Resend rejected the API key (401). Set a valid RESEND_API_KEY on the Render service.',
    }
  }
  if (status === 403) {
    return {
      reason: 'forbidden_domain',
      detail:
        snippet ||
        'Resend refused MAIL_FROM (403). Verify the sending domain in Resend and use an address on that domain.',
    }
  }
  if (status === 429) {
    return { reason: 'rate_limited', detail: 'Resend rate limit hit. Wait a minute and try again.' }
  }
  return {
    reason: 'provider_error',
    detail: snippet || `Resend returned HTTP ${status}.`,
  }
}

export async function sendEmailDetailed({
  to,
  subject,
  text,
  idempotencyKey,
}: OutgoingEmail): Promise<MailSendResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim()
  const from = process.env.MAIL_FROM?.trim()
  if (!apiKey) {
    console.log(`[Mail] Not sent (RESEND_API_KEY unset): "${subject}" to ${maskEmail(to)}`)
    return {
      ok: false,
      reason: 'missing_api_key',
      detail: 'RESEND_API_KEY is not set on the API server (Render Environment).',
    }
  }
  if (!from) {
    console.log(`[Mail] Not sent (MAIL_FROM unset): "${subject}" to ${maskEmail(to)}`)
    return {
      ok: false,
      reason: 'missing_mail_from',
      detail: 'MAIL_FROM is not set. Example: Orvexa Cloud <hello@mail.orvexacloud.in>',
    }
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        text,
        ...((process.env.PLATFORM_SUPPORT_EMAIL || process.env.MAIL_REPLY_TO)
          ? { reply_to: (process.env.PLATFORM_SUPPORT_EMAIL || process.env.MAIL_REPLY_TO)!.trim() }
          : {}),
      }),
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '')
      const classified = classifyHttp(res.status, bodyText)
      console.error(
        `[Mail] Resend refused "${subject}" to ${maskEmail(to)}: HTTP ${res.status} ${classified.detail || ''}`,
      )
      return { ok: false, httpStatus: res.status, ...classified }
    }
    return { ok: true }
  } catch (err: any) {
    console.error(`[Mail] Failed to send "${subject}" to ${maskEmail(to)}:`, err.message)
    return {
      ok: false,
      reason: 'network',
      detail: err?.message || 'Could not reach Resend.',
    }
  }
}

/** Back-compat boolean helper used across routes. */
export async function sendEmail(opts: OutgoingEmail): Promise<boolean> {
  const result = await sendEmailDetailed(opts)
  return result.ok
}

export function mailFailUserMessage(result: MailSendResult): string {
  switch (result.reason) {
    case 'missing_api_key':
      return 'Welcome email was not sent: RESEND_API_KEY is missing on the API server. Add it in Render → Environment, then redeploy.'
    case 'missing_mail_from':
      return 'Welcome email was not sent: MAIL_FROM is missing. Set it to a verified Resend sender (e.g. Orvexa Cloud <hello@mail.orvexacloud.in>).'
    case 'unauthorized':
      return 'Welcome email was not sent: Resend API key is invalid. Replace RESEND_API_KEY in Render.'
    case 'forbidden_domain':
      return 'Welcome email was not sent: MAIL_FROM domain is not verified in Resend. Verify mail.orvexacloud.in (or change MAIL_FROM to a verified address).'
    case 'rate_limited':
      return 'Welcome email was not sent: Resend rate limit. Wait and retry.'
    case 'network':
      return `Welcome email was not sent: network error contacting Resend${result.detail ? ` (${result.detail})` : ''}.`
    case 'provider_error':
      return `Welcome email was not sent: Resend error${result.detail ? ` — ${result.detail}` : ''}.`
    default:
      return 'Welcome email was not sent. Check RESEND_API_KEY / MAIL_FROM on Render.'
  }
}
