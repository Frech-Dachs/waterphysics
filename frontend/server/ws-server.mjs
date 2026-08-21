// Kleiner Relay-Server: nimmt Steuerbefehle entgegen ({"speed": number} oder {"clear": true})
// und reicht sie an alle verbundenen Clients weiter (u.a. an die Wasser-Simulation im Browser).
import { WebSocketServer } from 'ws'

const PORT = 8081
const wss = new WebSocketServer({ port: PORT })

console.log(`Water control WebSocket server läuft auf ws://localhost:${PORT}`)

wss.on('connection', (socket) => {
  console.log('Client verbunden')

  socket.on('message', (data) => {
    let payload
    try {
      payload = JSON.parse(data.toString())
    } catch {
      console.warn('Ungültige (nicht-JSON) Nachricht ignoriert:', data.toString())
      return
    }

    // An alle verbundenen Clients weiterleiten, damit der Browser (Three.js-Szene) reagieren kann
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) {
        client.send(JSON.stringify(payload))
      }
    }
  })

  socket.on('close', () => console.log('Client getrennt'))
})
