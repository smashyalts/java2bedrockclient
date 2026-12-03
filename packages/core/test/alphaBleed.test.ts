import { describe, expect, it } from "vitest";
import { alphaBleed, type RgbaImage } from "../src/image/png.js";

/** The implementation before the allocation-free rewrite, kept as the oracle. */
function alphaBleedOracle(image: RgbaImage): void {
  const { width, height, data } = image;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (data[idx * 4 + 3]! > 0) continue;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (data[nIdx * 4 + 3]! > 0) {
          data[idx * 4] = data[nIdx * 4]!;
          data[idx * 4 + 1] = data[nIdx * 4 + 1]!;
          data[idx * 4 + 2] = data[nIdx * 4 + 2]!;
          break;
        }
      }
    }
  }
}

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

describe("alphaBleed", () => {
  it("matches the original implementation on 2000 random images", () => {
    const r = rng(12345);
    for (let n = 0; n < 2000; n++) {
      const width = 1 + Math.floor(r() * 12);
      const height = 1 + Math.floor(r() * 12);
      const transparentShare = r();
      const data = new Uint8Array(width * height * 4);
      for (let i = 0; i < data.length; i += 4) {
        data[i] = r() * 256;
        data[i + 1] = r() * 256;
        data[i + 2] = r() * 256;
        data[i + 3] = r() < transparentShare ? 0 : r() < 0.2 ? 1 + Math.floor(r() * 254) : 255;
      }
      const a = { width, height, data: data.slice() };
      const b = { width, height, data: data.slice() };
      alphaBleed(a);
      alphaBleedOracle(b);
      expect(a.data, `case ${n} (${width}x${height})`).toEqual(b.data);
    }
  });
});
