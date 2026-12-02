import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { previewPeerBootstrap, type PeerBootstrapChoice } from '../../peerModel'
import {
  choosePeerConflict,
  closePeerListener,
  confirmPeerBootstrap,
  getPeerSettings,
  loadPeerPreview,
  openPeerListener,
  pairPeer,
  peerChangeEvent,
  peerError,
  probePeer,
  resumePeerBootstrap,
  setPeerAddress,
  type PeerPreview,
} from '../../peerSync'

type PeerSettings = Awaited<ReturnType<typeof getPeerSettings>>

type PeerSyncSettingsProps = {
  onRunSync: () => Promise<void>
  onModeChange: (active: boolean) => void
}

function configIsActive(settings: PeerSettings): boolean {
  return Boolean(settings.state || settings.bind || settings.address || settings.pending)
}

export function PeerSyncSettings({ onRunSync, onModeChange }: PeerSyncSettingsProps) {
  const [settings, setSettings] = useState<PeerSettings>()
  const [bind, setBind] = useState<string>()
  const [address, setAddress] = useState<string>()
  const [trustRequest, setTrustRequest] = useState<{ address: string; code: string; fingerprint: string }>()
  const trustDialog = useRef<HTMLDialogElement>(null)
  const [code, setCode] = useState('')
  const [listenerDetails, setListenerDetails] = useState<Awaited<ReturnType<typeof openPeerListener>>>()
  const [preview, setPreview] = useState<PeerPreview>()
  const [choices, setChoices] = useState<Record<string, PeerBootstrapChoice>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    const refresh = () => void getPeerSettings()
      .then((updated) => {
        if (!active) return
        setSettings(updated)
        onModeChange(configIsActive(updated))
      })
      .catch((reason: unknown) => { if (active) setError(peerError(reason)) })

    refresh()
    window.addEventListener(peerChangeEvent, refresh)
    return () => {
      active = false
      window.removeEventListener(peerChangeEvent, refresh)
    }
  }, [onModeChange])

  useEffect(() => {
    if (trustRequest) trustDialog.current?.showModal()
  }, [trustRequest])

  async function perform(action: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (reason: unknown) {
      setError(peerError(reason))
    } finally {
      try {
        const updated = await getPeerSettings()
        setSettings(updated)
        onModeChange(configIsActive(updated))
      } catch (reason: unknown) {
        setError(peerError(reason))
      }
      setBusy(false)
    }
  }

  async function showPreview(request: Promise<PeerPreview>) {
    setChoices({})
    setPreview(undefined)
    setPreview(await request)
  }

  function handleListen(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void perform(async () => { setListenerDetails(await openPeerListener(bind ?? settings?.bind ?? '0.0.0.0:39443')); setBind(undefined) })
  }

  function handlePair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const endpoint = (address ?? '').trim()
    const pairingCode = code.trim()
    void perform(async () => {
      const result = await probePeer(endpoint)
      if (result.trusted) await showPreview(pairPeer(endpoint, result.fingerprint, pairingCode))
      else setTrustRequest({ address: endpoint, code: pairingCode, fingerprint: result.fingerprint })
    })
  }

  function handleAddressChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void perform(async () => {
      await setPeerAddress(address ?? settings?.address ?? '')
      setAddress(undefined)
    })
  }

  function handleConfirm(current: PeerPreview) {
    void perform(async () => {
      await confirmPeerBootstrap(current, choices)
      setPreview(undefined)
      await onRunSync()
    })
  }

  const merged = preview ? previewPeerBootstrap(preview.listener, preview.connector, choices) : undefined
  const role = settings?.state?.role
  const listening = Boolean(settings?.bind)
  const hasPaired = Boolean(settings?.address)
  const savingBind = role === 'listener' || (listening && bind !== undefined && bind !== settings?.bind)

  return (
    <div className="surface main-surface peer-settings">
      <div className="surface-header"><h2>與裝置同步</h2></div>
      <p data-peer-status aria-live="polite">
        {role === 'listener' ? '已配對，等候連線端同步。' : role === 'connector' ? '已配對。' :
          settings?.pending ? '正在確認首次合併，可在重連後繼續。' :
          listening ? '監聽已設定，等候首次合併。' : hasPaired ? '已連線，待確認首次合併。' : '尚未配對。'}
      </p>
      {error && <p className="field-hint is-error" role="alert">{error}</p>}

      {settings && (role === 'listener' || (!role && !settings.pending && !hasPaired)) && (
        <form className="editor-form" onSubmit={handleListen}>
          <label>
            <span>監聽位址</span>
            <input required value={bind ?? settings.bind ?? '0.0.0.0:39443'} onChange={(event) => setBind(event.target.value)} />
          </label>
          <p className="field-hint">可填本機 IP，預設連接埠為 39443。</p>
          <div className="form-actions">
            <button type="submit" className="primary-action" disabled={busy}>{savingBind ? '儲存監聽位址' : listening ? '顯示配對資訊' : '開啟監聽'}</button>
            {listening && !role && <button type="button" className="ghost-action" disabled={busy} onClick={() => void perform(async () => {
              await closePeerListener()
              setListenerDetails(undefined)
            })}>停止監聽</button>}
          </div>
          {settings.listenerDetails && <p>目前監聽位址：<output>{settings.listenerDetails.address}</output></p>}
          {!role && listenerDetails?.pairingCode && <p className="field-hint">配對碼有效五分鐘。失效時按「顯示配對資訊」取得新碼。</p>}
          {!role && listenerDetails && <dl>
            <dt>憑證指紋</dt><dd><output data-peer-fingerprint>{listenerDetails.fingerprint}</output></dd>
            {listenerDetails.pairingCode && <><dt>配對碼</dt><dd><output data-peer-code>{listenerDetails.pairingCode}</output></dd></>}
          </dl>}
        </form>
      )}

      {settings && !role && !listening && !hasPaired && (
        <form className="editor-form" onSubmit={handlePair}>
          <label><span>對方位址</span><input required placeholder="192.168.1.10:39443" value={address ?? ''} onChange={(event) => setAddress(event.target.value)} /></label>
          <label><span>配對碼</span><input required autoComplete="off" value={code} onChange={(event) => setCode(event.target.value)} /></label>
          <div className="form-actions"><button type="submit" className="primary-action" disabled={busy}>配對並預覽</button></div>
        </form>
      )}

      {trustRequest && <dialog ref={trustDialog} className="modal-card surface" aria-modal="true" aria-labelledby="peer-trust-title" onCancel={(event) => { event.preventDefault(); setTrustRequest(undefined) }}>
        <h3 id="peer-trust-title">確認對方憑證</h3>
        <p>請與對方裝置顯示的憑證指紋核對，確認相同後再信任。</p>
        <dl><dt>對方位址</dt><dd><output>{trustRequest.address}</output></dd>
          <dt>憑證指紋</dt><dd><output>{trustRequest.fingerprint}</output></dd></dl>
        <div className="form-actions">
          <button type="button" className="primary-action" disabled={busy} onClick={() => {
            const captured = trustRequest
            setTrustRequest(undefined)
            void perform(() => showPreview(pairPeer(captured.address, captured.fingerprint, captured.code)))
          }}>信任並配對</button>
          <button type="button" className="ghost-action" autoFocus onClick={() => setTrustRequest(undefined)}>取消</button>
        </div>
      </dialog>}

      {!role && !settings?.pending && hasPaired && (
        <button type="button" className="ghost-action" disabled={busy} onClick={() => void perform(() => showPreview(loadPeerPreview()))}>重新預覽</button>
      )}
      {!role && settings?.pending && (
        <button type="button" className="primary-action" disabled={busy} onClick={() => void perform(resumePeerBootstrap)}>繼續合併</button>
      )}

      {!role && !settings?.pending && preview && merged && <div>
        <h3>首次合併預覽</h3>
        <p>{merged.snapshot.workBlocks.length} 個區塊，{merged.snapshot.workBlockGroups.length} 個區塊組，{merged.snapshot.tags.length} 個標籤</p>
        {merged.conflicts.map((conflict) => (
          <ConflictVersions key={conflict.id} label={conflict.label} local={conflict.local} remote={conflict.remote}>
            <div className="form-actions">
              <button type="button" className="ghost-action" disabled={busy} onClick={() => setChoices({ ...choices, [conflict.id]: 'local' })}>保留監聽端</button>
              <button type="button" className="ghost-action" disabled={busy} onClick={() => setChoices({ ...choices, [conflict.id]: 'remote' })}>採用連線端</button>
            </div>
            {conflict.kind === 'tag-name' && <RenameTag disabled={busy} onRename={(name) => setChoices({ ...choices, [conflict.id]: { renameRemote: name } })} />}
          </ConflictVersions>
        ))}
        <button type="button" className="primary-action" disabled={busy || Boolean(merged.conflicts.length)} onClick={() => handleConfirm(preview)}>確認合併</button>
      </div>}

      {(role === 'connector' || (!role && hasPaired)) && (
        <form className="editor-form" onSubmit={handleAddressChange}>
          <label><span>對方位址</span><input required value={address ?? settings?.address ?? ''} onChange={(event) => setAddress(event.target.value)} /></label>
          <p className="field-hint">換址時沿用現有配對及憑證指紋。</p>
          <div className="form-actions"><button type="submit" className="primary-action" disabled={busy}>儲存對方位址</button></div>
        </form>
      )}
      {role === 'connector' && <button type="button" className="primary-action" disabled={busy} onClick={() => void perform(onRunSync)}>立即同步</button>}
      {settings?.conflicts.map((conflict) => (
        <ConflictVersions key={conflict.id} label={conflict.label} local={conflict.local} remote={conflict.remote}>
          {role === 'listener' && <div className="form-actions">
            <button type="button" className="ghost-action" disabled={busy} onClick={() => void perform(() => choosePeerConflict(conflict.id, 'local'))}>保留監聽端</button>
            <button type="button" className="ghost-action" disabled={busy} onClick={() => void perform(() => choosePeerConflict(conflict.id, 'remote'))}>採用連線端</button>
          </div>}
        </ConflictVersions>
      ))}
    </div>
  )
}

