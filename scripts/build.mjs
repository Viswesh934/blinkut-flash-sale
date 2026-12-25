import { build } from 'esbuild';
import { readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const handlersDir = join(process.cwd(), 'src', 'handlers');
const outBaseDir = join(process.cwd(), 'dist');

if (!existsSync(handlersDir)) {
  console.log('No handlers directory found yet.');
  process.exit(0);
}

const files = readdirSync(handlersDir).filter((f) => f.endsWith('.ts'));

if (files.length === 0) {
  console.log('No handler files found in src/handlers.');
  process.exit(0);
}

mkdirSync(outBaseDir, { recursive: true });

await Promise.all(
  files.map(async (file) => {
    const name = file.replace(/\.ts$/, '');
    const entry = join(handlersDir, file);
    const outfile = join(outBaseDir, name, 'index.mjs');

    await build({
      entryPoints: [entry],
      bundle: true,
      minify: true,
      platform: 'node',
      target: 'node24',
      format: 'esm',
      outfile,
      loader: { '.yaml': 'text' },
      // AWS Lambda Node.js 24 runtime includes AWS SDK v3; keeping it external keeps zips ~15KB
      external: ['@aws-sdk/*'],
      banner: {
        // Allows CJS-style require() shims inside ESM bundles if any dependency uses them
        js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
      },
    });

    console.log(`Built ${name} -> dist/${name}/index.mjs`);
  })
);

