import { useEffect, useMemo, useRef, useState } from 'react'
import IconButton from '@mui/material/IconButton'
import Tooltip from '@mui/material/Tooltip'
import CloseRoundedIcon from '@mui/icons-material/CloseRounded'
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded'
import OpenInNewRoundedIcon from '@mui/icons-material/OpenInNewRounded'
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded'
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded'
import RestartAltRoundedIcon from '@mui/icons-material/RestartAltRounded'
import StopRoundedIcon from '@mui/icons-material/StopRounded'
import TerminalRoundedIcon from '@mui/icons-material/TerminalRounded'
import { Terminal } from 'xterm'
import { FitAddon } from '@xterm/addon-fit'
import 'xterm/css/xterm.css'
import './App.css'

const API_BASE = import.meta.env.VITE_API_URL
  ? `${import.meta.env.VITE_API_URL}/api`
  : '/api'

function statusTone(status) {
  if (!status) return 'neutral'
  const normalized = status.toLowerCase()
  if (normalized.includes('running') || normalized.includes('up') || normalized.includes('restarting')) return 'success'
  if (normalized.includes('exited') || normalized.includes('stopped') || normalized.includes('paused')) return 'warning'
  return 'neutral'
}

function formatPortMappings(ports) {
  if (!ports || Object.keys(ports).length === 0) {
    return 'No ports exposed'
  }

  const formatted = Object.entries(ports).flatMap(([containerPort, bindings]) => {
    if (!bindings || bindings.length === 0) return [containerPort]
    return bindings.map((binding) => (binding ? `${containerPort} → ${binding}` : containerPort))
  })

  return formatted.join(', ')
}

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(value >= 10 || index === 0 ? 0 : 1)} ${units[index]}`
}

function formatRelativeTime(isoString) {
  if (!isoString) return 'Unknown'
  const then = new Date(isoString)
  const diffMinutes = Math.max(1, Math.round((Date.now() - then.getTime()) / 60000))
  if (diffMinutes < 60) return `${diffMinutes} min ago`
  const diffHours = Math.round(diffMinutes / 60)
  if (diffHours < 24) return `${diffHours} hr ago`
  const diffDays = Math.round(diffHours / 24)
  return `${diffDays} day${diffDays === 1 ? '' : 's'} ago`
}

function App() {
  const [dashboard, setDashboard] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selectedContainerId, setSelectedContainerId] = useState('')
  const [selectedContainerLogs, setSelectedContainerLogs] = useState('')
  const [searchTerm, setSearchTerm] = useState('')
  const [imagePullInput, setImagePullInput] = useState('')
  const terminalRef = useRef(null)
  const terminalDrawerRef = useRef(null)
  const socketRef = useRef(null)

  const fetchDashboard = async () => {
    try {
      setError('')
      const response = await fetch(`${API_BASE}/dashboard`)
      if (!response.ok) {
        throw new Error('Unable to load Docker data')
      }
      const data = await response.json()
      setDashboard(data)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchDashboard()
    const timer = window.setInterval(fetchDashboard, 10000)
    return () => window.clearInterval(timer)
  }, [])

  const containers = dashboard?.containers ?? []
  const images = dashboard?.images ?? []

  const filteredContainers = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    if (!query) return containers
    return containers.filter((container) => {
      const haystack = [container.name, container.image, container.status, container.state, container.id]
        .join(' ')
        .toLowerCase()
      return haystack.includes(query)
    })
  }, [containers, searchTerm])

  const filteredImages = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    if (!query) return images
    return images.filter((image) => {
      const haystack = [image.tags.join(' '), image.repository, image.tag, image.id]
        .join(' ')
        .toLowerCase()
      return haystack.includes(query)
    })
  }, [images, searchTerm])

  const selectedContainer = containers.find((container) => container.id === selectedContainerId) ?? null

  const imageUsage = useMemo(() => {
    return images.reduce((total, image) => total + (image.size || 0), 0)
  }, [images])

  const handleAction = async (containerId, action) => {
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
      setError(err.message)
    }
  }

  const handleImageAction = async (imageId, action) => {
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
      setError(err.message)
    }
  }

  const handlePullImage = async () => {
    const value = imagePullInput.trim()
    if (!value) return

    const [repository, tag = 'latest'] = value.split(':')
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

      setImagePullInput('')
      await fetchDashboard()
    } catch (err) {
      setError(err.message)
    }
  }

  useEffect(() => {
    if (selectedContainerId && terminalDrawerRef.current) {
      terminalDrawerRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [selectedContainerId])

  useEffect(() => {
    if (!selectedContainerId) {
      setSelectedContainerLogs('')
      return undefined
    }

    const loadLogs = async () => {
      try {
        const response = await fetch(`${API_BASE}/containers/${selectedContainerId}/logs?tail=200`)
        if (!response.ok) {
          throw new Error('Unable to load logs')
        }
        const payload = await response.json()
        setSelectedContainerLogs(payload.logs || '')
      } catch (err) {
        setSelectedContainerLogs('Logs unavailable for this container.')
      }
    }

    loadLogs()

    const terminalElement = terminalRef.current
    if (!terminalElement) return undefined

    terminalElement.innerHTML = ''
    const terminal = new Terminal({
      cursorBlink: true,
      theme: {
        background: '#06131f',
        foreground: '#e2e8f0',
        cursor: '#7dd3fc',
        black: '#0f172a',
        red: '#f87171',
        green: '#34d399',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e2e8f0',
      },
      fontSize: 14,
      rows: 24,
      cols: 100,
      scrollback: 4000,
    })

    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(terminalElement)
    fitAddon.fit()

    const host = window.location.hostname || 'localhost'
    const wsProtocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
    const socket = new WebSocket(`${wsProtocol}://${host}:8000/api/containers/${selectedContainerId}/terminal`)
    socketRef.current = socket

    socket.addEventListener('open', () => {
      terminal.writeln('Connected to container shell...')
    })

    socket.addEventListener('message', (event) => {
      terminal.write(event.data)
    })

    socket.addEventListener('close', () => {
      terminal.writeln('\r\nConnection closed.')
    })

    terminal.onData((data) => {
      socket.send(data)
    })

    const resizeHandler = () => fitAddon.fit()
    window.addEventListener('resize', resizeHandler)

    return () => {
      window.removeEventListener('resize', resizeHandler)
      terminal.dispose()
      socket.close()
      socketRef.current = null
    }
  }, [selectedContainerId])

  if (loading) {
    return <div className="app-shell"><div className="loading-panel">Loading Docker environment…</div></div>
  }

  if (error) {
    return (
      <div className="app-shell">
        <div className="error-panel">
          <h2>Connection error</h2>
          <p>{error}</p>
          <p>Make sure the Docker daemon is running and the backend is listening on port 8000.</p>
          <button type="button" onClick={fetchDashboard}>Retry</button>
        </div>
      </div>
    )
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Container management</p>
          <h1>Docker control plane</h1>
        </div>
        <div className="topbar-actions">
          <button type="button" className="secondary" onClick={() => setSearchTerm('')}>Clear filter</button>
          <Tooltip title="Refresh dashboard">
            <IconButton className="icon-action-button refresh" onClick={fetchDashboard} aria-label="Refresh dashboard">
              <RefreshRoundedIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        </div>
      </header>

      <section className="stats-grid">
        <div className="stat-card">
          <span>Total containers</span>
          <strong>{dashboard?.summary?.totalContainers ?? 0}</strong>
        </div>
        <div className="stat-card success">
          <span>Running</span>
          <strong>{dashboard?.summary?.running ?? 0}</strong>
        </div>
        <div className="stat-card warning">
          <span>Stopped</span>
          <strong>{dashboard?.summary?.stopped ?? 0}</strong>
        </div>
        <div className="stat-card accent">
          <span>Images</span>
          <strong>{dashboard?.summary?.totalImages ?? 0}</strong>
        </div>
      </section>

      <section className="toolbar-panel">
        <div className="search-box">
          <span className="search-icon">⌕</span>
          <input
            type="text"
            value={searchTerm}
            placeholder="Search containers, images, or ports"
            onChange={(event) => setSearchTerm(event.target.value)}
          />
        </div>
        <div className="toolbar-badges">
          <span className="badge neutral">{filteredContainers.length} visible</span>
          <span className="badge success">{containers.filter((container) => container.state === 'running').length} live</span>
          <span className="badge accent">{formatBytes(imageUsage)}</span>
        </div>
      </section>

      <section className="panel-grid">
        <div className="panel">
          <div className="panel-header">
            <h2>Containers</h2>
            <span>{filteredContainers.length} items</span>
          </div>

          <div className="list">
            {filteredContainers.length === 0 ? (
              <div className="empty-state">No containers match your current filter.</div>
            ) : (
              filteredContainers.map((container) => (
                <article
                  key={container.id}
                  className={`resource-card ${selectedContainerId === container.id ? 'selected' : ''}`}
                  onClick={() => setSelectedContainerId(container.id)}
                >
                  <div className="resource-main">
                    <div className="resource-title-wrap">
                      <h3>{container.name}</h3>
                      <p>{container.image}</p>
                    </div>
                    <span className={`status-pill ${statusTone(container.status)}`}>
                      {container.status}
                    </span>
                  </div>

                  <div className="meta-row">
                    <span>{container.state}</span>
                    <span>{formatPortMappings(container.ports)}</span>
                  </div>

                  <div className="actions">
                    <Tooltip title="Open console">
                      <IconButton className="icon-action-button" onClick={(event) => { event.stopPropagation(); setSelectedContainerId(container.id) }} aria-label={`Open ${container.name}`}>
                        <TerminalRoundedIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                    <Tooltip title="Start container">
                      <IconButton className="icon-action-button" onClick={(event) => { event.stopPropagation(); void handleAction(container.id, 'start') }} aria-label={`Start ${container.name}`}>
                        <PlayArrowRoundedIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                    <Tooltip title="Stop container">
                      <IconButton className="icon-action-button" onClick={(event) => { event.stopPropagation(); void handleAction(container.id, 'stop') }} aria-label={`Stop ${container.name}`}>
                        <StopRoundedIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                    <Tooltip title="Restart container">
                      <IconButton className="icon-action-button" onClick={(event) => { event.stopPropagation(); void handleAction(container.id, 'restart') }} aria-label={`Restart ${container.name}`}>
                        <RestartAltRoundedIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                    <Tooltip title="Remove container">
                      <IconButton className="icon-action-button danger" onClick={(event) => { event.stopPropagation(); void handleAction(container.id, 'remove') }} aria-label={`Remove ${container.name}`}>
                        <DeleteOutlineRoundedIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </div>
                </article>
              ))
            )}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <h2>Images</h2>
            <span>{filteredImages.length} items</span>
          </div>

          <div className="image-pull-box">
            <input
              type="text"
              value={imagePullInput}
              onChange={(event) => setImagePullInput(event.target.value)}
              placeholder="nginx:latest"
            />
            <button type="button" onClick={() => void handlePullImage()}>Pull image</button>
          </div>

          <div className="list">
            {filteredImages.length === 0 ? (
              <div className="empty-state small-empty">No images match your current filter.</div>
            ) : (
              filteredImages.map((image) => (
                <article key={image.id} className="resource-card compact">
                  <div className="resource-main">
                    <div className="resource-title-wrap">
                      <h3>{image.tags[0] || 'Unnamed image'}</h3>
                      <p>{image.id.slice(0, 12)}</p>
                    </div>
                    <span className="size-badge">{formatBytes(image.size)}</span>
                  </div>

                  <div className="meta-row">
                    <span>{image.repository}</span>
                    <span>{image.tag}</span>
                  </div>

                  <div className="actions">
                    <button type="button" className="danger" onClick={() => void handleImageAction(image.id, 'remove')}>Remove</button>
                  </div>
                </article>
              ))
            )}
          </div>
        </div>

        <aside className="panel details-panel">
          <div className="panel-header">
            <h2>Selected container</h2>
          </div>

          {!selectedContainer ? (
            <div className="detail-empty">
              <p>Select a container to inspect its health, ports, and runtime details.</p>
            </div>
          ) : (
            <>
              <div className="detail-hero">
                <div>
                  <p className="eyebrow small">{selectedContainer.state}</p>
                  <h3>{selectedContainer.name}</h3>
                </div>
                <span className={`status-pill ${statusTone(selectedContainer.status)}`}>
                  {selectedContainer.status}
                </span>
              </div>

              <div className="detail-grid">
                <div>
                  <label>Image</label>
                  <strong>{selectedContainer.image}</strong>
                </div>
                <div>
                  <label>Created</label>
                  <strong>{formatRelativeTime(selectedContainer.created)}</strong>
                </div>
                <div>
                  <label>Ports</label>
                  <strong>{formatPortMappings(selectedContainer.ports)}</strong>
                </div>
                <div>
                  <label>Command</label>
                  <strong>{Array.isArray(selectedContainer.command) ? selectedContainer.command.join(' ') : selectedContainer.command || 'N/A'}</strong>
                </div>
              </div>

              <div className="detail-actions">
                <Tooltip title="Open shell">
                  <IconButton className="icon-action-button" onClick={() => setSelectedContainerId(selectedContainer.id)} aria-label={`Open shell for ${selectedContainer.name}`}>
                    <TerminalRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
                <Tooltip title="Start container">
                  <IconButton className="icon-action-button" onClick={() => void handleAction(selectedContainer.id, 'start')} aria-label={`Start ${selectedContainer.name}`}>
                    <PlayArrowRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
                <Tooltip title="Stop container">
                  <IconButton className="icon-action-button" onClick={() => void handleAction(selectedContainer.id, 'stop')} aria-label={`Stop ${selectedContainer.name}`}>
                    <StopRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
                <Tooltip title="Restart container">
                  <IconButton className="icon-action-button" onClick={() => void handleAction(selectedContainer.id, 'restart')} aria-label={`Restart ${selectedContainer.name}`}>
                    <RestartAltRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              </div>
            </>
          )}
        </aside>
      </section>

      {selectedContainerId && (
        <section className="terminal-drawer" ref={terminalDrawerRef}>
          <div className="panel-header drawer-header">
            <h2>Container terminal</h2>
            <Tooltip title="Close shell">
              <IconButton className="icon-action-button close" onClick={() => setSelectedContainerId('')} aria-label="Close container terminal">
                <CloseRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </div>

          <div className="terminal-layout">
            <div className="log-pane">
              <div className="panel-header compact-header">
                <h3>Logs</h3>
              </div>
              <pre className="log-output">{selectedContainerLogs || 'No logs available yet.'}</pre>
            </div>

            <div className="terminal-pane">
              <div ref={terminalRef} className="terminal" />
            </div>
          </div>
        </section>
      )}
    </div>
  )
}

export default App
