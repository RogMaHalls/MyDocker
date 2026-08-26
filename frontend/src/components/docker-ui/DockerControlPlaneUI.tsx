import {
  ExternalLink,
  HardDrive,
  Loader2,
  Search,
} from 'lucide-react'
import IconButton from '@mui/material/IconButton'
import Tooltip from '@mui/material/Tooltip'
import CloseRoundedIcon from '@mui/icons-material/CloseRounded'
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded'
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded'
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded'
import RestartAltRoundedIcon from '@mui/icons-material/RestartAltRounded'
import StopRoundedIcon from '@mui/icons-material/StopRounded'
import TerminalRoundedIcon from '@mui/icons-material/TerminalRounded'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Terminal } from 'xterm'
import { FitAddon } from '@xterm/addon-fit'
import 'xterm/css/xterm.css'

type DashboardPayload = {
  summary?: {
    totalContainers?: number
    running?: number
    stopped?: number
    totalImages?: number
    totalVolumes?: number
    totalNetworks?: number
  }
  system?: {
    cpuPercent?: number
    memoryPercent?: number
    memoryUsedBytes?: number
    memoryLimitBytes?: number
  }
  containers?: Array<{
    id: string
    name: string
    image: string
    state?: string
    status?: string
    ports?: Record<string, string[]>
    cpuPercent?: number
    memoryPercent?: number
  }>
  images?: Array<{
    id: string
    repository: string
    tag: string
    tags?: string[]
    size?: number
  }>
  volumes?: Array<{
    name: string
    driver?: string
    mountpoint?: string
    scope?: string
    labels?: Record<string, string>
    status?: Record<string, string>
  }>
  networks?: Array<{
    id: string
    name: string
    driver?: string
    scope?: string
    internal?: boolean
    attachable?: boolean
    labels?: Record<string, string>
    containerCount?: number
  }>
}

type Props = {
  dashboard: DashboardPayload
  pendingActions: Record<string, string>
  onContainerAction: (containerId: string, action: string) => Promise<void>
  onImageAction: (imageId: string, action: string) => Promise<void>
  onPullImage: (repository: string, tag?: string) => Promise<void>
  onCreateNetwork: (name: string, driver?: string, internal?: boolean, attachable?: boolean) => Promise<void>
  onNetworkAction: (networkId: string, action: string) => Promise<void>
  onScanImage: (imageRef: string) => Promise<any>
  scanResults: Record<string, any>
  scanningImages: Record<string, boolean>
  refresh: () => Promise<void>
}

