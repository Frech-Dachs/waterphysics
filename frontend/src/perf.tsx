// Mess- und Bisect-Werkzeug für die Wasser-Simulation.
//
// Alle Regler kommen als URL-Parameter, damit man ohne Code-Änderung eine Variable nach der anderen
// ausschalten und die Auswirkung im HUD ablesen kann. Beispiele:
//   ?autofill=850,300                 -> 850 Tropfen mit 300/s einfüllen (ohne WebSocket-Server)
//   ?autofill=850,300&mat=basic       -> ohne MeshTransmissionMaterial (isoliert die GPU-Kosten davon)
//   ?autofill=850,300&surface=0       -> ohne MarchingCubes (isoliert die CPU-Kosten davon)
//   ?autofill=850,300&physics=0       -> Physik eingefroren (isoliert Rapier)
//   ?autofill=850,300&dpr=0.4         -> weniger Pixel; steigt die FPS stark, ist es GPU-/Füllraten-limitiert
import { useEffect, useMemo, useRef, useState } from 'react'
import { useFrame, useThree } from '@react-three/fiber'

const params = new URLSearchParams(window.location.search)

const num = (key: string, fallback: number) => {
  const raw = params.get(key)
  const parsed = raw === null ? NaN : Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}
const bool = (key: string, fallback: boolean) => {
  const raw = params.get(key)
  if (raw === null) return fallback
  return raw !== '0' && raw !== 'false'
}

const autofillRaw = params.get('autofill')
const autofillParts = autofillRaw?.split(',').map(Number) ?? []

export const flags = {
  hud: bool('hud', true),
  /** Anzahl Tropfen im Pool (= Metaballs = Rigidbodies). Der wichtigste Skalierungsregler. */
  count: Math.max(1, Math.round(num('count', 800))),
  /** Auflösung des MarchingCubes-Gitters. Kosten wachsen kubisch: 44 -> 85k Voxel, 64 -> 262k. */
  res: Math.max(8, Math.round(num('res', 44))),
  /** Wassermaterial: 'transmission' (teuer, Standard) | 'phys' (meshPhysicalMaterial) | 'basic' (fast gratis) */
  mat: (params.get('mat') ?? 'transmission') as 'transmission' | 'phys' | 'basic',
  /** MeshTransmissionMaterial rendert die Szene `samples` mal pro Frame zusätzlich in einen Buffer. */
  samples: Math.max(1, Math.round(num('samples', 6))),
  /** Auflösung dieses Buffers. Höher = schärfere Brechung (kein Pixel-Matsch beim Zoomen), aber teurer. */
  mtres: Math.max(64, Math.round(num('mtres', 1024))),
  physics: bool('physics', true),
  surface: bool('surface', true),
  glass: bool('glass', true),
  env: bool('env', true),
  ripple: bool('ripple', true),
  dpr: num('dpr', 0) || undefined,
  autofill: autofillParts.length >= 1 && Number.isFinite(autofillParts[0])
    ? { count: autofillParts[0], rate: Number.isFinite(autofillParts[1]) ? autofillParts[1] : 200 }
    : null,
}

export const stats = {
  frameMs: 0,
  cpuMs: 0,
  gpuMs: -1,
  calls: 0,
  tris: 0,
  programs: 0,
  drops: 0,
}

const ema = (prev: number, next: number) => (prev === 0 ? next : prev * 0.9 + next * 0.1)

/**
 * Misst pro Frame die reine Main-Thread-Zeit (cpuMs), die reale Frame-Dauer (frameMs) und -- falls die
 * GPU-Timer-Extension verfügbar ist -- die GPU-Zeit. Muss als ERSTES Kind im Canvas stehen, damit sein
 * useFrame vor Physik/MarchingCubes läuft.
 */
