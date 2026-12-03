import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Source lives in quiz/app. The built site is written to quiz/ itself, so the
// app is served at /quiz. emptyOutDir is off so the rest of the folder is kept.
export default defineConfig({
  root: 'app',
  base: './',
  plugins: [react()],
  build: {
    outDir: '..',
    emptyOutDir: false,
  },
})
