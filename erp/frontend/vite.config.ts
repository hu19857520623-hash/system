import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  plugins: [
    vue(),
    AutoImport({
      resolvers: [ElementPlusResolver({ importStyle: process.env.VITEST ? false : 'css' })],
      imports: ['vue', 'vue-router', 'pinia'],
      dts: 'src/auto-imports.d.ts',
    }),
    Components({
      resolvers: process.env.VITEST ? [] : [ElementPlusResolver()],
      dts: 'src/components.d.ts',
    }),
  ],
  resolve: {
    // shared/ 下同时有 tsc 产物的 .js 与源码 .ts；默认会先命中 CJS .js，导致命名 export 白屏。
    extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.json'],
    alias: [
      {
        find: 'vitest-environment-client-render',
        replacement: fileURLToPath(new URL('./src/test/client-render-environment.ts', import.meta.url)),
      },
      {
        find: '@erp/shared/permissions.catalog',
        replacement: fileURLToPath(new URL('../shared/permissions.catalog.ts', import.meta.url)),
      },
      {
        find: '@erp/shared/oms-portal.permissions',
        replacement: fileURLToPath(new URL('../shared/oms-portal.permissions.ts', import.meta.url)),
      },
      {
        find: '@erp/shared',
        replacement: fileURLToPath(new URL('../shared', import.meta.url)),
      },
      {
        find: '@',
        replacement: fileURLToPath(new URL('./src', import.meta.url)),
      },
    ],
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-element-plus',
              test: /[\\/]node_modules[\\/](element-plus|@element-plus)[\\/]/,
              priority: 20,
            },
            {
              name: 'vendor-vue',
              test: /[\\/]node_modules[\\/](vue|@vue|vue-router|pinia)[\\/]/,
              priority: 15,
            },
          ],
        },
      },
    },
  },
  server: {
    host: true,
    port: 5180,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 8088,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
})
