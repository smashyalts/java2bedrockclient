import { describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import { encode } from "fast-png";
import { DrawnFaces } from "../src/verify/drawnFaces.js";
import { convertPack, readZip } from "../src/index.js";

/** Vertical strip: N 16x16 frames, each a solid colour. */
function strip(frames: number): Uint8Array {
  const data = new Uint8Array(16 * 16 * frames * 4);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < 16 * 16; i++) {
      data.set([f * 30, 255 - f * 30, 40, 255], (f * 16 * 16 + i) * 4);
    }
  }
  return new Uint8Array(encode({ width: 16, height: 16 * frames, data, channels: 4 }));
}

function fixtureZip(files: Record<string, Uint8Array | string>): Uint8Array {
  const tree: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files)) {
    tree[path] = typeof content === "string" ? new TextEncoder().encode(content) : content;
  }
  return zipSync(tree);
}

const MODEL = {
  textures: { body: "custom:item/anim_body" },
  elements: [
    {
      from: [4, 0, 4],
      to: [12, 16, 12],
      faces: {
        north: { uv: [0, 0, 16, 16], texture: "#body" },
        south: { uv: [0, 0, 16, 16], texture: "#body" },
      },
    },
  ],
};

describe("flipbook item animation", () => {
  it("emits per-frame atlases and a time-indexed render controller", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/models/item/stick.json": JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: "minecraft:item/stick" },
        overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/anim_wand" }],
      }),
      "assets/custom/models/item/anim_wand.json": JSON.stringify(MODEL),
      "assets/custom/textures/item/anim_body.png": strip(4),
      "assets/custom/textures/item/anim_body.png.mcmeta": JSON.stringify({ animation: { frametime: 5 } }),
    });

    const result = await convertPack(zip, { packName: "Anim" });
    const out = readZip(result.mcpack);
    const base = "textures/geyser_custom/atlases/custom_item_anim_wand";
    expect(out.has(base + ".png")).toBe(true);
    expect(out.has(base + "_f1.png")).toBe(true);
    expect(out.has(base + "_f3.png")).toBe(true);
    expect(out.has(base + "_f4.png")).toBe(false); // 4 frames total

    const rc = JSON.parse(
      out.readText("render_controllers/geyser_custom/custom_item_anim_wand.render_controllers.json")!,
    );
    const controller = rc.render_controllers["controller.render.gc_custom_item_anim_wand"];
    expect(controller.arrays.textures["Array.frames"]).toEqual([
      "Texture.default",
      "Texture.frame1",
      "Texture.frame2",
      "Texture.frame3",
    ]);
    // frametime 5 ticks → 4 fps
    expect(controller.textures[0]).toBe("Array.frames[math.mod(math.floor(q.life_time * 4), 4)]");

    const attachable = JSON.parse(out.readText("attachables/geyser_custom/custom_item_anim_wand.json")!);
    const desc = attachable["minecraft:attachable"].description;
    expect(desc.render_controllers).toEqual(["controller.render.gc_custom_item_anim_wand"]);
    expect(desc.textures.frame2).toBe(base + "_f2");

    // Report marks it converted with animation info, not approximated.
    const entry = result.report.entries.find(
      (e) => e.stage === "items-3d" && e.source === "custom:item/anim_wand" && e.status === "converted",
    );
    expect(entry).toBeDefined();
    expect(entry!.outputs!.some((o) => o.includes("animated: 4 frames"))).toBe(true);
  });

  it("blends interpolated animations on a 1-tick grid", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/models/item/stick.json": JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: "minecraft:item/stick" },
        overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/lerp_wand" }],
      }),
      "assets/custom/models/item/lerp_wand.json": JSON.stringify({
        textures: { body: "custom:item/lerp_body" },
        elements: MODEL.elements,
      }),
      "assets/custom/textures/item/lerp_body.png": strip(2),
      "assets/custom/textures/item/lerp_body.png.mcmeta": JSON.stringify({
        animation: { frametime: 2, interpolate: true },
      }),
    });

    const result = await convertPack(zip, { packName: "Lerp" });
    // 2 frames × 2 ticks resampled per-tick → 4 timeline frames @ 20 fps.
    const entry = result.report.entries.find(
      (e) => e.stage === "items-3d" && e.source === "custom:item/lerp_wand",
    );
    expect(entry).toBeDefined();
    expect(entry!.outputs!.some((o) => o.includes("animated: 4 frames @ 20.0 fps"))).toBe(true);

    const out = readZip(result.mcpack);
    // Blended intermediates exist; the two halfway blends are identical, so
    // slot 3 reuses slot 1's texture.
    expect(out.has("textures/geyser_custom/atlases/custom_item_lerp_wand_f1.png")).toBe(true);
    expect(out.has("textures/geyser_custom/atlases/custom_item_lerp_wand_f2.png")).toBe(true);
    expect(out.has("textures/geyser_custom/atlases/custom_item_lerp_wand_f3.png")).toBe(false);
    const attachable = JSON.parse(out.readText("attachables/geyser_custom/custom_item_lerp_wand.json")!);
    expect(attachable["minecraft:attachable"].description.textures.frame3).toBeUndefined();
    const rc = JSON.parse(
      out.readText("render_controllers/geyser_custom/custom_item_lerp_wand.render_controllers.json")!,
    );
    expect(rc.render_controllers["controller.render.gc_custom_item_lerp_wand"].arrays.textures["Array.frames"]).toEqual([
      "Texture.default",
      "Texture.frame1",
      "Texture.frame2",
      "Texture.frame1",
    ]);
  });

  it("plays multi-strip items at correct per-texture speeds (no 2x bug)", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/models/item/stick.json": JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: "minecraft:item/stick" },
        overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/dual" }],
      }),
      "assets/custom/models/item/dual.json": JSON.stringify({
        textures: { a: "custom:item/fast", b: "custom:item/slow" },
        elements: [
          {
            from: [4, 0, 4],
            to: [12, 16, 12],
            faces: {
              north: { uv: [0, 0, 16, 16], texture: "#a" },
              south: { uv: [0, 0, 16, 16], texture: "#b" },
            },
          },
        ],
      }),
      // fast: 2 frames @ 1 tick (cycle 2); slow: 2 frames @ 2 ticks (cycle 4)
      "assets/custom/textures/item/fast.png": strip(2),
      "assets/custom/textures/item/fast.png.mcmeta": JSON.stringify({ animation: { frametime: 1 } }),
      "assets/custom/textures/item/slow.png": strip(2),
      "assets/custom/textures/item/slow.png.mcmeta": JSON.stringify({ animation: { frametime: 2 } }),
    });
    const result = await convertPack(zip, { packName: "Dual" });
    const out = readZip(result.mcpack);
    const rc = JSON.parse(
      out.readText("render_controllers/geyser_custom/custom_item_dual.render_controllers.json")!,
    );
    // Each strip has its own controller and clock: the fast one at 20 fps, the
    // slow one at 10, NOT the fast texture's rate applied to everything.
    const fast = rc.render_controllers["controller.render.gc_custom_item_dual"];
    expect(fast.geometry).toBe("Geometry.default");
    expect(fast.textures[0]).toBe("Array.frames[math.mod(math.floor(q.life_time * 20), 2)]");
    const slow = rc.render_controllers["controller.render.gc_custom_item_dual.a1"];
    expect(slow.geometry).toBe("Geometry.a1");
    expect(slow.textures[0]).toBe("Array.frames[math.mod(math.floor(q.life_time * 10), 2)]");
  });

  it("ships only the animated texture per frame, and draws the same as a stitched atlas", async () => {
    // A still handle with two strips whose lengths share no factor: stitched,
    // that is 15 whole atlases; split, 1 still texture and 3 + 5 frames.
    const face = (texture: string, uv = [0, 0, 16, 16]) => ({ uv, texture });
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/models/item/crossbow.json": JSON.stringify({
        textures: { layer0: "minecraft:item/crossbow" },
        overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/mixed" }],
      }),
      "assets/custom/models/item/mixed.json": JSON.stringify({
        textures: { still: "custom:item/still", a: "custom:item/three", b: "custom:item/five" },
        elements: [
          { from: [7, 0, 7], to: [9, 10, 9], faces: { north: face("#still"), east: face("#a", [2, 3, 8, 9]) } },
          { from: [1, 10, 5], to: [15, 16, 5], faces: { north: face("#b"), up: face("#b") } },
        ],
      }),
      "assets/custom/textures/item/still.png": strip(1),
      "assets/custom/textures/item/three.png": strip(3),
      "assets/custom/textures/item/three.png.mcmeta": JSON.stringify({ animation: { frametime: 2 } }),
      "assets/custom/textures/item/five.png": strip(5),
      "assets/custom/textures/item/five.png.mcmeta": JSON.stringify({ animation: { frametime: 2 } }),
    });
    const packs = [];
    for (const splitAnimatedTextures of [false, true]) {
      for (const compactLayout of [false, true]) {
        packs.push(readZip((await convertPack(zip, { packName: "Mixed", splitAnimatedTextures, compactLayout })).mcpack));
      }
    }
    const atlases = packs.map((p) => p.list({ prefix: "textures/geyser_custom/atlases/" }).length);
    expect(atlases[0]).toBe(15);
    // The still texture equals frame 0 of both strips here, so it is shared.
    expect(atlases[2]).toBe(5);

    // On sheets: the still texture, and one image each for three and five frames.
    const sheets = readZip((await convertPack(zip, { packName: "Mixed", animationSheets: true })).mcpack);
    expect(sheets.list({ prefix: "textures/geyser_custom/atlases/" })).toHaveLength(3);
    const attachable = sheets.list({ prefix: "attachables/" }).map((p) => sheets.readText(p)!).join();
    expect(attachable).toContain('"anim":"player_animated"');
    packs.push(sheets, readZip((await convertPack(zip, { packName: "Mixed", animationSheets: true, compactLayout: true })).mcpack));

    const [stitched, ...others] = packs.map((p) => new DrawnFaces(p));
    const [item] = stitched!.animatedItems();
    expect(item).toBeDefined();
    for (let tick = 0; tick < 40; tick++) {
      const faces = stitched!.at(item!, (tick + 0.5) / 20);
      // The plane's `up` face has no area, so it is left out.
      expect(faces).toHaveLength(3);
      for (const other of others) expect(other.at(item!, (tick + 0.5) / 20)).toEqual(faces);
    }
  });

  describe("splitting a model", () => {
    const pack = (elements: object[]): Uint8Array =>
      fixtureZip({
        "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
        "assets/minecraft/models/item/stick.json": JSON.stringify({
          textures: { layer0: "minecraft:item/stick" },
          overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/m" }],
        }),
        "assets/custom/models/item/m.json": JSON.stringify({
          textures: { still: "custom:item/still", moving: "custom:item/moving" },
          elements,
        }),
        "assets/custom/textures/item/still.png": strip(1),
        "assets/custom/textures/item/moving.png": strip(3),
        "assets/custom/textures/item/moving.png.mcmeta": JSON.stringify({ animation: { frametime: 2 } }),
      });
    const element = (texture: string, to: number[]) => ({
      from: [0, texture === "#still" ? 1 : 0, 0],
      to,
      faces: { up: { uv: [0, 0, 16, 16], texture } },
    });
    const parts = async (elements: object[], options = {}): Promise<number> => {
      const out = readZip((await convertPack(pack(elements), { packName: "P", compactLayout: false, ...options })).mcpack);
      const [path] = out.list({ prefix: "models/entity/" });
      return JSON.parse(out.readText(path!)!)["minecraft:geometry"].length;
    };

    it("stays whole with one frame, where nothing would draw the second part", async () => {
      const elements = [element("#still", [16, 4, 16]), element("#moving", [8, 8, 8])];
      expect(await parts(elements)).toBe(2);
      expect(await parts(elements, { maxAnimationFrames: 1 })).toBe(1);
    });

    it("keeps the draw order of faces that overlap in one plane", async () => {
      const [still, moving] = [element("#still", [8, 4, 8]), element("#moving", [16, 4, 16])];
      const turned = (e: object, rotation: object) => ({ ...e, rotation: { origin: [8, 4, 8], axis: "y", ...rotation } });
      const order = async (elements: object[]): Promise<string[]> => {
        const out = readZip((await convertPack(pack(elements), { packName: "P", compactLayout: false })).mcpack);
        const read = (prefix: string): any => JSON.parse(out.readText(out.list({ prefix })[0]!)!);
        const { description } = read("attachables/")["minecraft:attachable"];
        const { render_controllers: controllers } = read("render_controllers/");
        const geometries = read("models/entity/")["minecraft:geometry"];
        return description.render_controllers.map((id: string) => {
          const shortname = controllers[id].geometry.replace("Geometry.", "");
          const { bones } = geometries.find((g: any) => g.description.identifier === description.geometry[shortname]);
          const cube = bones.flatMap((b: any) => b.cubes ?? [])[0];
          return cube.origin[1] === 1 ? "still" : "moving";
        });
      };
      expect(await order([moving, still])).toEqual(["moving", "still"]);
      expect(await order([still, moving])).toEqual(["still", "moving"]);
      expect(await order([moving, element("#still", [8, 5, 8])])).toEqual(["still", "moving"]); // another height
      // A turn about the vertical axis leaves the top face in its plane; one about another axis does not.
      expect(await order([moving, turned(still, { angle: 45 })])).toEqual(["moving", "still"]);
      expect(await order([moving, turned(still, { angle: 45, axis: "x" })])).toEqual(["still", "moving"]);
      // Apart as written, overlapping once rescaled.
      const [left, right] = [element("#moving", [5, 4, 16]), { ...element("#still", [16, 4, 12]), from: [8, 1, 4] }];
      const wide = { origin: [16, 4, 8], angle: 45 };
      expect(await order([left, turned(right, wide)])).toEqual(["still", "moving"]);
      expect(await order([left, turned(right, { ...wide, rescale: true })])).toEqual(["moving", "still"]);
      // Below in one place and on top in another: only the whole model keeps both.
      expect(await parts([moving, still, element("#moving", [4, 4, 4])])).toBe(1);
    });
  });

  it("lays long animations out in columns, and falls back to files when a sheet would be too big", async () => {
    const wand = (frames: number, size: number, material?: string) => {
      const data = new Uint8Array(size * size * frames * 4).map((_, i) => (i % 4 === 3 ? 255 : (i / (size * size * 4)) | 0));
      const zip = fixtureZip({
        "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
        "assets/minecraft/models/item/stick.json": JSON.stringify({
          parent: "minecraft:item/handheld",
          textures: { layer0: "minecraft:item/stick" },
          overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/wand" }],
        }),
        "assets/custom/models/item/wand.json": JSON.stringify(MODEL),
        "assets/custom/textures/item/anim_body.png": new Uint8Array(encode({ width: size, height: size * frames, data, channels: 4 })),
        "assets/custom/textures/item/anim_body.png.mcmeta": JSON.stringify({ animation: {} }),
      });
      const build = async (animationSheets: boolean) =>
        readZip((await convertPack(zip, { packName: "p", animationSheets, ...(material ? { attachableMaterial: material } : {}) })).mcpack);
      return { plain: build(false), sheets: build(true) };
    };
    const count = (p: { list(o: { prefix: string }): string[] }) => p.list({ prefix: "textures/geyser_custom/atlases/" }).length;

    const long = wand(200, 16); // 200 × 16 px is over 2048, so two columns
    const [a, b] = [new DrawnFaces(await long.plain), new DrawnFaces(await long.sheets)];
    expect(count(await long.sheets)).toBe(1);
    const [item] = a.animatedItems();
    for (const tick of [0, 1, 2, 63, 64, 99, 100, 127, 128, 199, 200, 201]) {
      expect(b.at(item!, (tick + 0.5) / 20)).toEqual(a.at(item!, (tick + 0.5) / 20));
    }
    expect(count(await wand(5, 1024).sheets)).toBe(5);
    expect(count(await wand(3, 16, "entity").sheets)).toBe(3); // opaque: no matching vanilla material
  });

  it("honours per-frame time values in mcmeta", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/models/item/stick.json": JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: "minecraft:item/stick" },
        overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/timed" }],
      }),
      "assets/custom/models/item/timed.json": JSON.stringify({
        ...MODEL,
        textures: { body: "custom:item/timed_body" },
      }),
      "assets/custom/textures/item/timed_body.png": strip(2),
      // each frame lasts 2 ticks even though frametime defaults to 1
      "assets/custom/textures/item/timed_body.png.mcmeta": JSON.stringify({
        animation: { frames: [{ index: 0, time: 2 }, { index: 1, time: 2 }] },
      }),
    });
    const result = await convertPack(zip, { packName: "Timed" });
    const out = readZip(result.mcpack);
    const rc = JSON.parse(
      out.readText("render_controllers/geyser_custom/custom_item_timed.render_controllers.json")!,
    );
    const controller = rc.render_controllers["controller.render.gc_custom_item_timed"];
    // 2 frames × 2 ticks = 4-tick cycle → 10 fps, not 20 (the 2x-speed bug).
    expect(controller.textures[0]).toBe("Array.frames[math.mod(math.floor(q.life_time * 10), 2)]");
  });

  it("keeps full animations by default (no cap)", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/models/item/stick.json": JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: "minecraft:item/stick" },
        overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/full_anim" }],
      }),
      "assets/custom/models/item/full_anim.json": JSON.stringify({
        ...MODEL,
        textures: { body: "custom:item/full_body" },
      }),
      "assets/custom/textures/item/full_body.png": strip(30),
      "assets/custom/textures/item/full_body.png.mcmeta": JSON.stringify({ animation: { frametime: 1 } }),
    });
    const result = await convertPack(zip, { packName: "Full" });
    const out = readZip(result.mcpack);
    expect(out.list({ prefix: "textures/geyser_custom/atlases/" }).length).toBe(30);
    const entry = result.report.entries.find((e) => e.source === "custom:item/full_anim");
    expect(entry!.outputs!.some((o) => o.includes("animated: 30 frames"))).toBe(true);
  });

  it("subsamples very long flipbooks when a frame cap is set", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/models/item/stick.json": JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: "minecraft:item/stick" },
        overrides: [{ predicate: { custom_model_data: 1 }, model: "custom:item/long_anim" }],
      }),
      "assets/custom/models/item/long_anim.json": JSON.stringify({
        ...MODEL,
        textures: { body: "custom:item/long_body" },
      }),
      "assets/custom/textures/item/long_body.png": strip(60),
      "assets/custom/textures/item/long_body.png.mcmeta": JSON.stringify({ animation: { frametime: 1 } }),
    });
    const result = await convertPack(zip, { packName: "Long", maxAnimationFrames: 20 });
    const out = readZip(result.mcpack);
    const frames = out.list({ prefix: "textures/geyser_custom/atlases/" }).length;
    expect(frames).toBe(20); // capped
    const entry = result.report.entries.find((e) => e.source === "custom:item/long_anim");
    expect(entry!.outputs!.some((o) => o.includes("subsampled from 60"))).toBe(true);
  });
});
