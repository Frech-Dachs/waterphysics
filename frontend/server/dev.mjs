import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import './ws-server.mjs'

const vitePath = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url))
const vite = spawn(process.execPath, [vitePath, ...process.argv.slice(2)], { stdio: 'inherit' })

vite.on('error', (error) => {
  console.error('Vite konnte nicht gestartet werden:', error)
  process.exitCode = 1
})

vite.on('exit', (code) => {
  process.exit(code ?? 1)
})