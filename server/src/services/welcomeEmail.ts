// Welcome / approval credentials email copy for approved tenants.
import { PLATFORM_ROOT_DOMAIN, TRIAL_DAYS } from '../config/plans.js'

export type WelcomeAccessLinks = {
  storefrontUrl: string
  dashboardUrl: string
  ownerLoginUrl: string
  passwordLink: { url: string; expiresAt: Date } | null
}

export function supportContactEmail(): string {
  return (
    process.env.PLATFORM_SUPPORT_EMAIL ||
    process.env.MAIL_REPLY_TO ||
    process.env.SUPPORT_EMAIL ||
    'sales@orvexatech.in'
  ).trim()
}

export function buildWelcomeCredentialsText(input: {
  ownerName: string
  brandName: string
  ownerEmail: string
  slug: string
  planLabel: string
  accessLinks: WelcomeAccessLinks
  reference?: string
}): string {
  const greeting = `Hi ${input.ownerName || 'there'},`
  const support = supportContactEmail()
  const dashboardUrl =
    input.accessLinks.dashboardUrl ||
    `https://app.${PLATFORM_ROOT_DOMAIN}/dashboard/${input.slug}`
  const lines = [
    greeting,
    '',
    `Good news: ${input.brandName} is approved on Orvexa Cloud.`,
    '',
    'Your workspace (tenant admin dashboard):',
    dashboardUrl,
    '',
    'Your storefront (customer shopping site):',
    input.accessLinks.storefrontUrl,
    '',
    'Sign in with:',
    `Admin email: ${input.ownerEmail}`,
    'Password: use the password from your application.',
    '',
    'Private owner sign-in link (keep this private):',
    input.accessLinks.ownerLoginUrl,
  ]
  if (input.accessLinks.passwordLink) {
    lines.push(
      '',
      'Need to set or reset your password? Use this link (expires in 7 days):',
      input.accessLinks.passwordLink.url,
    )
  }
  lines.push(
    '',
    `Your ${TRIAL_DAYS}-day free trial of ${input.planLabel} starts today. Nothing is charged during the trial.`,
    'There is no auto-pay at signup. When the trial ends (or you are ready sooner), open your workspace → Settings → Subscription and pay with Razorpay.',
    '',
    'If you face any issues getting started, contact us at:',
    support,
    '',
  )
  if (input.reference) {
    lines.push(`Reference: ${input.reference}`, '')
  }
  lines.push('The Orvexa Cloud team')
  return lines.join('\n')
}