function formatBytes(value?: number) {
  if (!value || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size.toFixed(size >= 10 || index === 0 ? 0 : 1)} ${units[index]}`
}

function getPortBadges(ports?: Record<string, string[]>) {
  if (!ports || Object.keys(ports).length === 0) return ['No ports exposed']

  return Object.entries(ports).flatMap(([containerPort, bindings]) => {
    if (!bindings || bindings.length === 0) return [containerPort]
    return bindings.map((binding) => `${containerPort} → ${binding}`)
  })
}

function buildSparklineSeries(baseValue: number, spread = 12) {
  const safeBase = Math.max(0, Math.min(100, Number(baseValue) || 0))
  const offsets = [-0.32, -0.16, 0.08, 0.26, -0.12, 0.18]

  return offsets.map((offset, index) => {
    const wave = Math.sin((index + 1) * 1.5) * spread * 0.7
    const jitter = Math.cos((index + 1) * 2.1) * spread * 0.45
    const nextValue = safeBase + (offset * spread) + wave + jitter
    return Math.max(0, Math.min(100, nextValue))
  })
}

function Sparkline({ values, accent }: { values: number[]; accent: string }) {
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * 100
      const y = 100 - value
      return `${x},${y}`
    })
    .join(' ')

  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="h-10 w-24">
      <polyline
        fill="none"
        stroke={accent}
        strokeWidth="3"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={points}
      />
    </svg>
  )
}

function MetricRing({ label, value, color }: { label: string; value: number; color: string }) {
  const circumference = 2 * Math.PI * 40
  const offset = circumference - (value / 100) * circumference

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="relative flex h-16 w-16 items-center justify-center">
        <svg className="h-16 w-16 -rotate-90" viewBox="0 0 100 100">
          <circle cx="50" cy="50" r="40" stroke="#1e293b" strokeWidth="10" fill="none" />
          <circle
            cx="50"
            cy="50"
            r="40"
            stroke={color}
            strokeWidth="10"
            fill="none"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            strokeLinecap="round"
          />
        </svg>
        <div className="absolute text-[10px] font-semibold text-slate-200">{value}%</div>
      </div>
      <span className="text-[10px] uppercase tracking-[0.18em] text-slate-400">{label}</span>
    </div>
  )
}

export function DockerControlPlaneUI({
  dashboard,
  pendingActions,
  onContainerAction,
  onImageAction,
  onPullImage,
  onCreateNetwork,
  onNetworkAction,
  onScanImage,
  scanResults,
  scanningImages,
  refresh,
}: Props) {
  const [searchTerm, setSearchTerm] = useState('')
  const [pullValue, setPullValue] = useState('')
  const [networkName, setNetworkName] = useState('')
  const [networkDriver, setNetworkDriver] = useState('bridge')
  const [networkInternal, setNetworkInternal] = useState(false)
  const [networkAttachable, setNetworkAttachable] = useState(false)
  const [selectedContainerId, setSelectedContainerId] = useState<string | null>(null)
  const [selectedContainerLogs, setSelectedContainerLogs] = useState('')
  const [activeTab, setActiveTab] = useState<'containers' | 'images' | 'volumes' | 'networks'>('containers')
  const [focusImageKey, setFocusImageKey] = useState<string | null>(null)
  const terminalRef = useRef<HTMLDivElement | null>(null)
  const logViewRef = useRef<HTMLPreElement | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const imageCardRefs = useRef<Record<string, HTMLDivElement | null>>({})

  const summary = dashboard.summary ?? {
    totalContainers: 0,
    running: 0,
    stopped: 0,
    totalImages: 0,
    totalVolumes: 0,
    totalNetworks: 0,
  }
  const system = dashboard.system ?? {
    cpuPercent: 0,
    memoryPercent: 0,
    memoryUsedBytes: 0,
    memoryLimitBytes: 0,
  }

  const containers = dashboard.containers ?? []
  const images = dashboard.images ?? []
  const volumes = dashboard.volumes ?? []
  const networks = dashboard.networks ?? []

  const navItems = [
    { key: 'containers', label: 'Containers' },
    { key: 'images', label: 'Images' },
    { key: 'volumes', label: 'Volumes' },
    { key: 'networks', label: 'Networks' },
  ] as const

  const filteredContainers = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    const matching = !query
      ? containers
      : containers.filter((container) => {
          const haystack = [container.name, container.image, container.status, container.state, container.id].join(' ').toLowerCase()
          return haystack.includes(query)
        })

    return [...matching].sort((a, b) => {
      const aRunning = ['running', 'restarting', 'paused', 'up'].includes((a.state || a.status || 'stopped').toLowerCase())
      const bRunning = ['running', 'restarting', 'paused', 'up'].includes((b.state || b.status || 'stopped').toLowerCase())
      if (aRunning === bRunning) return 0
      return aRunning ? -1 : 1
    })
  }, [containers, searchTerm])

  const filteredImages = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    if (!query) return images
    return images.filter((image) => {
      const haystack = [image.tags?.join(' ') ?? '', image.repository, image.tag, image.id].join(' ').toLowerCase()
      return haystack.includes(query)
    })
  }, [images, searchTerm])

  const filteredVolumes = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    if (!query) return volumes
    return volumes.filter((volume) => {
      const haystack = [volume.name, volume.driver, volume.mountpoint, volume.scope].join(' ').toLowerCase()
      return haystack.includes(query)
    })
  }, [volumes, searchTerm])

  const filteredNetworks = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    if (!query) return networks
    return networks.filter((network) => {
      const haystack = [network.name, network.driver, network.scope, network.id].join(' ').toLowerCase()
      return haystack.includes(query)
    })
  }, [networks, searchTerm])

  const totalImageSize = useMemo(
    () => images.reduce((sum, image) => sum + (image.size ?? 0), 0),
    [images],
  )

  const handlePull = async () => {
    const value = pullValue.trim()
    if (!value) return
    const [repository, tag] = value.split(':')
    await onPullImage(repository, tag ?? 'latest')
    setPullValue('')
    await refresh()
  }

  const selectedContainer = containers.find((container) => container.id === selectedContainerId) ?? null

  useEffect(() => {
    if (logViewRef.current) {
      logViewRef.current.scrollTop = logViewRef.current.scrollHeight
    }
  }, [selectedContainerLogs, selectedContainerId])

  useEffect(() => {
    if (!selectedContainerId) {
      setSelectedContainerLogs('')
      if (socketRef.current) {
        socketRef.current.close()
        socketRef.current = null
      }
      if (terminalRef.current) {
        terminalRef.current.innerHTML = ''
      }
      return undefined
    }

    const loadLogs = async () => {
      try {
        setSelectedContainerLogs('Loading logs...')
        const response = await fetch(`/api/containers/${selectedContainerId}/logs?tail=200`)
        if (!response.ok) {
          throw new Error('Unable to load logs')
        }
        const payload = await response.json()
        setSelectedContainerLogs(payload.logs || 'No logs available for this container.')
      } catch {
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
      },
      fontSize: 12,
      rows: 18,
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
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(data)
      }
    })

    const resizeHandler = () => fitAddon.fit()
    window.addEventListener('resize', resizeHandler)

    return () => {
      window.removeEventListener('resize', resizeHandler)
      terminal.dispose()
      if (socketRef.current) {
        socketRef.current.close()
        socketRef.current = null
      }
    }
  }, [selectedContainerId])

  const renderMainContent = () => {
    if (activeTab === 'containers') {
      return (
        <div className="space-y-3">
          {filteredContainers.map((container) => {
            const pendingAction = pendingActions[container.id]
            const scanKey = (container.image || '').trim()
            const isScanningImage = !!scanKey && !!scanningImages[scanKey]
            const scan = scanKey ? scanResults[scanKey] : null
            const state = (() => {
              if (pendingAction === 'start') return 'starting'
              if (pendingAction === 'stop') return 'stopping'
              if (pendingAction === 'restart') return 'restarting'
              return (container.state || container.status || 'stopped').toLowerCase()
            })()
            const visibleStatus = pendingAction
              ? {
                  start: 'Starting',
                  stop: 'Stopping',
                  restart: 'Restarting',
                }[pendingAction] ?? container.status
              : (container.status ?? 'No status')
            const isRunning = ['running', 'restarting', 'up', 'paused'].includes(state)
            const portBadges = getPortBadges(container.ports)
            const accent = isRunning ? '#22d3ee' : '#fbbf24'
            const containerCpu = Math.max(0, Math.min(100, Number(container.cpuPercent ?? system.cpuPercent ?? 0)))
            const containerRam = Math.max(0, Math.min(100, Number(container.memoryPercent ?? system.memoryPercent ?? 0)))
            const sampleCpu = isRunning ? buildSparklineSeries(containerCpu, 12) : [4, 8, 6, 5, 4, 7, 5, 3, 4, 5, 4, 3]
            const sampleRam = isRunning ? buildSparklineSeries(containerRam, 14) : [12, 14, 15, 14, 16, 15, 14, 13, 12, 14, 13, 13]

            return (
              <div key={container.id} className="grid grid-cols-[1.15fr_1.5fr_1.1fr_1.2fr_1.2fr] items-center gap-3 rounded-2xl border border-slate-800 bg-[#131924] p-3">
                <div className="flex items-center gap-3">
                  <div className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-800">
                    <span className="text-[10px] font-bold text-emerald-300">{isRunning ? '●' : '◐'}</span>
                  </div>
                  <div>
                    <div className={['inline-flex rounded-full border px-2 py-1 text-[9px] font-semibold uppercase tracking-[0.2em]', isRunning ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' : 'border-amber-500/30 bg-amber-500/10 text-amber-300'].join(' ')}>
                      {state}
                    </div>
                    <div className="mt-1 text-[10px] text-slate-400">{visibleStatus}</div>
                  </div>
                </div>

                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-slate-100">{container.name || container.id}</span>
                  </div>
                  <div className="mt-1 truncate text-[11px] text-slate-400">{container.image}</div>
                  <div className="mt-2 flex items-center gap-2">
                    <span className="text-[9px] uppercase tracking-[0.18em] text-slate-500">Vulnerabilities</span>
                    {scan ? (
                      <button
                        type="button"
                        onClick={() => {
                          const imageRef = (container.image || '').trim()
                          if (imageRef) {
                            setFocusImageKey(imageRef)
                            setActiveTab('images')
                          }
                        }}
                        className={[
                          'inline-flex rounded-full border px-2 py-0.5 text-[9px] font-semibold transition hover:brightness-110',
                          scan.summary?.status === 'clean' ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' :
                          scan.summary?.status === 'critical' ? 'border-red-500/30 bg-red-500/10 text-red-300' :
                          scan.summary?.status === 'high' ? 'border-orange-500/30 bg-orange-500/10 text-orange-300' :
                          'border-slate-600 bg-slate-800 text-slate-200'
                        ].join(' ')}
                        aria-label={`Jump to image ${container.image} in Images tab`}
                      >
                        {scan.summary?.status === 'clean' ? 'Clean' : scan.summary?.status === 'critical' ? `${scan.summary?.critical ?? 0} critical` : scan.summary?.status === 'high' ? `${scan.summary?.high ?? 0} high` : scan.summary?.status ?? 'Unknown'}
                      </button>
                    ) : container.security?.status === 'unavailable' ? (
                      <span className="inline-flex rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[9px] text-slate-300">
                        Unavailable
                      </span>
                    ) : (
                      <span className={[
                        'inline-flex rounded-full border px-2 py-0.5 text-[9px] font-semibold',
                        container.security?.status === 'clean' ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' :
                        container.security?.status === 'critical' ? 'border-red-500/30 bg-red-500/10 text-red-300' :
                        container.security?.status === 'high' ? 'border-orange-500/30 bg-orange-500/10 text-orange-300' :
                        'border-slate-600 bg-slate-800 text-slate-200'
                      ].join(' ')}>
                        {container.security?.status === 'clean'
                          ? 'Clean'
                          : container.security?.status === 'critical'
                            ? `${container.security?.critical ?? 0} critical / ${container.security?.high ?? 0} high`
                            : container.security?.status === 'high'
                              ? `${container.security?.critical ?? 0} critical / ${container.security?.high ?? 0} high`
                              : 'Unknown'}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {['start', 'stop', 'console', 'restart', 'scan', 'remove'].map((action) => {
                    if (action === 'start' && isRunning) return null
                    if (action === 'stop' && !isRunning) return null
                    if (action === 'scan' && !scanKey) return null

                    const actionProps = {
                      onClick: () => {
                        if (action === 'console') {
                          setSelectedContainerId(container.id)
                          return
                        }
                        if (action === 'scan') {
                          void onScanImage(scanKey)
                          return
                        }
                        onContainerAction(container.id, action)
                      },
                      className: ['!border !border-slate-700 !bg-[#1d2b42] !text-cyan-200 hover:!bg-[#243853]', action === 'remove' ? '!border-red-500/30 !bg-red-500/10 !text-red-300 hover:!bg-red-500/20' : action === 'scan' ? '!border-cyan-500/40 !bg-cyan-500/10 !text-cyan-200 hover:!bg-cyan-500/20' : ''].join(' '),
                    }

                    const icons: Record<string, React.ReactNode> = {
                      start: <PlayArrowRoundedIcon fontSize="small" />,
                      stop: <StopRoundedIcon fontSize="small" />,
                      console: <TerminalRoundedIcon fontSize="small" />,
                      restart: <RestartAltRoundedIcon fontSize="small" />,
                      scan: isScanningImage ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />,
                      remove: <DeleteOutlineRoundedIcon fontSize="small" />,
                    }

                    if (action === 'console') {
                      return (
                        <Tooltip key={action} title="Open Console">
                          <IconButton
                            {...actionProps}
                            aria-label={`Open Console for ${container.name}`}
                            size="small"
                            className="!border !border-cyan-500/40 !bg-cyan-500/10 !text-cyan-200 hover:!bg-cyan-500/20"
                          >
                            {icons[action]}
                          </IconButton>
                        </Tooltip>
                      )
                    }

                    if (action === 'scan') {
                      return (
                        <Tooltip key={action} title={isScanningImage ? 'Scanning image...' : 'Scan image'}>
                          <IconButton
                            {...actionProps}
                            aria-label={isScanningImage ? `Scanning ${container.image}` : `Scan image ${container.image}`}
                            size="small"
                            disabled={isScanningImage}
                          >
                            {icons[action]}
                          </IconButton>
                        </Tooltip>
                      )
                    }

                    return (
                      <Tooltip key={action} title={action.charAt(0).toUpperCase() + action.slice(1)}>
                        <IconButton {...actionProps} aria-label={`${action} ${container.name}`} size="small">
                          {icons[action]}
                        </IconButton>
                      </Tooltip>
                    )
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-300">
                  {portBadges.slice(0, 3).map((port) => (
                    <button key={port} className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-950/60 px-2 py-1 text-[10px] text-slate-200 hover:border-cyan-500/40 hover:text-cyan-300">
                      {port}
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  ))}
                </div>

                <div className="flex items-center justify-end gap-3">
                  <div className="flex flex-col items-end gap-2">
                    <div className="flex items-center gap-2 text-[10px] text-slate-400">
                      <span>CPU</span>
                      <span className="text-cyan-300">{containerCpu}%</span>
                    </div>
                    <Sparkline values={sampleCpu} accent={accent} />
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    <div className="flex items-center gap-2 text-[10px] text-slate-400">
                      <span>RAM</span>
                      <span className="text-emerald-300">{containerRam}%</span>
                    </div>
                    <Sparkline values={sampleRam} accent="#34d399" />
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )
    }

    if (activeTab === 'images') {
      return (
        <div className="space-y-3">
          {filteredImages.map((image) => {
            const scan = scanResults[`${image.repository}:${image.tag}`]
            const imageKey = `${image.repository}:${image.tag}`
            return (
              <div
                key={image.id}
                id={imageKey}
                ref={(el) => {
                  imageCardRefs.current[imageKey] = el
                }}
                className="rounded-2xl border border-slate-800 bg-[#131924] p-3 transition hover:border-slate-700"
              >
                <div className="mb-2 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-slate-100">{image.repository}:{image.tag}</div>
                    <div className="mt-1 text-[10px] uppercase tracking-[0.18em] text-slate-500">{image.id.slice(0, 12)}</div>
                  </div>
                  <span className="rounded-full border border-slate-700 bg-slate-900 px-2 py-1 text-[9px] uppercase tracking-[0.12em] text-slate-300">
                    {formatBytes(image.size)}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-[10px] uppercase tracking-[0.18em] text-slate-400">
                    <HardDrive className="h-3.5 w-3.5" />
                    {image.tag}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => void onScanImage(`${image.repository}:${image.tag}`)}
                      disabled={!!scanningImages[`${image.repository}:${image.tag}`]}
                      className="flex items-center gap-1 rounded-lg border border-cyan-500/20 bg-cyan-500/10 px-2 py-1 text-[10px] font-medium text-cyan-300 transition hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {scanningImages[`${image.repository}:${image.tag}`] ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Scanning...
                        </>
                      ) : (
                        'Scan'
                      )}
                    </button>
                    <button onClick={() => onImageAction(image.id, 'remove')} className="rounded-lg border border-red-500/20 bg-red-500/10 px-2 py-1 text-[10px] font-medium text-red-300 transition hover:bg-red-500/20">
                      Remove
                    </button>
                  </div>
                </div>

                {scan && (
                  <div className="mt-3 rounded-xl border border-slate-700 bg-slate-950/70 p-2 text-[11px] text-slate-200">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="font-semibold uppercase tracking-[0.12em] text-slate-400">Scan result</span>
                      <span className={[
                        'rounded-full border px-2 py-0.5 text-[9px] font-semibold',
                        scan.summary?.status === 'clean' ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' :
                        scan.summary?.status === 'critical' ? 'border-red-500/30 bg-red-500/10 text-red-300' :
                        scan.summary?.status === 'high' ? 'border-orange-500/30 bg-orange-500/10 text-orange-300' :
                        'border-slate-600 bg-slate-800 text-slate-200'
                      ].join(' ')}>
                        {scan.summary?.status ?? 'unknown'}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-3 text-[10px] text-slate-300">
                      <span>Critical: {scan.summary?.critical ?? 0}</span>
                      <span>High: {scan.summary?.high ?? 0}</span>
                      <span>Medium: {scan.summary?.medium ?? 0}</span>
                      <span>Low: {scan.summary?.low ?? 0}</span>
                    </div>
                    {(scan.summary?.vulnerabilities?.length ?? 0) > 0 ? (
                      <div className="mt-2 border-t border-slate-800 pt-2">
                        <div className="mb-1 text-[9px] uppercase tracking-[0.15em] text-slate-500">CVE list</div>
                        <ul className="space-y-1">
                          {scan.summary.vulnerabilities.slice(0, 8).map((vuln: any, index: number) => {
                            const cveId = String(vuln.id || 'unknown')
                            const cveUrl = cveId && cveId !== 'unknown' ? `https://www.cve.org/CVERecord?id=${encodeURIComponent(cveId)}` : null

                            return (
                              <li key={`${cveId}-${index}`} className="flex items-center justify-between gap-3 rounded-md bg-slate-900/80 px-2 py-1">
                                <span className="min-w-0 truncate text-slate-200">
                                  {cveUrl ? (
                                    <a href={cveUrl} target="_blank" rel="noreferrer" className="text-cyan-300 underline decoration-dotted underline-offset-2 hover:text-cyan-200">
                                      [CVE Record: {cveId}](https://www.cve.org/CVERecord?id={encodeURIComponent(cveId)})
                                    </a>
                                  ) : (
                                    cveId
                                  )}
                                </span>
                                <span className={[
                                  'rounded-full border px-1.5 py-0.5 text-[8px] uppercase tracking-[0.12em]',
                                  vuln.severity === 'critical' ? 'border-red-500/30 bg-red-500/10 text-red-300' :
                                  vuln.severity === 'high' ? 'border-orange-500/30 bg-orange-500/10 text-orange-300' :
                                  vuln.severity === 'medium' ? 'border-amber-500/30 bg-amber-500/10 text-amber-300' :
                                  'border-slate-600 bg-slate-800 text-slate-200'
                                ].join(' ')}>{vuln.severity || 'unknown'}</span>
                              </li>
                            )
                          })}
                        </ul>
                      </div>
                    ) : (
                      <div className="mt-2 text-[10px] text-emerald-300">No CVEs detected.</div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )
    }

    if (activeTab === 'volumes') {
      return (
        <div className="space-y-3">
          {filteredVolumes.map((volume) => (
            <div key={volume.name} className="rounded-2xl border border-slate-800 bg-[#131924] p-3">
              <div className="mb-2 flex items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-slate-100">{volume.name}</div>
                  <div className="mt-1 text-[10px] uppercase tracking-[0.18em] text-slate-500">{volume.driver || 'local'}</div>
                </div>
                <span className="rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 text-[9px] uppercase tracking-[0.12em] text-cyan-300">
                  {volume.scope || 'local'}
                </span>
              </div>
              <div className="space-y-1 text-[11px] text-slate-300">
                <div><span className="text-slate-400">Mount:</span> {volume.mountpoint || 'unknown'}</div>
                <div><span className="text-slate-400">Created:</span> {volume.created || 'n/a'}</div>
              </div>
            </div>
          ))}
        </div>
      )
    }

    return (
      <div className="space-y-3">
        {filteredNetworks.map((network) => {
          const pendingNetworkAction = pendingActions[`network:${network.id}`]
          return (
            <div key={network.id} className="rounded-2xl border border-slate-800 bg-[#131924] p-3">
              <div className="mb-2 flex items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-slate-100">{network.name}</div>
                  <div className="mt-1 text-[10px] uppercase tracking-[0.18em] text-slate-500">{network.driver || 'bridge'}</div>
                </div>
                <span className="rounded-full border border-violet-500/30 bg-violet-500/10 px-2 py-1 text-[9px] uppercase tracking-[0.12em] text-violet-300">
                  {network.scope || 'local'}
                </span>
              </div>
              <div className="space-y-1 text-[11px] text-slate-300">
                <div><span className="text-slate-400">Containers:</span> {network.containerCount ?? 0}</div>
                <div><span className="text-slate-400">Internal:</span> {network.internal ? 'Yes' : 'No'}</div>
                <div><span className="text-slate-400">Attachable:</span> {network.attachable ? 'Yes' : 'No'}</div>
              </div>
              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  onClick={() => void onNetworkAction(network.id, 'remove')}
                  disabled={!!pendingNetworkAction}
                  className="rounded-lg border border-red-500/20 bg-red-500/10 px-2 py-1 text-[10px] font-medium text-red-300 transition hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pendingNetworkAction ? 'Removing...' : 'Remove'}
                </button>
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-[#0b0f17] text-slate-100">
      <div className="flex min-h-screen">
        <aside className="w-[264px] border-r border-slate-800 bg-[#0f1724]/95 px-4 py-4">
          <div className="mb-6 flex items-center justify-between rounded-2xl border border-slate-700 bg-[#131924]/90 p-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-cyan-500/10 text-sm font-semibold text-cyan-300">
                D
              </div>
              <div>
                <div className="text-sm font-semibold text-slate-100">Docker Control</div>
                <div className="text-[10px] uppercase tracking-[0.2em] text-emerald-400">Engine online</div>
              </div>
            </div>
          </div>

          <div className="mb-6 rounded-2xl border border-slate-700 bg-[#131924] p-4">
            <div className="mb-5 flex items-center justify-between">
              <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400">System load</div>
              <div className="flex items-center gap-2 text-[10px] text-emerald-300">
                <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
                Healthy
              </div>
            </div>

            <div className="mb-4 flex items-center justify-center gap-4">
              <MetricRing label="CPU" value={Math.min(100, Math.max(0, Number(system.cpuPercent ?? 0)))} color="#22d3ee" />
              <MetricRing label="RAM" value={Math.min(100, Math.max(0, Number(system.memoryPercent ?? 0)))} color="#34d399" />
            </div>

            <div className="space-y-3">
              <div>
                <div className="mb-1 flex justify-between text-[10px] text-slate-400">
                  <span>Containers</span>
                  <span>{summary.totalContainers ?? 0}</span>
                </div>
                <div className="h-1.5 rounded-full bg-slate-800">
                  <div className="h-1.5 rounded-full bg-cyan-400" style={{ width: `${Math.min(100, ((summary.running ?? 0) / Math.max(1, summary.totalContainers ?? 1)) * 100)}%` }} />
                </div>
              </div>
              <div>
                <div className="mb-1 flex justify-between text-[10px] text-slate-400">
                  <span>Images</span>
                  <span>{summary.totalImages ?? 0}</span>
                </div>
                <div className="h-1.5 rounded-full bg-slate-800">
                  <div className="h-1.5 rounded-full bg-emerald-400" style={{ width: `${Math.min(100, ((summary.totalImages ?? 0) / 10) * 100)}%` }} />
                </div>
              </div>
            </div>
          </div>

          <nav className="space-y-2">
            {navItems.map((item) => (
              <button
                key={item.key}
                onClick={() => setActiveTab(item.key)}
                className={[
                  'relative flex w-full items-center justify-between rounded-xl border px-3 py-2.5 text-left text-sm transition',
                  activeTab === item.key ? 'border-cyan-500/30 bg-[#111c2a] text-white shadow-[inset_2px_0_0_#22d3ee]' : 'border-transparent bg-transparent text-slate-300 hover:border-slate-700 hover:bg-slate-800/40',
                ].join(' ')}
              >
                <span className="flex items-center gap-3">
                  <span className={['h-2 w-2 rounded-full', activeTab === item.key ? 'bg-cyan-400' : 'bg-slate-600'].join(' ')} />
                  {item.label}
                </span>
                <span className="text-[10px] uppercase tracking-[0.18em] text-slate-400">{item.key === 'containers' ? summary.totalContainers ?? 0 : item.key === 'images' ? summary.totalImages ?? 0 : item.key === 'volumes' ? summary.totalVolumes ?? 0 : summary.totalNetworks ?? 0}</span>
              </button>
            ))}
          </nav>
        </aside>

        <main className="flex-1 bg-[#0b0f17] px-4 py-4">
          <div className="rounded-2xl border border-slate-800 bg-[#0f1724] p-4 shadow-[0_0_0_1px_rgba(148,163,184,0.04)]">
            <div className="mb-4 flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex w-full items-center gap-3 rounded-xl border border-slate-700 bg-[#111827] px-3 py-2.5">
                <Search className="h-4 w-4 text-slate-400" />
                <input
                  value={searchTerm}
                  placeholder={activeTab === 'containers' ? 'Search containers, images, or ports' : activeTab === 'images' ? 'Search image tags or IDs' : activeTab === 'volumes' ? 'Search volumes or drivers' : 'Search networks or drivers'}
                  onChange={(event) => setSearchTerm(event.target.value)}
                  className="w-full bg-transparent text-sm text-slate-200 placeholder:text-slate-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="mb-4 grid grid-cols-4 gap-3">
              <div className="rounded-xl border border-slate-800 bg-[#131924] p-3">
                <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400">{activeTab === 'containers' ? 'Total' : activeTab === 'images' ? 'Images' : activeTab === 'volumes' ? 'Volumes' : 'Networks'}</div>
                <div className="mt-2 text-xl font-semibold text-white">
                  {activeTab === 'containers' ? summary.totalContainers ?? 0 : activeTab === 'images' ? summary.totalImages ?? 0 : activeTab === 'volumes' ? summary.totalVolumes ?? 0 : summary.totalNetworks ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-slate-800 bg-[#131924] p-3">
                <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400">{activeTab === 'containers' ? 'Running' : activeTab === 'images' ? 'Size' : activeTab === 'volumes' ? 'Mounted' : 'Attached'}</div>
                <div className="mt-2 text-xl font-semibold text-emerald-300">
                  {activeTab === 'containers' ? summary.running ?? 0 : activeTab === 'images' ? formatBytes(totalImageSize) : activeTab === 'volumes' ? volumes.length : networks.filter((network) => (network.containerCount ?? 0) > 0).length}
                </div>
              </div>
              <div className="rounded-xl border border-slate-800 bg-[#131924] p-3">
                <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400">{activeTab === 'containers' ? 'Image size' : activeTab === 'images' ? 'Latest' : activeTab === 'volumes' ? 'Drivers' : 'Scope'}</div>
                <div className="mt-2 text-xl font-semibold text-cyan-300">
                  {activeTab === 'containers' ? formatBytes(totalImageSize) : activeTab === 'images' ? images.length : activeTab === 'volumes' ? new Set(volumes.map((volume) => volume.driver || 'local')).size : new Set(networks.map((network) => network.scope || 'local')).size}
                </div>
              </div>
              <div className="rounded-xl border border-slate-800 bg-[#131924] p-3">
                <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400">{activeTab === 'containers' ? 'Stopped' : activeTab === 'images' ? 'Active' : activeTab === 'volumes' ? 'Local' : 'Internal'}</div>
                <div className="mt-2 text-xl font-semibold text-violet-300">
                  {activeTab === 'containers' ? summary.stopped ?? 0 : activeTab === 'images' ? images.filter((image) => image.tag && image.tag !== '<none>').length : activeTab === 'volumes' ? volumes.filter((volume) => (volume.scope || 'local') === 'local').length : networks.filter((network) => network.internal).length}
                </div>
              </div>
            </div>

            {renderMainContent()}
          </div>
        </main>

        {activeTab === 'images' ? (
          <aside className="w-[330px] border-l border-slate-800 bg-[#0f1724] p-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold text-white">Pull image</h2>
                <Tooltip title="Refresh dashboard">
                  <IconButton onClick={refresh} aria-label="Refresh dashboard" size="small" className="!border !border-slate-700 !bg-[#131924] !text-slate-200 hover:!bg-[#1b2434]">
                    <RefreshRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              </div>
              <div className="flex items-center gap-2 rounded-xl border border-slate-700 bg-[#111827] px-3 py-2">
                <input
                  value={pullValue}
                  onChange={(event) => setPullValue(event.target.value)}
                  placeholder="repo:tag"
                  className="w-full bg-transparent text-sm text-slate-200 placeholder:text-slate-500 focus:outline-none"
                />
                <button onClick={handlePull} className="rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-medium text-slate-950 transition hover:bg-cyan-400">
                  Pull
                </button>
              </div>
              <div className="rounded-2xl border border-slate-800 bg-[#131924] p-3 text-[11px] text-slate-300">
                Total image size: <span className="text-cyan-300">{formatBytes(totalImageSize)}</span>
              </div>
            </div>
          </aside>
        ) : activeTab === 'volumes' ? (
          <aside className="w-[330px] border-l border-slate-800 bg-[#0f1724] p-4">
            <div className="space-y-3">
              <div className="rounded-2xl border border-slate-800 bg-[#131924] p-3 text-[11px] text-slate-300">
                Volumes in Docker: <span className="text-cyan-300">{summary.totalVolumes ?? 0}</span>
              </div>
            </div>
          </aside>
        ) : activeTab === 'networks' ? (
          <aside className="w-[330px] border-l border-slate-800 bg-[#0f1724] p-4">
            <div className="space-y-3">
              <div className="rounded-2xl border border-slate-800 bg-[#131924] p-3 text-[11px] text-slate-300">
                Networks in Docker: <span className="text-cyan-300">{summary.totalNetworks ?? 0}</span>
              </div>

              <div className="rounded-2xl border border-slate-800 bg-[#131924] p-3">
                <div className="mb-3 text-sm font-semibold text-white">Create network</div>
                <div className="space-y-2">
                  <input
                    value={networkName}
                    onChange={(event) => setNetworkName(event.target.value)}
                    placeholder="network-name"
                    className="w-full rounded-lg border border-slate-700 bg-[#0b1020] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-cyan-500/40 focus:outline-none"
                  />
                  <select
                    value={networkDriver}
                    onChange={(event) => setNetworkDriver(event.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-[#0b1020] px-3 py-2 text-sm text-slate-100 focus:border-cyan-500/40 focus:outline-none"
                  >
                    <option value="bridge">bridge</option>
                    <option value="host">host</option>
                    <option value="overlay">overlay</option>
                    <option value="none">none</option>
                  </select>
                  <label className="flex items-center justify-between rounded-lg border border-slate-700 bg-[#0b1020] px-3 py-2 text-[11px] text-slate-300">
                    Internal
                    <input type="checkbox" checked={networkInternal} onChange={(event) => setNetworkInternal(event.target.checked)} className="h-4 w-4 accent-cyan-500" />
                  </label>
                  <label className="flex items-center justify-between rounded-lg border border-slate-700 bg-[#0b1020] px-3 py-2 text-[11px] text-slate-300">
                    Attachable
                    <input type="checkbox" checked={networkAttachable} onChange={(event) => setNetworkAttachable(event.target.checked)} className="h-4 w-4 accent-cyan-500" />
                  </label>
                  <button
                    type="button"
                    onClick={async () => {
                      const name = networkName.trim()
                      if (!name) return
                      await onCreateNetwork(name, networkDriver, networkInternal, networkAttachable)
                      setNetworkName('')
                      setNetworkDriver('bridge')
                      setNetworkInternal(false)
                      setNetworkAttachable(false)
                    }}
                    className="w-full rounded-lg bg-cyan-500 px-3 py-2 text-xs font-medium text-slate-950 transition hover:bg-cyan-400"
                  >
                    Create network
                  </button>
                </div>
              </div>
            </div>
          </aside>
        ) : null}

        {selectedContainer && (
          <div className="fixed bottom-4 right-4 z-40 w-[min(960px,calc(100vw-32px))] rounded-2xl border border-cyan-500/20 bg-[#0f1724]/95 p-4 shadow-[0_30px_80px_rgba(2,8,23,0.8)] backdrop-blur-xl">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div>
                <div className="text-[10px] uppercase tracking-[0.18em] text-slate-400">Selected container</div>
                <div className="mt-1 text-sm font-semibold text-white">{selectedContainer.name}</div>
              </div>
              <div className="flex items-center gap-2">
                <Tooltip title="Close panel">
                  <IconButton onClick={() => setSelectedContainerId(null)} aria-label="Close panel" size="small" className="!border !border-slate-700 !bg-[#111827] !text-slate-100 hover:!bg-[#1a2332]">
                    <CloseRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.4fr)]">
              <div className="rounded-xl border border-slate-700 bg-[#0b1020] p-3">
                <div className="mb-2 text-[10px] uppercase tracking-[0.18em] text-slate-400">Logs</div>
                <pre ref={logViewRef} className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-5 text-slate-200">
                  {selectedContainerLogs || 'No logs available yet.'}
                </pre>
              </div>

              <div className="rounded-xl border border-slate-700 bg-[#0b1020] p-3">
                <div className="mb-2 text-[10px] uppercase tracking-[0.18em] text-slate-400">Console</div>
                <div ref={terminalRef} className="h-60 w-full overflow-hidden rounded-lg border border-slate-700 bg-[#06131f] p-2" />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
