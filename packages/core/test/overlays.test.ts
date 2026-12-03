import { describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import { encode } from "fast-png";
import { VirtualFs } from "../src/io/vfs.js";
import { applyOverlays } from "../src/java/mergePacks.js";
import { convertPack, readZip } from "../src/index.js";
import { decodePng } from "../src/image/png.js";

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

function pack(meta: unknown, files: Record<string, string>): VirtualFs {
  const v = new VirtualFs();
  v.writeText("pack.mcmeta", JSON.stringify(meta));
  for (const [p, c] of Object.entries(files)) v.writeText(p, c);
  return v;
}

describe("applyOverlays", () => {
  it("applies overlays covering the newest targeted format, in list order, and drops the rest", () => {
    const v = pack(
      {
        pack: { pack_format: 64, supported_formats: [64, 199] },
        overlays: {
          entries: [
            { formats: [84, 85], directory: "new_a" }, // target 84
            { min_format: 84, max_format: [90, 1], directory: "new_b" }, // later wins
            { formats: [34, 42], directory: "old" },
            { formats: { min_inclusive: 46, max_inclusive: 9999 }, directory: "open" },
          ],
        },
      },
      {
        "assets/x/models/item/a.json": "base",
        "new_a/assets/x/models/item/a.json": "new_a",
        "new_b/assets/x/models/item/a.json": "new_b",
        "new_a/assets/x/models/item/only_a.json": "only_a",
        "old/assets/x/models/item/a.json": "old",
        "open/assets/x/models/item/open.json": "open",
        "new_a/pack.mcmeta": "{}",
      },
    );
    const r = applyOverlays(v, "");
    expect(r.target).toBe(84);
    expect(r.applied.map((a) => a.directory)).toEqual(["new_a", "new_b", "open"]);
    expect(r.skipped).toEqual(["old"]);
    expect(v.readText("assets/x/models/item/a.json")).toBe("new_b");
    expect(v.readText("assets/x/models/item/only_a.json")).toBe("only_a");
    expect(v.readText("assets/x/models/item/open.json")).toBe("open");
    // Overlay folders are gone; the root pack.mcmeta is untouched.
    expect(v.list().filter((p) => /^(new_a|new_b|old|open)\//.test(p))).toEqual([]);
    expect(JSON.parse(v.readText("pack.mcmeta")!).pack.pack_format).toBe(64);
  });

  it("merges additive files with the base, overlay winning shared keys", () => {
    const v = pack(
      { pack: { pack_format: 88 }, overlays: { entries: [{ directory: "o", min_format: 88, max_format: 88 }] } },
      {
        "assets/x/lang/en_us.json": JSON.stringify({ a: "base a", b: "base b" }),
        "o/assets/x/lang/en_us.json": JSON.stringify({ b: "overlay b", c: "overlay c" }),
      },
    );
    applyOverlays(v, "");
    expect(JSON.parse(v.readText("assets/x/lang/en_us.json")!)).toEqual({
      b: "overlay b",
      c: "overlay c",
      a: "base a",
    });
  });

  it("works under a nested pack root and ignores packs without overlays", () => {
    const v = pack({ pack: { pack_format: 46 } }, {});
    expect(applyOverlays(v, "")).toEqual({ target: undefined, applied: [], skipped: [] });

    const nested = new VirtualFs();
    nested.writeText("MyPack/pack.mcmeta", JSON.stringify({ pack: { pack_format: 46 }, overlays: { entries: [{ formats: 46, directory: "ov" }] } }));
    nested.writeText("MyPack/ov/assets/x/models/item/a.json", "ov");
    applyOverlays(nested, "MyPack/");
    expect(nested.readText("MyPack/assets/x/models/item/a.json")).toBe("ov");
  });
});

describe("overlays through a conversion", () => {
  function png(r: number): Uint8Array {
    const data = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([r, 10, 20, 255], i);
    return new Uint8Array(encode({ width: 16, height: 16, data, channels: 4 }));
  }

  it("converts the overlay's texture for the targeted version, not the base one", async () => {
    const zip = zipSync({
      "pack.mcmeta": text(JSON.stringify({ pack: { pack_format: 46 }, overlays: { entries: [{ formats: [46, 99], directory: "modern" }] } })),
      "assets/minecraft/textures/block/stone.png": png(10),
      "modern/assets/minecraft/textures/block/stone.png": png(200),
    });
    const res = await convertPack(zip, { packName: "Ov", buildTime: 1_700_000_000 });
    const out = readZip(res.mcpack);
    const stone = out.list({ suffix: ".png" }).find((p) => p.includes("stone"));
    expect(stone).toBeDefined();
    expect(decodePng(out.read(stone!)!).data[0]).toBe(200);
    expect(out.list().some((p) => p.includes("modern"))).toBe(false);
    expect(res.report.entries.some((e) => e.stage === "overlays")).toBe(true);
  });
});
