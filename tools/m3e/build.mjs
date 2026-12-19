import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const entry = resolve(here, 'entry.mjs');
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

// The Compose M3 Expressive token layer is shared by the admin panel, the
// student settings window and the lock screen. It is plain CSS, vendored the
// same way as the Material Web bundle so both apps stay fully offline.
const cssSource = resolve(here, 'compose-m3e.css');
const cssOutputs = [
  resolve(root, 'server', 'web', 'vendor', 'compose-m3e.css'),
  resolve(root, 'client', 'src', 'renderer', 'vendor', 'compose-m3e.css'),
];
// Icons are PUA glyphs: if a separate font request is lost, every icon turns
// into tofu. Inline the small (32 KB) icon font into the generated CSS so it
// ships with the stylesheet and needs no second network/file request.
const iconFontFile = resolve(here, 'fonts', 'material-symbols-rounded.woff2');
const iconFontData = readFileSync(iconFontFile).toString('base64');
const iconFontRef = /url\("\.\/fonts\/material-symbols-rounded\.woff2"\)/;
const iconFontDataUri = `url("data:font/woff2;base64,${iconFontData}")`;
const cssSourceText = readFileSync(cssSource, 'utf8');
if (!iconFontRef.test(cssSourceText)) {
  throw new Error('compose-m3e.css no longer has the expected Material Symbols font-face');
}
const cssWithEmbeddedIcons = cssSourceText.replace(iconFontRef, iconFontDataUri);
for (const outfile of cssOutputs) {
  mkdirSync(dirname(outfile), { recursive: true });
  writeFileSync(outfile, cssWithEmbeddedIcons);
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