function ConflictVersions({ label, local, remote, children }: { label: string; local: unknown; remote: unknown; children: ReactNode }) {
  return <section data-peer-conflict>
    <h3>{label}</h3>
    <dl>
      <dt>監聽端</dt><dd><pre>{describeVersion(local)}</pre></dd>
      <dt>連線端</dt><dd><pre>{describeVersion(remote)}</pre></dd>
    </dl>
    {children}
  </section>
}

function describeVersion(value: unknown): string {
  if (!value) return '已刪除'
  if (Array.isArray(value)) return value.map(describeVersion).join('\n\n')
  if (typeof value !== 'object') return String(value)
  if ('record' in value) return describeVersion(value.record)
  if ('after' in value) return describeVersion(value.after)
  const fields = Object.entries(value).flatMap(([key, entry]) => {
    switch (key) {
      case 'title': return entry ? [`標題 ${entry}`] : []
      case 'name': return entry ? [`名稱 ${entry}`] : []
      case 'notes': return entry ? [`備註 ${entry}`] : []
      case 'color': return entry ? [`顏色 ${entry}`] : []
      case 'groupId': return entry ? [`區塊組 ${entry}`] : ['無區塊組']
      case 'tags': return Array.isArray(entry) && entry.length ? [`標籤 ${entry.map((tag) => tag.name).join('、')}`] : ['無標籤']
      case 'segments': return Array.isArray(entry) ? entry.map(({ startedAt, endedAt }) => `${new Date(startedAt).toLocaleString()} ～ ${new Date(endedAt).toLocaleString()}`) : []
      default: return []
    }
  })
  return fields.length ? fields.join('\n') : JSON.stringify(value, null, 2)
}

function RenameTag({ disabled, onRename }: { disabled: boolean; onRename: (name: string) => void }) {
  const [name, setName] = useState('')
  return <div className="form-actions">
    <label>連線端標籤新名稱<input value={name} onChange={(event) => setName(event.target.value)} /></label>
    <button type="button" className="ghost-action" disabled={disabled || !name.trim()} onClick={() => onRename(name.trim())}>改名後並存</button>
  </div>
}
