// Browser binding for the official Material Color Utilities (Monet) engine.
// The generated scheme is the Android 12+ dynamic-color variant "TonalSpot",
// which is what LineageOS/SystemUI uses for wallpaper-based Material You colors.
import {
  argbFromHex,
  hexFromArgb,
  Hct,
  SchemeTonalSpot,
  MaterialDynamicColors,
} from '@material/material-color-utilities';

const ROLE_NAMES = [
  'primary', 'onPrimary', 'primaryContainer', 'onPrimaryContainer', 'inversePrimary',
  'secondary', 'onSecondary', 'secondaryContainer', 'onSecondaryContainer',
  'tertiary', 'onTertiary', 'tertiaryContainer', 'onTertiaryContainer',
  'error', 'onError', 'errorContainer', 'onErrorContainer',
  'background', 'onBackground', 'surface', 'onSurface', 'surfaceVariant', 'onSurfaceVariant',
  'surfaceDim', 'surfaceBright', 'surfaceContainerLowest', 'surfaceContainerLow',
  'surfaceContainer', 'surfaceContainerHigh', 'surfaceContainerHighest',
  'inverseSurface', 'inverseOnSurface', 'outline', 'outlineVariant', 'scrim', 'shadow', 'surfaceTint',
  'primaryFixed', 'primaryFixedDim', 'onPrimaryFixed', 'onPrimaryFixedVariant',
  'secondaryFixed', 'secondaryFixedDim', 'onSecondaryFixed', 'onSecondaryFixedVariant',
  'tertiaryFixed', 'tertiaryFixedDim', 'onTertiaryFixed', 'onTertiaryFixedVariant',
];

const ROLE_BY_CSS = new Map(ROLE_NAMES.map((name) => [toCssName(name), name]));

function toCssName(name) {
  return name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function normalizeSeed(seed) {
  if (typeof seed === 'number') return seed | 0xff000000;
  if (typeof seed === 'string' && /^#[0-9a-f]{3,8}$/i.test(seed.trim())) return argbFromHex(seed.trim());
  return argbFromHex('#6750a4');
}

function schemeFromSeed(seed, isDark) {
  const sourceArgb = normalizeSeed(seed);
  const scheme = new SchemeTonalSpot(Hct.fromInt(sourceArgb), Boolean(isDark), 0);
  const colors = {};
  for (const name of ROLE_NAMES) {
    const dynamicColor = MaterialDynamicColors[name];
    if (!dynamicColor) continue;
    colors[name] = hexFromArgb(dynamicColor.getArgb(scheme));
  }
  return {
    seed: hexFromArgb(sourceArgb),
    isDark: Boolean(isDark),
    sourceArgb,
    variant: 'tonal-spot',
    colors,
  };
}

function cssVarName(roleName) {
  return `--md-sys-color-${toCssName(roleName)}`;
}

function schemeCssVariables(scheme) {
  const out = {};
  for (const [name, value] of Object.entries(scheme.colors)) {
    out[cssVarName(name)] = value;
  }
  return out;
}

function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '');
  const value = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.slice(0, 6);
  return {
    r: parseInt(value.slice(0, 2), 16) || 0,
    g: parseInt(value.slice(2, 4), 16) || 0,
    b: parseInt(value.slice(4, 6), 16) || 0,
  };
}

function rgbTriplet(hex) {
  const { r, g, b } = hexToRgb(hex);
  return `${r} ${g} ${b}`;
}

function rgba(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${Number(alpha).toFixed(3)})`;
}

window.ILockMonet = {
  roles: ROLE_NAMES.slice(),
  roleByCss: Object.fromEntries(ROLE_BY_CSS),
  schemeFromSeed,
  schemeCssVariables,
  cssVarName,
  hexToRgb,
  rgbTriplet,
  rgba,
  argbFromHex,
  hexFromArgb,
};
