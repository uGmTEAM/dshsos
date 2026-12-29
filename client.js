window.__ModuleLoader__.load({
  id: 'dshsos',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    function DshsosSettings() {
      const [data, setData] = useState({ roots: [], backups: [] })
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState(null)
      const [error, setError] = useState(null)
      const load = async () => {
        setLoading(true)
        try {
          const response = await fetch('api/dshsos')
          const body = await response.json().catch(() => null)
          if (!response.ok || body === null || body.ok !== true) {
            throw new Error((body && body.error && body.error.message) || `HTTP ${response.status}`)
          }
          setData(body.value)
          setError(null)
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setLoading(false)
        }
      }
      useEffect(() => { void load() }, [])
      const post = async (payload) => {
        setBusy(true)
        setError(null)
        setNote(null)
        try {
          const response = await fetch('api/dshsos', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || body === null || body.ok !== true) {
            throw new Error((body && body.error && body.error.message) || `HTTP ${response.status}`)
          }
          return body.value
        } finally {
          setBusy(false)
        }
      }
      const backupAll = async () => {
        try {
          const result = await post({ action: 'backup' })
          setNote(`已检查 ${result.checked} 个会话，新备份 ${result.backedUp} 个。`)
          await load()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }
      const restore = async (backup, mode) => {
        if (mode === 'overwrite' && !window.confirm(`确认用这个备份覆盖原会话 ${backup.sessionId}？建议先关闭该会话。`)) return
        try {
          const result = await post({ action: 'restore', path: backup.path, mode, confirm: mode === 'overwrite' })
          setNote(mode === 'overwrite'
            ? `已覆盖恢复会话 ${result.sessionId}。`
            : `已恢复为新会话 ${result.sessionId}。`)
          await load()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }
      const button = (label, onClick, disabled = false) => h('button', {
        type: 'button',
        disabled: busy || disabled,
        onClick,
        style: {
          border: '1px solid var(--dsw-alias-border-primary, #d9d2c3)',
          background: 'var(--dsw-alias-bg-primary, #fffdf8)',
          color: 'var(--dsw-alias-label-primary, #222)',
          borderRadius: '7px',
          padding: '5px 10px',
          cursor: busy || disabled ? 'default' : 'pointer',
          fontSize: '12px',
        },
      }, label)
      return h('div', { style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('strong', { style: { fontSize: '15px' } }, 'dshsos 自动备份'),
        h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #666666)' } },
          `备份目录：${(data.roots || []).join('；')}`),
        h('div', { style: { display: 'flex', gap: '8px' } },
          button('刷新', () => { void load() }, loading),
          button('立即备份全部', () => { void backupAll() }),
        ),
        note !== null ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #666666)' } }, note) : null,
        error !== null ? h('div', { role: 'alert', style: { fontSize: '12px', color: '#c62828' } }, error) : null,
        loading ? h('div', { style: { fontSize: '12px' } }, '正在读取备份…') : null,
        !loading && data.backups.length === 0 ? h('div', { style: { fontSize: '12px', color: '#777' } }, '还没有备份。') : null,
        ...data.backups.map((backup) => h('div', {
          key: `${backup.sessionId}-${backup.path}`,
          style: { border: '1px solid var(--dsw-alias-border-primary, #e5e0d5)', borderRadius: '9px', padding: '10px', display: 'flex', flexDirection: 'column', gap: '5px' },
        },
        h('div', { style: { fontSize: '13px', fontWeight: 600, wordBreak: 'break-word' } }, backup.title || '(无标题)'),
        h('div', { style: { fontSize: '11px', color: '#777', wordBreak: 'break-all' } },
          `${backup.sessionId} · ${backup.backedUpAt} · ${backup.bytes} bytes · 份数 ${backup.roots.length}`),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          button('恢复为新会话', () => { void restore(backup, 'new') }),
          button('覆盖原会话', () => { void restore(backup, 'overwrite') }),
        ))),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dshsos',
          order: 35,
          label: () => 'dshsos',
        }, DshsosSettings))
      },
    }
  },
})
