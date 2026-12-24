import { useEffect, useState, type FormEvent } from 'react'
import { authService } from '@/api/auth'
import { resolveApiBase } from '@/api/base'

type AdminLogin = {
  id: string
  name: string
  email: string
  role: string
  lastLogin: string
  createdAt: string
}

async function adminRequest(path: string, init: RequestInit = {}) {
  const token = await authService.getValidAdminToken()
  if (!token) {
    return {
      res: new Response(JSON.stringify({ error: 'Your Super Admin session expired. Sign in again.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
      body: { error: 'Your Super Admin session expired. Sign in again.' },
    }
  }
  const res = await fetch(`${resolveApiBase()}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...init.headers,
    },
  })
  const body = await res.json().catch(() => ({}))
  return { res, body }
}

export default function AdminLogins() {
  const [logins, setLogins] = useState<AdminLogin[]>([])
  const [maxLogins, setMaxLogins] = useState(2)
  const [canAdd, setCanAdd] = useState(false)
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = async () => {
    setLoading(true)
    try {
      const { res, body } = await adminRequest('/admin/admin-users')
      if (!res.ok) {
        setError((body as { error?: string }).error || 'Could not load Super Admin logins.')
        return
      }
      const data = body as { logins?: AdminLogin[]; maxLogins?: number; canAdd?: boolean }
      setLogins(data.logins || [])
      setMaxLogins(data.maxLogins || 2)
      setCanAdd(Boolean(data.canAdd))
      setError(null)
    } catch {
      setError('Could not reach the platform API.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setMessage(null)
    setError(null)
    try {
      const { res, body } = await adminRequest('/admin/admin-users', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), email: email.trim(), password }),
      })
      if (!res.ok) {
        setError((body as { error?: string }).error || 'Could not add the Super Admin login.')
        return
      }
      setName('')
      setEmail('')
      setPassword('')
      setMessage('Additional Super Admin login added. It can sign in from another device.')
      await load()
    } catch {
      setError('Could not reach the platform API.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="col" style={{ gap: 20 }}>
      <div className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">Super Admin logins</h2>
            <p className="muted small">
              The portal allows {maxLogins} Super Admin logins: the original login and one more, so another device can sign in.
            </p>
          </div>
          <span className="pill mono">
            {logins.length} / {maxLogins}
          </span>
        </div>
        {loading ? (
          <p className="muted small">Loading logins…</p>
        ) : logins.length === 0 ? (
          <p className="muted small">No Super Admin logins found.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Login email</th>
                  <th>Last login</th>
                </tr>
              </thead>
              <tbody>
                {logins.map((login) => (
                  <tr key={login.id}>
                    <td>{login.name}</td>
                    <td className="mono">{login.email}</td>
                    <td className="muted small">{login.lastLogin ? login.lastLogin.slice(0, 16).replace('T', ' ') : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <h2 className="card-title">Add one more login</h2>
        {canAdd ? (
          <form className="col" style={{ gap: 12, maxWidth: 480 }} onSubmit={submit}>
            <p className="muted small">Create the extra Super Admin login. Use it on the additional device.</p>
            <label className="col" style={{ gap: 6 }}>
              <span className="small">Name</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Super Admin" maxLength={100} />
            </label>
            <label className="col" style={{ gap: 6 }}>
              <span className="small">Login email</span>
              <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="off" />
            </label>
            <label className="col" style={{ gap: 6 }}>
              <span className="small">Password</span>
              <input
                className="input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={12}
                maxLength={200}
                autoComplete="new-password"
              />
              <span className="muted small">At least 12 characters.</span>
            </label>
            <button type="submit" className="btn btn-primary" disabled={saving} style={{ alignSelf: 'flex-start' }}>
              {saving ? 'Adding…' : 'Add login'}
            </button>
          </form>
        ) : (
          <p className="muted small">The additional Super Admin login is already added. Two logins can access the portal.</p>
        )}
        {message && <p className="small" style={{ color: 'var(--leaf)', marginTop: 12 }}>{message}</p>}
        {error && <p className="small" style={{ color: 'var(--coral)', marginTop: 12 }}>{error}</p>}
      </div>
    </div>
  )
}
