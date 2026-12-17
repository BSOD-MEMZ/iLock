# Material Web + Compose Material 3 Expressive for the Web

iLock keeps two vendored, offline runtime assets in sync from this directory:

| Asset | Source | Consumers |
| --- | --- | --- |
| `vendor/material-web.js` | `@material/web` 2.5.0 | admin panel, student settings, lock screen, message popup |
| `vendor/compose-m3e.css` | `compose-m3e.css` in this directory | admin panel, student settings, lock screen, message popup |
| `vendor/monet.js` | `monet-entry.js` + `@material/material-color-utilities` 0.3.0 | settings preview, lock screen dynamic color |
| `src/main/vendor/monet-node.cjs` | `monet-node-entry.js` + `@material/material-color-utilities` 0.3.0 | Electron main wallpaper seed extraction |
| `vendor/fonts/roboto-*.woff2` | Roboto v51 variable webfont, Apache-2.0 (`fonts/LICENSE.txt`) | all of the above |

## What is ported from Compose Material 3

`compose-m3e.css` is a small CSS port of tokens from Jetpack Compose Material3
(`androidx-main`):

* **ColorScheme** — the baseline light and dark color roles.
* **Shapes** — `ShapeTokens.kt`: 4 / 8 / 12 / 16 / 20 / 28 / 32 / 48 dp corners
  and full pills, exposed as `--md-sys-shape-corner-*`.
* **Typography** — all 15 baseline styles plus the 15 Material 3 Expressive
  **Emphasized** styles as `m3e-type-*` utility classes.
* **Motion** — `MotionScheme.expressive()` springs from
  `ExpressiveMotionTokens.kt`, turned into CSS `linear()` curves, plus the
  standard Material easing and duration tokens. Opting a subtree into
  `.m3e-motion-standard` swaps the springs for the calmer
  `StandardMotionTokens` family.
* **Elevation** — levels 0–5 as `--md-sys-elevation-level*`.

## Monet (wallpaper dynamic color)

`monet.js` exposes `window.ILockMonet`. It calls the official
`@material/material-color-utilities` `SchemeTonalSpot` (the Android/LineageOS
wallpaper dynamic-color variant) for a seed and returns the full set of
Material color roles in both light and dark. `monet-node.cjs` uses the same
package's `QuantizerCelebi` + `Score` to extract a seed from an Electron
`nativeImage` bitmap. Built-in gradient wallpapers carry a curated `seed` in
`client/src/shared/presets.js`; custom images are quantized by the main process
and cached by file path + mtime/size.

The Material Web components read the same color and shape variables, so their
buttons, fields, chips, switches, sliders, dialogs, menus and cards sit on the
same Compose token set. Application CSS is therefore reduced to layout and
LineageOS SystemUI geometry.

## Build

```powershell
cd tools/m3e
npm install
npm run build
```

`build.mjs` bundles Material Web and copies `compose-m3e.css` into both the
server and client vendor folders. Nothing is fetched at runtime.

## References

* Material 3 Expressive: <https://m3.material.io/blog/building-with-m3-expressive>
* Jetpack Compose Material 3: <https://developer.android.com/develop/ui/compose/designsystems/material3>
* Compose Material3 source (`androidx-main`), tokens under
  `compose/material3/material3/src/commonMain/kotlin/androidx/compose/material3/tokens/`:
  <https://android.googlesource.com/platform/frameworks/support/+/refs/heads/androidx-main/compose/material3/material3/src/commonMain/kotlin/androidx/compose/material3/>
* LineageOS 22.2 SystemUI keyguard blueprint, clock section and split-shade
  guideline (branch `lineage-22.2` of `platform/frameworks/base`).

## Layout rule of thumb

If a control exists in Material Web, use the component and override only its
documented CSS custom properties; do not draw a replacement. Add a local rule
only when arranging layout, or when reproducing the LineageOS 22 SystemUI
lock screen (clock, split-shade guidelines, notification stack, bouncer).
