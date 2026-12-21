// Bundle the web refresh implementation for the registry lane's test APK only.
import { build } from 'vite'
import { resolve } from 'node:path'

await build({
  configFile: false,
  publicDir: false,
  define: { 'process.env.NODE_ENV': '"production"', 'process.env': JSON.stringify({ NEXT_PUBLIC_ANDROID_BUNDLE: 'true', NODE_ENV: 'production' }) },
  resolve: { alias: {
    '@': resolve('.'),
    '@silentsuite/core': resolve('../../packages/core/src'),
    etebase: resolve('../../packages/core/node_modules/etebase/dist/umd/Etebase.js'),
    './offline-admission': resolve('android-bundle/refresh-fixture.mjs'),
  } },
  build: {
    outDir: resolve('../../android/app/src/androidTest/assets'),
    emptyOutDir: false,
    lib: { entry: resolve('android-bundle/refresh-fixture.mjs'), formats: ['iife'], name: 'RefreshFixture',
      fileName: () => 'refresh-fixture.js' },
  },
})
