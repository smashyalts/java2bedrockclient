// Per-entry raw and compressed sizes straight from a zip's central directory.
export interface ZipEntryStat {
  name: string;
  method: number;
  raw: number;
  compressed: number;
  mtimeDos: number;
}

export function zipEntrySizes(zip: Uint8Array): ZipEntryStat[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("no end of central directory");
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const out: ZipEntryStat[] = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) throw new Error("bad central directory");
    const method = view.getUint16(p + 10, true);
    const mtimeDos = view.getUint32(p + 12, true);
    const compressed = view.getUint32(p + 20, true);
    const raw = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const name = dec.decode(zip.subarray(p + 46, p + 46 + nameLen));
    out.push({ name, method, raw, compressed, mtimeDos });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
