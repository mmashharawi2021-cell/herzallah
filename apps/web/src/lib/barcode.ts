// Code 128B vector SVG generator for shelf labels and product barcodes.
// Pure TypeScript, offline-first, no external dependencies.

const CODE128_PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

const START_B = 104;
const STOP = 106;

/**
 * Generates an SVG string representation of a Code 128 barcode.
 */
export function generateBarcodeSvg(text: string, height = 50, moduleWidth = 2): string {
  const safeText = text.trim() || '00000000';
  const codes: number[] = [START_B];

  for (let i = 0; i < safeText.length; i++) {
    const charCode = safeText.charCodeAt(i);
    // Code 128B encodes ASCII 32 to 126
    if (charCode >= 32 && charCode <= 126) {
      codes.push(charCode - 32);
    } else {
      codes.push(0); // fallback space
    }
  }

  // Calculate checksum
  let checksum = START_B;
  for (let i = 1; i < codes.length; i++) {
    checksum += codes[i]! * i;
  }
  codes.push(checksum % 103);
  codes.push(STOP);

  // Build bars
  const rects: string[] = [];
  let currentX = 10; // quiet zone

  for (let i = 0; i < codes.length; i++) {
    const pattern = CODE128_PATTERNS[codes[i]!];
    if (!pattern) continue;

    for (let p = 0; p < pattern.length; p++) {
      const w = Number(pattern[p]) * moduleWidth;
      const isBar = p % 2 === 0;
      if (isBar) {
        rects.push(`<rect x="${currentX}" y="0" width="${w}" height="${height}" fill="#000" />`);
      }
      currentX += w;
    }
  }

  currentX += 10; // trailing quiet zone
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${currentX} ${height}" class="h-full w-full" preserveAspectRatio="none">${rects.join('')}</svg>`;
}
