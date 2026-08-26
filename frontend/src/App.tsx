import { useEffect, useState } from 'react'
import { DockerControlPlaneUI } from './components/docker-ui/DockerControlPlaneUI'

const API_BASE = '/api'

export default function App() {
  const [dashboard, setDashboard] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [pendingActions, setPendingActions] = useState<Record<string, string>>({})
  const [scanResults, setScanResults] = useState<Record<string, any>>({})
  const [scanningImages, setScanningImages] = useState<Record<string, boolean>>({})

  const fetchDashboard = async () => {
    try {
      setError('')
      const response = await fetch(`${API_BASE}/dashboard`)
      if (!response.ok) {
        throw new Error(`Unable to load Docker data (${response.status})`)
      }
      const json = await response.json()
      setDashboard(json)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load Docker data')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchDashboard()
    const interval = window.setInterval(fetchDashboard, 10000)
    return () => window.clearInterval(interval)
  }, [])

  const handleAction = async (containerId: string, action: string) => {
    const actionLabels: Record<string, string> = {
      start: 'Starting',
      stop: 'Stopping',
      restart: 'Restarting',
    }

    const nextStateByAction: Record<string, string> = {
      start: 'starting',
      stop: 'stopping',
      restart: 'restarting',
    }

    const nextLabel = actionLabels[action] ?? action
    setPendingActions((current) => ({ ...current, [containerId]: action }))
    setDashboard((current) => {
      if (!current) return current
      return {
        ...current,
        containers: (current.containers ?? []).map((container: any) =>
          container.id === containerId
            ? {
                ...container,
                state: nextStateByAction[action] ?? container.state,
                status: nextLabel,
              }
            : container,
        ),
      }
    })

    try {
      const response = await fetch(`${API_BASE}/containers/${containerId}/${action}`, {
        method: 'POST',
      })

      if (!response.ok) {
        const payload = await response.json().catch(() => ({ detail: 'Action failed' }))
        throw new Error(payload.detail || 'Action failed')
      }

      await fetchDashboard()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed')
    } finally {
      setPendingActions((current) => {
        const next = { ...current }
        delete next[containerId]
        return next
      })
    }
  }

  const handleImageAction = async (imageId: string, action: string) => {
    try {
      const response = await fetch(`${API_BASE}/images/${imageId}/${action}`, {
        method: 'POST',
      })

      if (!response.ok) {
        const payload = await response.json().catch(() => ({ detail: 'Image action failed' }))
        throw new Error(payload.detail || 'Image action failed')
      }

      await fetchDashboard()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Image action failed')
    }
  }

  const handlePullImage = async (repository: string, tag = 'latest') => {
    try {
      const response = await fetch(`${API_BASE}/images/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repository, tag }),
      })

      if (!response.ok) {
        const payload = await response.json().catch(() => ({ detail: 'Image pull failed' }))
        throw new Error(payload.detail || 'Image pull failed')
      }

      await fetchDashboard()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Image pull failed')
    }
  }

  const handleCreateNetwork = async (name: string, driver = 'bridge', internal = false, attachable = false) => {
    const trimmedName = (name || '').trim()
    if (!trimmedName) {
      throw new Error('Network name is required')
    }

    const response = await fetch(`${API_BASE}/networks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: trimmedName, driver, internal, attachable }),
    })

    if (!response.ok) {
      const payload = await response.json().catch(() => ({ detail: 'Network creation failed' }))
      throw new Error(payload.detail || 'Network creation failed')
    }

    await fetchDashboard()
  }

  const handleNetworkAction = async (networkId: string, action: string) => {
    const tag = `network:${networkId}`
    setPendingActions((current) => ({ ...current, [tag]: action }))

    try {
      const response = await fetch(`${API_BASE}/networks/${networkId}/${action}`, {
        method: 'POST',
      })

      if (!response.ok) {
        const payload = await response.json().catch(() => ({ detail: 'Network action failed' }))
        throw new Error(payload.detail || 'Network action failed')
      }

      await fetchDashboard()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network action failed')
    } finally {
      setPendingActions((current) => {
        const next = { ...current }
        delete next[tag]
        return next
      })
    }
  }

  const handleScanImage = async (imageRef: string) => {
    const normalizedRef = (imageRef || '').trim()
    if (!normalizedRef) return null

    setScanningImages((current) => ({ ...current, [normalizedRef]: true }))

    try {
      setError('')
      const response = await fetch(`${API_BASE}/images/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: normalizedRef }),
      })

      const payload = await response.json().catch(() => ({ status: 'error', detail: 'Scan failed' }))
      if (!response.ok) {
        throw new Error(payload.detail || 'Scan failed')
      }

      setScanResults((current) => ({ ...current, [normalizedRef]: payload }))
      return payload
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Scan failed'
      setError(message)
      return null
    } finally {
      setScanningImages((current) => {
        const next = { ...current }
        delete next[normalizedRef]
        return next
      })
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0b0f17] text-slate-200">
        Loading Docker dashboard...
      </div>
    )
  }

  if (error && !dashboard) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0b0f17] text-red-300">
        {error}
      </div>
    )
  }

  return (
    <DockerControlPlaneUI
      dashboard={dashboard ?? { summary: { totalContainers: 0, running: 0, stopped: 0, totalImages: 0, totalVolumes: 0, totalNetworks: 0 }, containers: [], images: [], volumes: [], networks: [] }}
      pendingActions={pendingActions}
      onContainerAction={handleAction}
      onImageAction={handleImageAction}
      onPullImage={handlePullImage}
      onCreateNetwork={handleCreateNetwork}
      onNetworkAction={handleNetworkAction}
      onScanImage={handleScanImage}
      scanResults={scanResults}
      scanningImages={scanningImages}
      refresh={fetchDashboard}
    />
  )
}
