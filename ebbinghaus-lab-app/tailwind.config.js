/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: [
    './public/index.html',
    './public/offline-store.js'
  ],
  theme: {
    extend: {
      fontFamily: {
        mono: ['JetBrains Mono', 'Fira Code', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'Liberation Mono', 'Courier New', 'monospace'],
        sans: ['Inter', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Yu Gothic UI', 'Meiryo', 'system-ui', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'sans-serif'],
      },
      colors: {
        lab: {
          bg: '#080C14',
          panel: '#0F172A',
          card: '#0F172A',
          border: '#1E293B',
          borderGlow: '#334155',
          green: '#10B981',
          cyan: '#06B6D4',
          red: '#EF4444',
          yellow: '#F59E0B',
          pink: '#FF2DAA',
          text: '#E2E8F0',
          muted: '#64748B'
        }
      }
    }
  },
  plugins: []
};
