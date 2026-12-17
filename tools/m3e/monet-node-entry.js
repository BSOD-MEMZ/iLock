// Node-side (Electron main) helper for extracting a Monet seed from raw
// Electron nativeImage bitmaps. The quantization/scoring code is the official
// Material Color Utilities implementation (Apache-2.0).
import {
  argbFromRgb,
  QuantizerCelebi,
  Score,
  hexFromArgb,
} from '@material/material-color-utilities';

/**
 * Electron's nativeImage.toBitmap() is BGRA on Windows/Linux and RGBA on some
 * other platforms; callers pass the byte order explicitly.
 */
export function extractSeedFromBitmap(buffer, width, height, byteOrder = 'bgra') {
  if (!buffer || !width || !height) return null;
  const pixels = [];
  const bgra = byteOrder === 'bgra';
  const limit = Math.min(buffer.length, width * height * 4);
  for (let i = 0; i + 3 < limit; i += 4) {
    const a = buffer[i + 3];
    if (a < 250) continue;
    const c0 = buffer[i], c1 = buffer[i + 1], c2 = buffer[i + 2];
    const r = bgra ? c2 : c0;
    const g = c1;
    const b = bgra ? c0 : c2;
    pixels.push(argbFromRgb(r, g, b));
  }
  if (!pixels.length) return null;
  const quantized = QuantizerCelebi.quantize(pixels, 128);
  const ranked = Score.score(quantized);
  return ranked && ranked.length ? hexFromArgb(ranked[0]) : null;
}

export function extractSeedFromRgba(rgba, width, height) {
  return extractSeedFromBitmap(rgba, width, height, 'rgba');
}
