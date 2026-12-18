# Material Web + Compose Material 3 Expressive for the Web

iLock keeps these vendored, offline runtime assets in sync from this directory:

| Asset | Source | Consumers |
| --- | --- | --- |
| `vendor/material-web.js` | `@material/web` 2.5.0 | admin panel, student settings, lock screen, message popup |
| `vendor/compose-m3e.css` | `compose-m3e.css` in this directory | admin panel, student settings, lock screen, message popup |
| `vendor/monet.js` | `monet-entry.js` + `@material/material-color-utilities` 0.3.0 | settings preview, lock screen dynamic color |
| `src/main/vendor/monet-node.cjs` | `monet-node-entry.js` + `@material/material-color-utilities` 0.3.0 | Electron main wallpaper seed extraction |
| `vendor/fonts/roboto-*.woff2` | Roboto v51 variable webfont, Apache-2.0 (`fonts/LICENSE.txt`) | all of the above |
| `vendor/fonts/google-sans-flex-*.woff2` | Google Sans Flex variable (opsz, wght, ROND), SIL OFL 1.1 (`fonts/GoogleSansFlex-OFL.txt`) | brand headings, lock-screen clock (`ROND 100`), settings preview |
| `vendor/fonts/noto-sans-sc-*.woff2` + `noto-sans-sc.css` | Noto Sans SC variable, 101 unicode-range slices, SIL OFL 1.1 (`fonts/NotoSansSC-OFL.txt`) | Chinese text in every UI |
| `vendor/fonts/roboto-mono-*.woff2` | Roboto Mono variable, SIL OFL 1.1 (`fonts/RobotoMono-OFL.txt`) | monospace IPs, times, domains |
| `vendor/fonts/material-symbols-rounded.woff2` | Material Symbols Rounded variable, Apache-2.0 (`fonts/MaterialSymbols-LICENSE.txt`), subsetted to iLock's 34 glyphs | every UI icon via `.mi` / `.mi-*` |

The font stack is the Android/Pixel one: Roboto for Latin body text, Noto Sans SC
for CJK, Google Sans Flex for Pixel-style brand/display text and the lock clock.
The clock sets `"ROND" 100` (maximum roundness) and leaves optical sizing on
`auto`; all other elements use the fonts' default axes. All glyphs include their
licence texts under `fonts/`; the app never requests a web font at runtime.

## What is ported from Compose Material 3

`compose-m3e.css` is a small CSS port of tokens from Jetpack Compose Material3
(`androidx-main`):

* **ColorScheme** — the official **SchemeExpressive** light and dark roles from
  `@material/material-color-utilities` (`Variant.EXPRESSIVE`, seed `#6750a4`),
  not the low-chroma MD3 baseline. It supplies the vivid teal primary, pink
  secondary, purple tertiary and matching container/surface tones. The admin
  panel can also select light/dark explicitly via
  `:root[data-theme="light"|"dark"]`; both full palettes and their elevation
  values are repeated there with higher specificity than the
  `prefers-color-scheme` fallback, so the choice works independently of the
  operating system.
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

Component library boundary: there is no official Material 3 Expressive Web
Components package. The runtime uses `@material/web` 2.5.0 for component
behavior/markup and feeds it the M3E token layer (including the
`SchemeExpressive` palette above). This is intentionally a mix of Material Web
components and M3E visual tokens, not a native M3E component library.

The admin panel's 24-hour dial time picker is in `server/web/m3e-time-picker.js`.
It is not generated here; it consumes this token layer plus the vendored
Material Web `md-dialog` / `md-text-button` components and replaces every native
`<input type="time">` in the panel.

## Build

```powershell
cd tools/m3e
npm install
npm run build
```

`build.mjs` bundles Material Web, copies `compose-m3e.css` into both the server
and client vendor folders, and copies the font files, licence texts and
`noto-sans-sc.css` beside them. Nothing is fetched at runtime.

## Icons

Icons use the Material Symbols Rounded variable font rather than hand-drawn
SVG. Markup names the glyph with classes, e.g.
`<span class="mi mi-notifications" style="font-size:21px" aria-hidden="true"></span>`;
every name maps to a PUA codepoint in `compose-m3e.css`. The vendored woff2 is a
34-glyph subset of
`MaterialSymbolsRounded[FILL,GRAD,opsz,wght].woff2`.
Set `--mi-fill: 1` (or `mi-fill`) for the filled Material state used by active
navigation items. The only hand-authored status-bar icon left is the LineageOS
WiFi sector (`ic_statusbar_wifi.xml` from AOSP), because Material Symbols'
`wifi` glyph is arc-and-dot rather than the AOSP fan shape. (The lock screen
PIN-dot morph uses AOSP vector shapes, not icon glyphs.)

The lock-screen clock uses `Google Sans Flex` with `font-variation-settings:
"ROND" 100`, which is the maximum rounded axis on that variable font. Font
files should be refreshed from Google Fonts / the Material Design Icons repo
and the icon subset regenerated when new glyphs are needed.

## References

* Material 3 Expressive: <https://m3.material.io/blog/building-with-m3-expressive>
* Material Symbols Rounded: <https://fonts.google.com/icons?icon.set=Material+Symbols&icon.style=Rounded>
* Google Sans Flex: <https://fonts.google.com/specimen/Google+Sans+Flex>
* Noto Sans SC: <https://fonts.google.com/noto/specimen/Noto+Sans+SC>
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
