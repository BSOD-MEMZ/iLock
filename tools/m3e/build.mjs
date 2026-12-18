import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const entry = resolve(here, 'entry.mjs');
const m3eEntry = resolve(here, 'm3e-entry.mjs');
const outputs = [
  resolve(root, 'server', 'web', 'vendor', 'material-web.js'),
  resolve(root, 'client', 'src', 'renderer', 'vendor', 'material-web.js'),
];

for (const outfile of outputs) {
  mkdirSync(dirname(outfile), { recursive: true });
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'iife',
    target: ['chrome111'],
    minify: true,
    legalComments: 'none',
    banner: {
      js: '/* Material Web 2.5.0 (Apache-2.0) · locally bundled for offline iLock use */',
    },
  });
  console.log(`${outfile}: ${(statSync(outfile).size / 1024).toFixed(1)} KB`);
}

// @m3e/web: the admin panel uses the Material 3 Expressive component suite.
const m3eOutfile = resolve(root, 'server', 'web', 'vendor', 'm3e-web.js');
await build({
  entryPoints: [m3eEntry],
  outfile: m3eOutfile,
  bundle: true,
  format: 'iife',
  target: ['chrome111'],
  minify: true,
  legalComments: 'none',
  banner: {
    js: '/* @m3e/web 2.14.1 (MIT) · locally bundled for offline iLock use */',
  },
});
console.log(`${m3eOutfile}: ${(statSync(m3eOutfile).size / 1024).toFixed(1)} KB`);

// The Compose M3 Expressive token layer is shared by the admin panel, the
// student settings window and the lock screen. It is plain CSS, vendored the
// same way as the Material Web bundle so both apps stay fully offline.
const cssSource = resolve(here, 'compose-m3e.css');
const cssOutputs = [
  resolve(root, 'server', 'web', 'vendor', 'compose-m3e.css'),
  resolve(root, 'client', 'src', 'renderer', 'vendor', 'compose-m3e.css'),
];
for (const outfile of cssOutputs) {
  mkdirSync(dirname(outfile), { recursive: true });
  copyFileSync(cssSource, outfile);
  console.log(`${outfile}: ${(statSync(outfile).size / 1024).toFixed(1)} KB`);
}

// Offline font stack: Roboto (Apache-2.0), Noto Sans SC + Google Sans Flex +
// Roboto Mono (SIL OFL 1.1) and the subsetted Material Symbols Rounded
// (Apache-2.0). The CSS layer references them with @font-face, so keep the
// fonts and the Noto unicode-range stylesheet next to each CSS copy.
// Material Color Utilities (Monet): browser binding for the renderers and a
// small Node binding used by the Electron main process for wallpaper seeds.
const monetOutputs = [
  resolve(root, 'server', 'web', 'vendor', 'monet.js'),
  resolve(root, 'client', 'src', 'renderer', 'vendor', 'monet.js'),
];
for (const outfile of monetOutputs) {
  mkdirSync(dirname(outfile), { recursive: true });
  await build({
    entryPoints: [resolve(here, 'monet-entry.js')],
    outfile,
    bundle: true,
    format: 'iife',
    target: ['chrome111'],
    minify: true,
    legalComments: 'none',
    banner: {
      js: '/* Material Color Utilities (Apache-2.0) · Monet dynamic color binding for iLock */',
    },
  });
  console.log(`${outfile}: ${(statSync(outfile).size / 1024).toFixed(1)} KB`);
}
const monetNodeOut = resolve(root, 'client', 'src', 'main', 'vendor', 'monet-node.cjs');
mkdirSync(dirname(monetNodeOut), { recursive: true });
await build({
  entryPoints: [resolve(here, 'monet-node-entry.js')],
  outfile: monetNodeOut,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: ['node20'],
  minify: false,
  legalComments: 'none',
  banner: {
    js: '/* Material Color Utilities (Apache-2.0) · Monet seed extraction for Electron main */',
  },
});
console.log(`${monetNodeOut}: ${(statSync(monetNodeOut).size / 1024).toFixed(1)} KB`);

const fontsSource = resolve(here, 'fonts');
const fontsOutputs = [
  resolve(root, 'server', 'web', 'vendor', 'fonts'),
  resolve(root, 'client', 'src', 'renderer', 'vendor', 'fonts'),
];
for (const outdir of fontsOutputs) {
  mkdirSync(outdir, { recursive: true });
  for (const name of readdirSync(fontsSource)) {
    if (!/\.(woff2|txt|css)$/.test(name)) continue;
    copyFileSync(join(fontsSource, name), join(outdir, name));
  }
  console.log(`${outdir}: font files + Noto stylesheet copied`);
}
