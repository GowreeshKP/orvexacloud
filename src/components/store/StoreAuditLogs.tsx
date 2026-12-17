// Store owner activity and audit trail, using the same portal type and layout as Overview.

import { useState, useEffect, useMemo } from 'react'
import { auditLogger, type AuditLogEntry, type AuditSeverity } from '@/api/audit-logger'
import type { TenantConfig } from '@/types/tenant'

interface StoreAuditLogsProps {
  tenant: TenantConfig
  onToast?: (msg: string) => void
}

const CATEGORY_LABELS: Record<string, string> = {
  auth: 'Auth and security',
  security: 'Security and access',
  products: 'Products and stock',
  orders: 'Orders and shipping',
  branding: 'Theme and storefront',
  settings: 'Settings',
  database: 'Database and SSL',
}

const SEVERITY_PILL: Record<AuditSeverity, string> = {
  info: 'indigo',
  warning: 'gold',
  security: '',
  critical: 'coral',
}

function timeAgo(dateString: string): string {
  const diff = Date.now() - new Date(dateString).getTime()
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(dateString).toLocaleDateString()
}

export default function StoreAuditLogs({ tenant, onToast }: StoreAuditLogsProps) {
  const [logs, setLogs] = useState<AuditLogEntry[]>([])
  const [search, setSearch] = useState('')
  const [selectedCategory, setSelectedCategory] = useState('all')
  const [selectedSeverity, setSelectedSeverity] = useState('all')
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)

  const reloadLogs = () => {
    setIsRefreshing(true)
    void auditLogger
      .fetchStoreLogs(tenant.slug)
      .then((result) => setLogs(result))
      .finally(() => setIsRefreshing(false))
  }

  useEffect(() => {
    reloadLogs()

    const handleNewLog = () => {
      reloadLogs()
    }

    window.addEventListener('orvexa:audit-log-created', handleNewLog)
    return () => window.removeEventListener('orvexa:audit-log-created', handleNewLog)
  }, [tenant.slug])

  const filteredLogs = useMemo(() => {
    return logs.filter((log) => {
      if (selectedCategory !== 'all' && log.category !== selectedCategory) return false
      if (selectedSeverity !== 'all' && log.severity !== selectedSeverity) return false
      if (search.trim()) {
        const q = search.toLowerCase().trim()
        const matchAction = log.action.toLowerCase().includes(q)
        const matchDetails = log.details.toLowerCase().includes(q)
        const matchActor = log.actorName.toLowerCase().includes(q)
        const matchIp = (log.ipAddress || '').includes(q)
        if (!matchAction && !matchDetails && !matchActor && !matchIp) return false
      }
      return true
    })
  }, [logs, search, selectedCategory, selectedSeverity])

  const metrics = useMemo(() => {
    const total = logs.length
    const securityCount = logs.filter((l) => l.category === 'auth' || l.category === 'security' || l.severity === 'security').length
    const productCount = logs.filter((l) => l.category === 'products').length
    const orderCount = logs.filter((l) => l.category === 'orders').length
    return { total, securityCount, productCount, orderCount }
  }, [logs])

  const handleExportCsv = () => {
    auditLogger.exportCsv(filteredLogs, `${tenant.slug}-audit-log-${new Date().toISOString().split('T')[0]}.csv`)
    onToast?.(`Exported ${filteredLogs.length} audit records to CSV`)
  }

  const handleExportJson = () => {
    auditLogger.exportJson(filteredLogs, `${tenant.slug}-audit-log-${new Date().toISOString().split('T')[0]}.json`)
    onToast?.(`Exported ${filteredLogs.length} audit records to JSON`)
  }

  return (
    <div className="stack" style={{ maxWidth: 1280 }}>
      <div className="page-head">
        <div>
          <h1>Audit log</h1>
          <p className="sub">
            Activity for {tenant.brandName}: sign-in, catalog, orders, and staff actions.
          </p>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="button" className="btn btn-outline btn-sm" onClick={reloadLogs} disabled={isRefreshing}>
            {isRefreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          <button type="button" className="btn btn-outline btn-sm" onClick={handleExportCsv}>
            Export CSV
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={handleExportJson}>
            Export JSON
          </button>
        </div>
      </div>

      <div className="grid cols-4">
        <div className="card kpi">
          <div className="kpi-label">Total events</div>
          <div className="kpi-value">{metrics.total}</div>
          <div className="kpi-foot"><span className="muted small">Recorded for this store</span></div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Security and auth</div>
          <div className="kpi-value">{metrics.securityCount}</div>
          <div className="kpi-foot"><span className="muted small">Logins and credential changes</span></div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Catalog updates</div>
          <div className="kpi-value">{metrics.productCount}</div>
          <div className="kpi-foot"><span className="muted small">Price and stock changes</span></div>
        </div>
        <div className="card kpi">
          <div className="kpi-label">Order operations</div>
          <div className="kpi-value">{metrics.orderCount}</div>
          <div className="kpi-foot"><span className="muted small">Status changes and shipments</span></div>
        </div>
      </div>

      <div className="card">
        <div className="toolbar">
          <div className="search" style={{ flex: 1, maxWidth: 360 }}>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search action, actor, detail, or IP"
              className="input"
              style={{ height: 38 }}
            />
          </div>
          <select
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            className="select"
            style={{ height: 38, width: 200 }}
          >
            <option value="all">All categories</option>
            <option value="auth">Auth and login</option>
            <option value="security">Security and credentials</option>
            <option value="products">Catalog and inventory</option>
            <option value="orders">Orders and fulfilment</option>
            <option value="branding">Theme and design</option>
            <option value="settings">Settings</option>
          </select>
          <select
            value={selectedSeverity}
            onChange={(e) => setSelectedSeverity(e.target.value)}
            className="select"
            style={{ height: 38, width: 160 }}
          >
            <option value="all">All severities</option>
            <option value="info">Info</option>
            <option value="warning">Warning</option>
            <option value="security">Security</option>
            <option value="critical">Critical</option>
          </select>
        </div>
        <div className="row between" style={{ padding: '0 16px 12px' }}>
          <p className="muted small">
            Showing {filteredLogs.length} of {logs.length} events
          </p>
          {(search || selectedCategory !== 'all' || selectedSeverity !== 'all') && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setSearch('')
                setSelectedCategory('all')
                setSelectedSeverity('all')
              }}
            >
              Reset filters
            </button>
          )}
        </div>
      </div>

      <div className="card">
        {filteredLogs.length === 0 ? (
          <div className="empty">
            <p className="strong">No audit events match this search</p>
            <p className="muted small">Clear filters or wait for the next store action.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Action</th>
                  <th>Category</th>
                  <th>Severity</th>
                  <th>Actor</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {filteredLogs.map((log) => {
                  const isExpanded = expandedLogId === log.id
                  return (
                    <tr key={log.id}>
                      <td colSpan={5} style={{ padding: 0 }}>
                        <button
                          type="button"
                          onClick={() => setExpandedLogId(isExpanded ? null : log.id)}
                          className="row between"
                          style={{
                            width: '100%',
                            padding: '14px 16px',
                            background: isExpanded ? 'var(--paper)' : 'transparent',
                            border: 'none',
                            cursor: 'pointer',
                            textAlign: 'left',
                            gap: 12,
                          }}
                        >
                          <div className="col" style={{ gap: 4, minWidth: 0, flex: 1 }}>
                            <div className="row wrap" style={{ gap: 8 }}>
                              <span className="cell-main">{log.action}</span>
                              <span className="pill outline">{CATEGORY_LABELS[log.category] || log.category}</span>
                              <span className={`pill mono ${SEVERITY_PILL[log.severity] || 'indigo'}`}>{log.severity}</span>
                            </div>
                            <p className="muted small" style={{ margin: 0 }}>{log.details}</p>
                            <p className="cell-sub">
                              {log.actorName} · {log.actorRole}
                              {log.ipAddress ? ` · ${log.ipAddress}` : ''}
                            </p>
                          </div>
                          <div className="col" style={{ gap: 2, alignItems: 'flex-end', flexShrink: 0 }}>
                            <span className="small">{timeAgo(log.timestamp)}</span>
                            <span className="muted small">{isExpanded ? 'Hide details' : 'Details'}</span>
                          </div>
                        </button>
                        {isExpanded && (
                          <div className="card-pad" style={{ background: 'var(--paper)', borderTop: '1px solid var(--line-soft)' }}>
                            <div className="grid cols-3" style={{ gap: 12 }}>
                              <div>
                                <p className="eyebrow">Event ID</p>
                                <p className="mono small">{log.id}</p>
                              </div>
                              <div>
                                <p className="eyebrow">Timestamp</p>
                                <p className="mono small">{log.timestamp}</p>
                              </div>
                              <div>
                                <p className="eyebrow">Actor ID</p>
                                <p className="mono small">{log.actorId}</p>
                              </div>
                            </div>
                            {log.userAgent && (
                              <div style={{ marginTop: 12 }}>
                                <p className="eyebrow">User agent</p>
                                <p className="mono small" style={{ wordBreak: 'break-all' }}>{log.userAgent}</p>
                              </div>
                            )}
                            {log.metadata && Object.keys(log.metadata).length > 0 && (
                              <div style={{ marginTop: 12 }}>
                                <p className="eyebrow">Metadata</p>
                                <pre className="mono small" style={{ margin: '6px 0 0', padding: 12, background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 10, overflowX: 'auto' }}>
                                  {JSON.stringify(log.metadata, null, 2)}
                                </pre>
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card card-pad">
        <p className="card-title">Store isolation</p>
        <p className="card-sub">
          Audit records for {tenant.brandName} stay in this store’s database and are not visible to other merchants.
        </p>
      </div>
    </div>
  )
}