export function PerfProbe() {
  const gl = useThree((s) => s.gl)
  const clock = useRef({ lastFrame: 0, frameStart: 0, pending: false })

  const channel = useMemo(() => new MessageChannel(), [])

  const timer = useMemo(() => {
    const ctx = gl.getContext() as WebGL2RenderingContext
    const ext = ctx.getExtension?.('EXT_disjoint_timer_query_webgl2') as
      | { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number }
      | null
    return ext ? { ctx, ext, active: null as WebGLQuery | null, inFlight: [] as WebGLQuery[] } : null
  }, [gl])

  useEffect(() => {
    // Läuft als Makrotask direkt NACH dem kompletten rAF-Callback (inkl. gl.render) -> echtes Frame-Ende.
    channel.port1.onmessage = () => {
      const c = clock.current
      c.pending = false
      stats.cpuMs = ema(stats.cpuMs, performance.now() - c.frameStart)
      stats.calls = gl.info.render.calls
      stats.tris = gl.info.render.triangles
      stats.programs = gl.info.programs?.length ?? 0

      if (timer?.active) {
        timer.ctx.endQuery(timer.ext.TIME_ELAPSED_EXT)
        timer.inFlight.push(timer.active)
        timer.active = null
      }
      if (timer) {
        const disjoint = timer.ctx.getParameter(timer.ext.GPU_DISJOINT_EXT)
        timer.inFlight = timer.inFlight.filter((q) => {
          if (!timer.ctx.getQueryParameter(q, timer.ctx.QUERY_RESULT_AVAILABLE)) return true
          if (!disjoint) {
            stats.gpuMs = ema(Math.max(stats.gpuMs, 0), timer.ctx.getQueryParameter(q, timer.ctx.QUERY_RESULT) / 1e6)
          }
          timer.ctx.deleteQuery(q)
          return false
        })
      }
    }
    return () => {
      channel.port1.onmessage = null
    }
  }, [channel, gl, timer])

  useFrame(() => {
    const now = performance.now()
    const c = clock.current
    if (c.lastFrame) stats.frameMs = ema(stats.frameMs, now - c.lastFrame)
    c.lastFrame = now
    c.frameStart = now

    if (timer && !timer.active) {
      const q = timer.ctx.createQuery()
      if (q) {
        timer.ctx.beginQuery(timer.ext.TIME_ELAPSED_EXT, q)
        timer.active = q
      }
    }

    if (!c.pending) {
      c.pending = true
      channel.port2.postMessage(0)
    }
  })

  return null
}

type Stats = typeof stats

function verdict(s: Stats) {
  if (s.frameMs < 18) return 'ok (~60fps)'
  if (s.gpuMs >= 0) {
    return s.gpuMs > s.cpuMs * 1.2 ? 'GPU-limitiert' : 'CPU-limitiert (Main Thread)'
  }
  return s.cpuMs > s.frameMs * 0.75 ? 'CPU-limitiert (Main Thread)' : 'GPU-limitiert (vermutlich)'
}

/** DOM-Overlay -- muss AUSSERHALB des Canvas gerendert werden. */
export function PerfHud() {
  // Bewusst über State (statt direktem Lesen von `stats`): der React Compiler würde das JSX sonst
  // als konstant memoisieren und die Anzeige bliebe auf den Startwerten stehen.
  const [snap, setSnap] = useState<Stats>(() => ({ ...stats }))
  useEffect(() => {
    const id = setInterval(() => setSnap({ ...stats }), 250)
    return () => clearInterval(id)
  }, [])

  if (!flags.hud) return null

  const rows: [string, string][] = [
    ['fps', snap.frameMs > 0 ? (1000 / snap.frameMs).toFixed(0) : '--'],
    ['frame', `${snap.frameMs.toFixed(2)} ms`],
    ['cpu', `${snap.cpuMs.toFixed(2)} ms`],
    ['gpu', snap.gpuMs < 0 ? 'n/a' : `${snap.gpuMs.toFixed(2)} ms`],
    ['draw calls', String(snap.calls)],
    ['triangles', snap.tris.toLocaleString('de-DE')],
    ['shader', String(snap.programs)],
    ['tropfen aktiv', `${snap.drops} / ${flags.count}`],
  ]

  return (
    <div
      className="perf-hud"
      style={{
        position: 'fixed',
        top: 8,
        left: 8,
        zIndex: 10,
        padding: '8px 10px',
        borderRadius: 6,
        background: 'rgba(0,0,0,0.72)',
        color: '#e6f4ff',
        font: '12px/1.45 ui-monospace, SFMono-Regular, Consolas, monospace',
        pointerEvents: 'none',
        whiteSpace: 'pre',
      }}
    >
      {rows.map(([k, v]) => (
        <div key={k}>
          {k.padEnd(14)}
          {v}
        </div>
      ))}
      <div style={{ marginTop: 6, color: '#ffd479' }}>{verdict(snap)}</div>
      <div style={{ marginTop: 6, opacity: 0.65 }}>
        {`count=${flags.count} res=${flags.res} mat=${flags.mat}\nsamples=${flags.samples} physics=${
          flags.physics ? 1 : 0
        } surface=${flags.surface ? 1 : 0}\nglass=${flags.glass ? 1 : 0} env=${flags.env ? 1 : 0} dpr=${
          flags.dpr ?? 'auto'
        }`}
      </div>
    </div>
  )
}
