// Bundles the server into dist/index.js. Workspace packages (@chat/*) are inlined
// because they ship TypeScript source; all other npm packages stay external.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  logLevel: 'info',
  plugins: [
    {
      name: 'externalize-npm-deps',
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) =>
          args.path.startsWith('@chat/') ? undefined : { path: args.path, external: true },
        );
      },
    },
  ],
});
