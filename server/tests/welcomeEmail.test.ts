import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { buildWelcomeCredentialsText, supportContactEmail } from '../src/services/welcomeEmail.js'

describe('welcomeEmail', () => {
  const prev = {
    PLATFORM_SUPPORT_EMAIL: process.env.PLATFORM_SUPPORT_EMAIL,
    MAIL_REPLY_TO: process.env.MAIL_REPLY_TO,
    SUPPORT_EMAIL: process.env.SUPPORT_EMAIL,
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  beforeEach(() => {
    delete process.env.PLATFORM_SUPPORT_EMAIL
    delete process.env.MAIL_REPLY_TO
    delete process.env.SUPPORT_EMAIL
  })

  it('defaults support contact to sales@orvexatech.in', () => {
    assert.equal(supportContactEmail(), 'sales@orvexatech.in')
  })

  it('prefers PLATFORM_SUPPORT_EMAIL', () => {
    process.env.PLATFORM_SUPPORT_EMAIL = 'hello@orvexatech.in'
    process.env.MAIL_REPLY_TO = 'other@example.com'
    assert.equal(supportContactEmail(), 'hello@orvexatech.in')
  })

  it('includes workspace URL, admin email, application password note, and support', () => {
    process.env.PLATFORM_SUPPORT_EMAIL = 'sales@orvexatech.in'
    const text = buildWelcomeCredentialsText({
      ownerName: 'Ada',
      brandName: 'Ada Boutique',
      ownerEmail: 'ada@example.com',
      slug: 'adaboutique',
      planLabel: 'Starter',
      accessLinks: {
        storefrontUrl: 'https://orvexacloud.in/adaboutique',
        dashboardUrl: 'https://app.orvexacloud.in/dashboard/adaboutique',
        ownerLoginUrl: 'https://app.orvexacloud.in/owner/abc',
        passwordLink: { url: 'https://app.orvexacloud.in/reset?t=1', expiresAt: new Date() },
      },
      reference: 'app_123',
    })
    assert.match(text, /Your workspace \(tenant admin dashboard\):/)
    assert.match(text, /https:\/\/app\.orvexacloud\.in\/dashboard\/adaboutique/)
    assert.match(text, /Admin email: ada@example\.com/)
    assert.match(text, /Password: use the password from your application\./)
    assert.match(text, /sales@orvexatech\.in/)
    assert.doesNotMatch(text, /Temporary password:/)
  })
})
