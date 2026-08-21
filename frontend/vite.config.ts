import { defineConfig } from 'vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()] })
  ],
  resolve: {
    // Verhindert, dass @react-three/rapier eine eigene Kopie von react/three/fiber lädt
    dedupe: ['react', 'react-dom', 'three', '@react-three/fiber'],
  },
})
