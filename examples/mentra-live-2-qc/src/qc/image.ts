/** A JPEG's width and height, from its frame header. */
export function jpegSize(bytes: Uint8Array): {width: number; height: number} | null {
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    const length = (bytes[at + 2] << 8) | bytes[at + 3];
    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {height: (bytes[at + 5] << 8) | bytes[at + 6], width: (bytes[at + 7] << 8) | bytes[at + 8]};
    }
    at += 2 + length;
  }
  return null;
}

/**
 * How bright, how contrasted and how sharp an RGBA image is: mean and standard deviation of its luminance (0-255),
 * and the variance of its Laplacian, which drops when the lens is blurred or smudged.
 */
export function imageStats(rgba: Uint8Array, width: number, height: number) {
  const luma = new Float32Array(width * height);
  let sum = 0;
  for (let i = 0; i < luma.length; i++) {
    luma[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
    sum += luma[i];
  }
  const mean = sum / luma.length;
  let squares = 0;
  for (const value of luma) squares += (value - mean) ** 2;
  let laplacianSum = 0;
  let laplacianSquares = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const laplacian = luma[i - 1] + luma[i + 1] + luma[i - width] + luma[i + width] - 4 * luma[i];
      laplacianSum += laplacian;
      laplacianSquares += laplacian * laplacian;
      count++;
    }
  }
  const laplacianMean = laplacianSum / Math.max(count, 1);
  return {
    mean,
    contrast: Math.sqrt(squares / luma.length),
    sharpness: laplacianSquares / Math.max(count, 1) - laplacianMean * laplacianMean,
  };
}
