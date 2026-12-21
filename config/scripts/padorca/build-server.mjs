import { build } from 'esbuild'

await build({
  entryPoints: ['src/main/padorca/index.ts'],
  outfile: 'out/padorca/server.mjs',
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  banner: {
    js: "const require = process.getBuiltinModule('node:module').createRequire(import.meta.url), __filename = import.meta.filename, __dirname = import.meta.dirname;"
  },
  define: { 'process.env.WS_NO_BUFFER_UTIL': 'true' }
})
