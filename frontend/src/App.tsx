import { useEffect, useMemo, useRef, type MutableRefObject } from 'react'
import { Canvas, useFrame } from '@react-three/fiber'
import {
  Environment,
  Lightformer,
  MarchingCube,
  MarchingCubes,
  MeshTransmissionMaterial,
  OrbitControls,
} from '@react-three/drei'
import {
  CuboidCollider,
  InstancedRigidBodies,
  Physics,
  RigidBody,
  interactionGroups,
  type RapierRigidBody,
} from '@react-three/rapier'
import { RigidBodyType } from '@dimforge/rapier3d-compat'
import {
  BoxGeometry,
  BufferGeometry,
  CanvasTexture,
  EquirectangularReflectionMapping,
  RepeatWrapping,
  SRGBColorSpace,
  type Group,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { PerfHud, PerfProbe, flags, stats } from './perf'
import './App.css'

// WICHTIG: MarchingCubes (drei) liest die ABSOLUTE Weltposition jeder Kugel direkt als normierte
// Feld-Koordinate im Bereich [-1, 1] -- unabhängig von irgendwelchen Transforms. Deshalb bauen wir
// die ganze Tank-Szene bewusst klein, zentriert nahe dem Weltursprung, statt sie später zu verschieben.

// Höhe des Bodens, auf den der Wasserstrahl trifft
const FLOOR_Y = -0.75
// Wie viele Wassertropfen gleichzeitig im Pool existieren (wird zyklisch wiederverwendet, aber so groß, dass
// das im normalen Gebrauch praktisch nie passiert -> fühlt sich unbegrenzt an).
// Per ?count=N überschreibbar, um die Skalierungsgrenze auszumessen (siehe perf.tsx).
const PARTICLE_COUNT = flags.count
const PARTICLE_RADIUS = 0.054
const PARTICLE_STRENGTH = 0.084
// Abmessungen des selbstgebauten Glas-Aquariums: ein reines Glas-Becken (4 Wände + Bodenplatte),
// oben offen. Die komplette Höhe muss innerhalb des Marching-Cubes-Felds [-1, 1] liegen,
// damit auch Wasser direkt über dem Rand noch gerendert wird.
// Breite fast die volle Feldbreite [-1, 1] -> halbe Innenbreite ~0.86.
const TANK_INNER_HALF_X = 0.86
const TANK_INNER_HALF_Z = 0.44
const TANK_HEIGHT = 0.88
const GLASS_THICKNESS = 0.035
// Innenkante der Bodenplatte liegt auf dem Szenen-Boden.
const TANK_FLOOR_INNER_Y = FLOOR_Y + GLASS_THICKNESS
const TANK_RIM_Y = FLOOR_Y + TANK_HEIGHT
// Höhe, auf der die Wassertropfen starten: oberhalb des offenen Randes, damit sie sichtbar von oben hineinfallen.
const SOURCE_Y = TANK_RIM_Y + 0.5
// Gruppe 0 = feste Geometrie (Boden/Tank). Gruppe 2 = fallender Strahl (kollidiert nur mit Boden/Tank, nicht untereinander -> kein Verkeilen am Trichter).
// Gruppe 1 = "Pool" bereits angekommener Tropfen (kollidiert mit Boden/Tank UND untereinander -> Tropfen verwirbeln sich gegenseitig)
const STATIC_GROUPS = interactionGroups([0], [0, 1, 2])
const STREAM_GROUPS = interactionGroups([2], [0])
const POOL_GROUPS = interactionGroups([1], [0, 1])

// Position, an der ein noch nicht losgelassener Tropfen wartet: weit unter der Szene auf einem Raster.
// Würden alle Wartenden wie früher im selben 5-cm-Würfel an der Quelle stehen, überlappten sich sämtliche
// Ball-Collider gegenseitig -> Rapiers Broadphase kostet dann ein Vielfaches (bei 850 Tropfen ~400ms/Frame).
function parkPosition(i: number): [number, number, number] {
  const perRow = Math.ceil(Math.sqrt(PARTICLE_COUNT))
  return [((i % perRow) - perRow / 2) * 0.3, -10, (Math.floor(i / perRow) - perRow / 2) * 0.3]
}

// Fügt neue (aufsteigend sortierte) Zeitstempel in eine bereits aufsteigend sortierte Warteschlange ein.
// Reines Anhängen (push) würde neue, evtl. frühere Zeitstempel hinter noch nicht fällige alte einreihen --
// die Pop-Schleife prüft aber nur das Kopf-Element, sodass so ein "vergrabener" Block beim Erreichen
// komplett auf einmal fällig würde, statt weiter gleichmäßig verteilt zu sein.
function mergeSortedSpawnTimes(existing: number[], incoming: number[]): number[] {
  const merged: number[] = []
  let i = 0
  let j = 0
  while (i < existing.length && j < incoming.length) {
    merged.push(existing[i] <= incoming[j] ? existing[i++] : incoming[j++])
  }
  while (i < existing.length) merged.push(existing[i++])
  while (j < incoming.length) merged.push(incoming[j++])
  return merged
}

// body.collider(0) löst im Rapier-WASM einen Panic aus ("unreachable"), wenn der Körper noch/nicht mehr
// einen Collider besitzt -- ein Panic reißt die ganze Szene ab, deshalb vorher prüfen.
function setCollisionGroups(body: RapierRigidBody, groups: number) {
  if (body.numColliders() > 0) body.collider(0).setCollisionGroups(groups)
}

// Ein Steuerbefehl, der per WebSocket hereinkommt: ein Schwall aus "count" Tropfen mit "rate" Tropfen/Sekunde, oder "alles löschen"
type WaterCommand = { type: 'burst'; count: number; rate: number } | { type: 'clear' }

// Die Tropfen selbst sind das Wasser: sie starten unbewegt ("fixed") an der Quelle und werden erst per
// WebSocket-Befehl (siehe App -> commandQueue) einzeln losgelassen. Sie fallen kollisionsfrei als Strahl
// und werden erst tief im Tank zu einem Teil des kollidierenden "Pools" - dort bleiben sie dauerhaft und
// werden von neu ankommenden Tropfen verwirbelt, bis ein "clear"-Befehl alles zurücksetzt.
// Die Kugeln selbst sind unsichtbar (nur für die Physik da) -- sichtbar ist nur die Metaball-Oberfläche in <WaterSurface>.
function WaterParticles({
  ballRefs,
  commandQueue,
}: {
  ballRefs: MutableRefObject<(Group | null)[]>
  commandQueue: MutableRefObject<WaterCommand[]>
}) {
  // bodiesRef enthält pro Tropfen die Rapier-Schnittstelle (setLinvel, setBodyType, ...)
  const bodiesRef = useRef<(RapierRigidBody | null)[]>([])
  // Merkt sich pro Tropfen, ob er schon losgelassen wurde bzw. schon Teil des Pools ist (jeweils nur einmalig)
  const released = useRef(new Array(PARTICLE_COUNT).fill(false))
  const joinedPool = useRef(new Array(PARTICLE_COUNT).fill(false))
  // Rotierender Zeiger: jeder neue Tropfen nimmt einfach den nächsten Platz im Kreis -> kein Limit,
  // der älteste Tropfen wird einfach wiederverwendet ("recycelt"), sobald der Topf einmal durch ist
  const spawnCursor = useRef(0)
  // Wartende Spawns aus einem "burst"-Befehl, als Zeitpunkte (in Sekunden seit Start), zu denen sie dran sind
  const pendingSpawns = useRef<number[]>([])

  // instances: alle Tropfen starten unbeweglich an der Quelle, bis sie einzeln losgelassen werden
  const instances = useMemo(
    () =>
      Array.from({ length: PARTICLE_COUNT }, (_, i) => ({
        key: `drop-${i}`,
        position: parkPosition(i),
        type: 'fixed' as const,
      })),
    [],
  )

  useFrame(({ clock }) => {
    const bodies = bodiesRef.current
    const t = clock.elapsedTime
    let active = 0

    // Eingehende WebSocket-Befehle abarbeiten: einen Schwall aus "count" Tropfen einplanen, oder alles löschen
    const queue = commandQueue.current
    while (queue.length > 0) {
      const command = queue.shift()!

      if (command.type === 'clear') {
        for (let i = 0; i < bodies.length; i++) {
          const body = bodies[i]
          if (!body) continue
          body.setBodyType(RigidBodyType.Fixed, true)
          const [px, py, pz] = parkPosition(i)
          body.setTranslation({ x: px, y: py, z: pz }, true)
          body.setLinvel({ x: 0, y: 0, z: 0 }, true)
          // Auf die Basiswerte zurücksetzen, falls dieser Tropfen zuvor schon im Pool war (dort werden sie erhöht)
          body.setLinearDamping(0.05)
          body.setAngularDamping(0.05)
          setCollisionGroups(body, STREAM_GROUPS)
          released.current[i] = false
          joinedPool.current[i] = false
          const ball = ballRefs.current[i]
          if (ball) ball.position.set(5, 5, 5)
        }
        spawnCursor.current = 0
        pendingSpawns.current = []
      } else {
        // "count" Tropfen gleichmäßig über die Zeit verteilt einplanen, statt sie alle sofort auf einmal fallen zu lassen.
        // Sortiert einfügen statt blind anzuhängen, falls noch ein vorheriger Schwall läuft (siehe mergeSortedSpawnTimes).
        const rate = Math.max(command.rate, 0.01)
        const interval = 1 / rate
        const newSpawns = Array.from({ length: command.count }, (_, n) => t + n * interval)
        pendingSpawns.current = mergeSortedSpawnTimes(pendingSpawns.current, newSpawns)
      }
    }

    // Fällige Spawns aus der Warteschlange loslassen. Jeder Tropfen nimmt den nächsten Platz im Kreis --
    // dadurch gibt es kein Limit mehr, der älteste Tropfen wird einfach recycelt, egal ob er noch fällt oder schon im Pool ruht.
    while (pendingSpawns.current.length > 0 && pendingSpawns.current[0] <= t) {
      pendingSpawns.current.shift()
      const idx = spawnCursor.current
      spawnCursor.current = (spawnCursor.current + 1) % PARTICLE_COUNT
      const body = bodies[idx]
      if (body) {
        body.setBodyType(RigidBodyType.Dynamic, true)
        body.setTranslation(
          { x: (Math.random() - 0.5) * 0.02, y: SOURCE_Y, z: (Math.random() - 0.5) * 0.02 },
          true,
        )
        body.setLinvel({ x: 0, y: 0, z: 0 }, true)
        body.setLinearDamping(0.05)
        body.setAngularDamping(0.05)
        setCollisionGroups(body, STREAM_GROUPS)
        released.current[idx] = true
        joinedPool.current[idx] = false
      }
    }

    for (let i = 0; i < bodies.length; i++) {
      const body = bodies[i]
      if (!body) continue

      if (!released.current[i]) {
        // Noch nicht losgelassen: den Metaball weit außerhalb des sichtbaren Feldes parken.
        // Sonst bliebe er auf seiner Default-Position (0,0,0) stehen -> ein Klumpen aus lauter wartenden Tropfen genau in der Mitte.
        const ball = ballRefs.current[i]
        if (ball) ball.position.set(5, 5, 5)
        continue
      }

      // Sobald ein Tropfen ganz unten im Tank angekommen ist, wechselt er dauerhaft in den kollidierenden "Pool".
      // Wichtig: erst knapp über dem Boden schalten, sonst würde er beim Wechsel schon tief im bestehenden
      // Kugelhaufen stecken -> die Kollisionsauflösung würde ihn (und Nachbarn) explosionsartig wegschleudern.
      if (!joinedPool.current[i]) {
        const pos = body.translation()
        // etwas kleiner als die echte Wand, damit der Wechsel sicher innerhalb des Beckens passiert
        const withinTank =
          Math.abs(pos.x) < TANK_INNER_HALF_X - 0.04 && Math.abs(pos.z) < TANK_INNER_HALF_Z - 0.04
        if (withinTank && pos.y < TANK_FLOOR_INNER_Y + PARTICLE_RADIUS * 3) {
          // Geschwindigkeit vor dem Wechsel nur leicht kappen (statt stark abzubremsen) -> wirkt flüssiger, weniger zähflüssig
          const vel = body.linvel()
          body.setLinvel({ x: vel.x * 0.6, y: Math.min(vel.y, 0) * 0.6, z: vel.z * 0.6 }, true)
          body.setLinearDamping(0.2)
          body.setAngularDamping(0.2)
          setCollisionGroups(body, POOL_GROUPS)
          joinedPool.current[i] = true
        }
      }

      // Die (unsichtbare) Physik-Position jeder Kugel an ihren zugehörigen Metaball weiterreichen
      const ball = ballRefs.current[i]
      if (ball) {
        const pos = body.translation()
        // Winzige, ortsabhängige Wellenbewegung nur auf der sichtbaren Oberfläche (Physik bleibt unberührt) ->
        // die Wasserfläche wirkt nie ganz still, sondern kräuselt sich leicht wie in einem echten Becken
        const ripple = flags.ripple
          ? Math.sin(pos.x * 4 + pos.z * 4 + t * 2.2) * 0.006 + Math.sin(pos.x * 2 - pos.z * 3 - t * 1.4) * 0.004
          : 0
        ball.position.set(pos.x, pos.y + ripple, pos.z)
      }
      active++
    }

    stats.drops = active
  })

  return (
    <InstancedRigidBodies
      ref={bodiesRef}
      instances={instances}
      colliders="ball"
      collisionGroups={STREAM_GROUPS}
      restitution={0.2}
      friction={0.05}
      linearDamping={0.05}
      // Ohne dies würde ein Tropfen am Scheitelpunkt seiner Flugbahn (Geschwindigkeit ~0) einschlafen
      // und bliebe für immer in der Luft hängen, da schlafende Körper keine Schwerkraft mehr spüren
      canSleep={false}
    >
      {/* Unsichtbar via opacity statt visible=false: Rapiers colliders="ball" leitet die Kollisionsform von
          dieser Geometrie ab und ignoriert sie fälschlich, wenn das Mesh visible=false ist (führt zu masselosen,
          nicht fallenden Körpern). Sichtbar ist ohnehin nur die Metaball-Oberfläche in <WaterSurface>. */}
      <instancedMesh args={[undefined, undefined, PARTICLE_COUNT]} count={PARTICLE_COUNT}>
        <sphereGeometry args={[PARTICLE_RADIUS, 8, 8]} />
        <meshBasicMaterial transparent opacity={0} depthWrite={false} />
      </instancedMesh>
    </InstancedRigidBodies>
  )
}

// Die sichtbare Wasseroberfläche: pro Tropfen ein Metaball, der mit benachbarten Metaballs zu einer
// zusammenhängenden Fläche verschmilzt -> sieht wie echtes, fließendes Wasser statt einzelner Kugeln aus
function WaterSurface({ ballRefs }: { ballRefs: MutableRefObject<(Group | null)[]> }) {
  return (
    <MarchingCubes resolution={flags.res} maxPolyCount={120000} enableUvs={false} enableColors={false}>
      {Array.from({ length: PARTICLE_COUNT }, (_, i) => (
        <MarchingCube
          key={i}
          ref={(el) => {
            ballRefs.current[i] = el
          }}
          strength={PARTICLE_STRENGTH}
          subtract={4.7}
        />
      ))}
      {/* Helles, blasses Blau + echte Echtzeit-Brechung/Verzerrung (statt nur fester transmission) -> das karierte
          Boden-Muster darunter erscheint sichtbar verzerrt und leicht farbverschoben, wie durch echtes Wasser.
          Per ?mat=phys / ?mat=basic gegen billigere Materialien tauschbar, um den GPU-Anteil zu isolieren. */}
      {flags.mat === 'basic' ? (
        <meshBasicMaterial color="#7fd0ff" />
      ) : flags.mat === 'phys' ? (
        <meshPhysicalMaterial color="#eaf7ff" roughness={0.04} transmission={0.9} ior={1.33} thickness={0.3} />
      ) : (
        <MeshTransmissionMaterial
          color="#eaf7ff"
          roughness={0.04}
          metalness={0}
          transmission={1}
          thickness={0.3}
          ior={1.33}
          attenuationColor="#3fa9f5"
          attenuationDistance={1.4}
          clearcoat={1}
          clearcoatRoughness={0.04}
          envMapIntensity={1.1}
          chromaticAberration={0.04}
          distortion={0.25}
          distortionScale={0.4}
          temporalDistortion={0.15}
          samples={flags.samples}
          resolution={flags.mtres}
        />
      )}
    </MarchingCubes>
  )
}

// Boden + Tank als ein einziger fester (unbeweglicher) Rigidbody mit mehreren Kollisionsformen.
// Der Tank ist komplett aus Glas: 4 Wände + Bodenplatte als Box-Geometrien, oben offen.
// Die gleichen Maße treiben sowohl die sichtbaren Glas-Paneele als auch die Collider ->
// Wasser wird von den Wänden gehalten und kann über den offenen Rand überlaufen.

// Glas-Material als eigene Komponente, damit sich der Parent nicht bei jeder internen
// Buffer-Aktualisierung neu-rendert. Eine gemeinsame Instanz (attach) wird von allen Paneelen geteilt.
function GlassMaterial() {
  return (
    <MeshTransmissionMaterial
      color="#f5faf9"
      roughness={0.002}
      metalness={0}
      transmission={1}
      thickness={GLASS_THICKNESS * 0.6}
      ior={1.52}
      attenuationColor="#d3eee5"
      attenuationDistance={5}
      clearcoat={1}
      clearcoatRoughness={0.02}
      envMapIntensity={1.2}
      distortion={0}
      distortionScale={0}
      temporalDistortion={0}
      chromaticAberration={0}
      samples={flags.samples}
      resolution={flags.mtres}
    />
  )
}

function Tank() {
  const t = GLASS_THICKNESS
  const wallHeight = TANK_HEIGHT - GLASS_THICKNESS // Wände stehen auf der Bodenplatte
  const wallCenterY = TANK_FLOOR_INNER_Y + wallHeight / 2
  const floorCenterY = FLOOR_Y + GLASS_THICKNESS / 2
  const wallOuterX = TANK_INNER_HALF_X + t
  const wallOuterZ = TANK_INNER_HALF_Z + t

  // Alle Glas-Paneele (Bodenplatte + 4 Wände) zu EINER Geometrie verschmelzen -> das teure
  // Transmission-Material wird nur einmal (ein einziger Buffer-Pass) statt fünfmal pro Frame gerendert.
  const glassGeometry = useMemo(() => {
    const box = (w: number, h: number, d: number, x: number, y: number, z: number) => {
      const g = new BoxGeometry(w, h, d)
      g.translate(x, y, z)
      return g
    }
    const parts = [
      box(wallOuterX * 2, t, wallOuterZ * 2, 0, floorCenterY, 0), // Bodenplatte
      box(t, wallHeight, wallOuterZ * 2, -(TANK_INNER_HALF_X + t / 2), wallCenterY, 0),
      box(t, wallHeight, wallOuterZ * 2, TANK_INNER_HALF_X + t / 2, wallCenterY, 0),
      box(wallOuterX * 2, wallHeight, t, 0, wallCenterY, -(TANK_INNER_HALF_Z + t / 2)),
      box(wallOuterX * 2, wallHeight, t, 0, wallCenterY, TANK_INNER_HALF_Z + t / 2),
    ]
    const merged = mergeGeometries(parts, false)
    parts.forEach((p) => p.dispose())
    return merged as BufferGeometry
  }, [t, wallHeight, wallCenterY, floorCenterY, wallOuterX, wallOuterZ])

  // Karo-Textur für den Boden: nur so wird die Lichtbrechung durch das Wasser überhaupt sichtbar/erkennbar
  const checkerTexture = useMemo(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 64
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#6fa3c2'
    ctx.fillRect(0, 0, 64, 64)
    ctx.fillStyle = '#3d6d8a'
    ctx.fillRect(0, 0, 32, 32)
    ctx.fillRect(32, 32, 32, 32)
    const texture = new CanvasTexture(canvas)
    texture.wrapS = texture.wrapT = RepeatWrapping
    texture.repeat.set(10, 10)
    return texture
  }, [])

  return (
    <RigidBody type="fixed" colliders={false}>
      {/* Boden der ganzen Szene */}
      <CuboidCollider args={[4, 0.05, 4]} position={[0, FLOOR_Y - 0.05, 0]} collisionGroups={STATIC_GROUPS} />

      {/* Tank-Collider: Bodenplatte + 4 Wände (oben offen) */}
      <CuboidCollider
        args={[wallOuterX, t / 2, wallOuterZ]}
        position={[0, floorCenterY, 0]}
        collisionGroups={STATIC_GROUPS}
      />
      <CuboidCollider args={[t / 2, wallHeight / 2, wallOuterZ]} position={[-(TANK_INNER_HALF_X + t / 2), wallCenterY, 0]} collisionGroups={STATIC_GROUPS} />
      <CuboidCollider args={[t / 2, wallHeight / 2, wallOuterZ]} position={[TANK_INNER_HALF_X + t / 2, wallCenterY, 0]} collisionGroups={STATIC_GROUPS} />
      <CuboidCollider args={[wallOuterX, wallHeight / 2, t / 2]} position={[0, wallCenterY, -(TANK_INNER_HALF_Z + t / 2)]} collisionGroups={STATIC_GROUPS} />
      <CuboidCollider args={[wallOuterX, wallHeight / 2, t / 2]} position={[0, wallCenterY, TANK_INNER_HALF_Z + t / 2]} collisionGroups={STATIC_GROUPS} />

      {/* Sichtbarer Boden: Karomuster, damit die Brechung/Verzerrung durch das Wasser sichtbar wird */}
      <mesh rotation-x={-Math.PI / 2} position={[0, FLOOR_Y, 0]}>
        <circleGeometry args={[4, 64]} />
        <meshStandardMaterial map={checkerTexture} roughness={0.4} metalness={0.3} />
      </mesh>

      {/* Sichtbares Glas: eine einzige verschmolzene Geometrie (Bodenplatte + 4 Wände), oben offen.
          Dieselben Maße wie die Collider. Ein Mesh -> nur ein Transmission-Pass. */}
      {flags.glass && (
        <mesh geometry={glassGeometry}>
          <GlassMaterial />
        </mesh>
      )}
    </RigidBody>
  )
}

