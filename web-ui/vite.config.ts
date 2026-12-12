import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'backend/src/calc_flow_studio/static',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Match shared dependencies before the libraries that pull them in.
          groups: [
            { name: 'react', test: /node_modules[\\/](?:react|react-dom)[\\/]/ },
            { name: 'flow', test: /node_modules[\\/]@xyflow[\\/]/ },
            { name: 'parsers', test: /node_modules[\\/]@lezer[\\/]/ },
            { name: 'editor', test: /node_modules[\\/]@?codemirror[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': 'http://127.0.0.1:8765',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    exclude: ['e2e/**', '**/node_modules/**', '**/dist/**'],
    css: true,
  },
});