// Adresse des lokalen WebSocket-Servers (siehe server/ws-server.mjs, gestartet mit `npm run ws-server`)
const WATER_SOCKET_URL = 'ws://localhost:8081'

// Baut eine vertikale Verlaufstextur (canvas) für Himmel/Wände -- ein reiner Flächenfarbton liefert
// überall den exakt gleichen Ton, ein Verlauf dagegen erzeugt variierende Reflexionsrichtungen im Wasser.
function makeGradientTexture(top: string, bottom: string) {
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 64
  const ctx = canvas.getContext('2d')!
  const gradient = ctx.createLinearGradient(0, 0, 0, 64)
  gradient.addColorStop(0, top)
  gradient.addColorStop(1, bottom)
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, 1, 64)
  return new CanvasTexture(canvas)
}

function makeSkyBackgroundTexture() {
  const canvas = document.createElement('canvas')
  canvas.width = 1024
  canvas.height = 512
  const ctx = canvas.getContext('2d')!

  const sky = ctx.createLinearGradient(0, 0, 0, canvas.height)
  sky.addColorStop(0, '#62a9d3')
  sky.addColorStop(0.55, '#b9dbea')
  sky.addColorStop(1, '#eef4f1')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  const paintCloud = (x: number, y: number, width: number, opacity: number) => {
    ctx.save()
    ctx.filter = 'blur(18px)'
    ctx.fillStyle = `rgba(252, 254, 254, ${opacity})`
    ctx.beginPath()
    ctx.ellipse(x, y + width * 0.04, width * 0.48, width * 0.12, 0, 0, Math.PI * 2)
    ctx.ellipse(x - width * 0.22, y, width * 0.25, width * 0.14, -0.08, 0, Math.PI * 2)
    ctx.ellipse(x + width * 0.2, y - width * 0.02, width * 0.3, width * 0.17, 0.08, 0, Math.PI * 2)
    ctx.ellipse(x, y - width * 0.08, width * 0.25, width * 0.19, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  ;[
    [80, 190, 310, 0.78],
    [470, 135, 225, 0.48],
    [850, 205, 350, 0.82],
  ].forEach(([x, y, width, opacity]) => paintCloud(x, y, width, opacity))

  const horizonHaze = ctx.createLinearGradient(0, 330, 0, canvas.height)
  horizonHaze.addColorStop(0, 'rgba(255, 255, 255, 0)')
  horizonHaze.addColorStop(1, 'rgba(255, 247, 225, 0.36)')
  ctx.fillStyle = horizonHaze
  ctx.fillRect(0, 330, canvas.width, canvas.height - 330)

  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  texture.mapping = EquirectangularReflectionMapping
  return texture
}

function App() {
  // Geteiltes Array: jeder Physik-Tropfen schreibt seine Position in den passenden Metaball
  const ballRefs = useRef<(Group | null)[]>([])
  // Warteschlange: die WebSocket-Verbindung schreibt hier Befehle rein, WaterParticles liest sie jeden Frame aus
  const commandQueue = useRef<WaterCommand[]>([])

  // Verlaufstexturen für die Umgebung: Himmel kühl-hell oben, Wände changieren leicht ins Warme --
  // dieser Farbwechsel ist es, der als variierendes Glanzlicht auf der Wasseroberfläche sichtbar wird
  const skyTexture = useMemo(() => makeGradientTexture('#bfe4ff', '#f3fbff'), [])
  const coolWallTexture = useMemo(() => makeGradientTexture('#d8f0ff', '#6fa8d8'), [])
  const warmWallTexture = useMemo(() => makeGradientTexture('#ffe9c7', '#ff9f6b'), [])
  const skyBackgroundTexture = useMemo(() => makeSkyBackgroundTexture(), [])

  // Verbindet sich mit dem Steuerungs-Server und wandelt eingehende Nachrichten in Befehle um:
  // {"count": number, "speed": number} -> "count" neue Tropfen, mit "speed" Tropfen/Sekunde eingegossen; {"clear": true} -> alles zurücksetzen
  useEffect(() => {
    let socket: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout>
    // Verhindert, dass ein bereits abgemeldeter Effekt (z. B. durch React StrictMode's Mount/Cleanup/Mount im Dev-Modus)
    // über einen verzögerten "close"-Handler noch einen Zombie-Reconnect auslöst -> sonst laufen zwei Sockets parallel
    // und jeder Befehl wird doppelt in die Warteschlange geschrieben.
    let cancelled = false

    const connect = () => {
      if (cancelled) return
      socket = new WebSocket(WATER_SOCKET_URL)

      socket.addEventListener('message', (event) => {
        try {
          const data = JSON.parse(event.data)
          if (data?.clear === true) {
            commandQueue.current.push({ type: 'clear' })
          }
          if (typeof data?.count === 'number' && typeof data?.speed === 'number') {
            commandQueue.current.push({ type: 'burst', count: data.count, rate: data.speed })
          }
        } catch {
          console.warn('Wasser-WebSocket: ungültige Nachricht ignoriert', event.data)
        }
      })

      // Bei Verbindungsabbruch (z. B. Server noch nicht gestartet) nach 1s erneut versuchen
      socket.addEventListener('close', () => {
        if (cancelled) return
        reconnectTimer = setTimeout(connect, 1000)
      })
    }

    connect()

    return () => {
      cancelled = true
      clearTimeout(reconnectTimer)
      socket?.close()
    }
  }, [])

  // Reproduzierbarer Lasttest ohne WebSocket-Server: ?autofill=<anzahl>,<tropfen pro sekunde>
  // Verzögert, damit Rapier seine Collider fertig aufgebaut hat (sonst panickt das WASM beim setBodyType).
  useEffect(() => {
    if (!flags.autofill) return
    const id = setTimeout(() => {
      commandQueue.current.push({ type: 'burst', count: flags.autofill!.count, rate: flags.autofill!.rate })
    }, 1500)
    return () => clearTimeout(id)
  }, [])

  return (
    <>
      <PerfHud />
      {/* Die Canvas füllt den ganzen Bildschirm und enthält unsere 3D-Szene; Kamera leicht erhöht,
          damit man durch den offenen Deckel ins Becken hineinsehen kann */}
      <Canvas camera={{ position: [0, 0.9, 2.7] }} dpr={flags.dpr} gl={{ toneMappingExposure: 1.15 }}>
        {/* Muss das erste Kind sein, damit sein useFrame vor Physik und MarchingCubes läuft */}
        <PerfProbe />
        {/* Sichtbarer Himmel mit weichen Wolkenbänken und warmem Horizont; die separate Environment-Map
            unten bleibt für kontrollierte Reflexionen auf Wasser und Glas zuständig. */}
        <primitive attach="background" object={skyBackgroundTexture} />
        {/* Studio-Rig: weiches Grundlicht, kühles Hauptlicht und warme Kantenlichter geben dem Wasser
            eine klare Silhouette, ohne die durchsichtigen Bereiche flach weiß auszuleuchten. */}
        <ambientLight color="#cde8ff" intensity={0.55} />
        <spotLight
          color="#d9f3ff"
          position={[-2.2, 3.5, 2.8]}
          intensity={45}
          distance={9}
          angle={0.42}
          penumbra={0.85}
          decay={2}
        />
        <spotLight
          color="#ff9a62"
          position={[2.8, 1.2, -2.5]}
          intensity={34}
          distance={8}
          angle={0.5}
          penumbra={0.75}
          decay={2}
        />
        <pointLight color="#61c9ff" position={[-1.8, -0.15, 1.1]} intensity={8} distance={4} decay={2} />
        <pointLight color="#ffcf8b" position={[1.4, 0.35, -1]} intensity={7} distance={4} decay={2} />
        <directionalLight color="#f4fbff" position={[0, 5, 1]} intensity={1.3} />
        {/* Erzeugt eine kleine, selbstgebaute Umgebung (ohne Internet-HDRI) und spiegelt sie in transmission/clearcoat -> echte Reflexionen statt flacher Flächen */}
        {flags.env && (
          <Environment resolution={256}>
            {/* Himmel: Verlauf statt Flächenfarbe -> die Metaball-Oberfläche spiegelt oben/unten unterschiedliche Töne */}
            <mesh position={[0, 3, -5]}>
              <planeGeometry args={[15, 8]} />
              <meshBasicMaterial map={skyTexture} />
            </mesh>
            {/* Kühle Wand links, warme Wand rechts -> asymmetrische Umgebung statt uniform blau/weiß */}
            <mesh position={[-5, 2, 0]} rotation-y={Math.PI / 2}>
              <planeGeometry args={[15, 8]} />
              <meshBasicMaterial map={coolWallTexture} />
            </mesh>
            <mesh position={[5, 2, 0]} rotation-y={-Math.PI / 2}>
              <planeGeometry args={[15, 8]} />
              <meshBasicMaterial map={warmWallTexture} />
            </mesh>
            {/* Schmale Studio-Panels erzeugen die langen, knackigen Reflexionsstreifen, die Wasser und Glas
                ihre Form geben. Sie leben nur in der Environment-Map und sind für die Kamera unsichtbar. */}
            <Lightformer form="rect" color="#ffffff" intensity={5} scale={[5, 0.18, 1]} position={[0, 3.5, -2]} />
            <Lightformer
              form="rect"
              color="#7bdcff"
              intensity={4}
              scale={[0.22, 4, 1]}
              position={[-3, 0.5, 1]}
              rotation-y={Math.PI / 2}
            />
            <Lightformer
              form="rect"
              color="#ffb06b"
              intensity={4.5}
              scale={[0.25, 3, 1]}
              position={[3, 0.8, -0.5]}
              rotation-y={-Math.PI / 2}
            />
            <Lightformer
              form="ring"
              color="#eaf8ff"
              intensity={3}
              scale={2.5}
              position={[0, 1, 4]}
              rotation-y={Math.PI}
            />
          </Environment>
        )}
        {/* Erlaubt es, die Kamera per Maus zu drehen (ziehen), zu zoomen (Mausrad) und zu verschieben (rechte Maustaste) */}
        <OrbitControls />
        {/* Physics umschließt alles, was an der Kollisionssimulation teilnehmen soll */}
        <Physics gravity={[0, -6, 0]} paused={!flags.physics}>
          <WaterParticles ballRefs={ballRefs} commandQueue={commandQueue} />
          <Tank />
        </Physics>
        {flags.surface && <WaterSurface ballRefs={ballRefs} />}
      </Canvas>
    </>
  )
}

export default App
