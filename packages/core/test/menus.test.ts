import { describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import { decodePng, encodePng, createImage } from "../src/image/png.js";
import { convertPack, readZip, type ConvertOptions } from "../src/index.js";

type Json = Record<string, any>;

/** A `size`×`size` texture with an opaque rectangle in it. */
function art(size: number, x: number, y: number, w: number, h: number): Uint8Array {
  const image = createImage(size, size);
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) image.data.set([col, row, 90, 255], (row * size + col) * 4);
  }
  return encodePng(image);
}

function pack(providers: unknown[], textures: Record<string, Uint8Array>): Uint8Array {
  const text = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
  return zipSync({
    "pack.mcmeta": text({ pack: { pack_format: 46 } }),
    "assets/minecraft/font/default.json": text({ providers }),
    ...Object.fromEntries(Object.entries(textures).map(([name, png]) => [`assets/demo/textures/${name}.png`, png])),
  });
}

const menu = (char: string, file: string, ascent = 13, height = 256): Json => ({
  type: "bitmap", file: `demo:${file}.png`, ascent, height, chars: [char],
});

async function convert(zip: Uint8Array, options: Partial<ConvertOptions> = {}) {
  const result = await convertPack(zip, { packName: "Menus", menuBackgrounds: true, buildTime: 1_700_000_000, ...options });
  const files = readZip(result.mcpack);
  const text = files.readText("ui/chest_screen.json");
  const ui: Json | undefined = text === undefined ? undefined : JSON.parse(text);
  const artPanel: Json[] = ui === undefined ? [] : ui[Object.keys(ui).find((key) => key.endsWith("_art"))!].controls;
  return { result, files, ui, images: artPanel.map((control) => Object.values(control)[0] as Json) };
}

/** What the client does with `(not ((title - 'X') = title))`. */
function matches(expression: string, title: string): boolean {
  const char = /^\(not \(\(\$j2b_title - '(.+)'\) = \$j2b_title\)\)$/u.exec(expression)![1]!;
  return title.replaceAll(char, "") !== title;
}

describe("menu backgrounds", () => {
  it("is off by default", async () => {
    const zip = pack([menu("\ue100", "shop")], { shop: art(256, 0, 0, 176, 222) });
    const { files } = await convert(zip, { menuBackgrounds: undefined });
    expect(files.has("ui/chest_screen.json")).toBe(false);
  });

  it("puts a standard 256px menu exactly on the chest, with its pixels unchanged", async () => {
    const zip = pack([menu("\ue100", "shop")], { shop: art(256, 0, 0, 176, 222) });
    const { files, images } = await convert(zip);
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ size: [176, 222], offset: [0, 0] });
    const out = decodePng(files.read(`${images[0]!.texture}.png`)!);
    expect([out.width, out.height]).toEqual([176, 222]);
    expect([...out.data.subarray(0, 4)]).toEqual([0, 0, 90, 255]);
    expect([...out.data.subarray(-4)]).toEqual([175, 221, 90, 255]);
  });

  it("scales to the provider's height and centres the visible part", async () => {
    // Drawn at half size: 200x120 art at (20, 10) of a 512px texture.
    const zip = pack([menu("\ue100", "wide", 16)], { wide: art(512, 40, 20, 400, 240) });
    const { images } = await convert(zip);
    expect(images[0]).toMatchObject({ size: [200, 120], offset: [-12, 7] });
  });

  it("only switches chests whose title has a menu character", async () => {
    const far = "\u{F5141}";
    const zip = pack([menu("\ue100", "a"), menu(far, "b")], { a: art(256, 0, 0, 176, 166), b: art(256, 0, 0, 176, 222) });
    const { ui, images } = await convert(zip);
    for (const name of ["small_chest_screen", "large_chest_screen"]) {
      const { array_name, operation, value } = ui![name].modifications[0];
      expect([array_name, operation]).toEqual(["variables", "insert_back"]);
      const panels = (title: string): string[] =>
        value.filter((v: Json) => matches(v.requires, title)).map((v: Json) => v.$screen_content);
      expect(panels("Large Chest")).toEqual([]);
      for (const title of ["\ue100", `§f\uf801${far}Shop`]) {
        expect(panels(title)).toHaveLength(1);
        expect(ui![panels(title)[0]!.replace("chest.", "")].type).toBe("panel");
      }
    }
    expect(images.filter((i) => matches(i.visible, `§f${far}`))).toHaveLength(1);
  });

  it("puts the slots where Java has them", async () => {
    const zip = pack([menu("\ue100", "shop")], { shop: art(256, 0, 0, 176, 222) });
    const { ui } = await convert(zip);
    const layout = (suffix: string): Json => {
      const panel = ui![Object.keys(ui!).find((key) => key.endsWith(suffix))!];
      const root = panel.controls.at(-1)["root_panel@common.root_panel"];
      const contents = Object.assign({}, ...root.controls.find((c: Json) => c.chest_panel).chest_panel.controls);
      return {
        size: root.size,
        container: contents.container_grid.offset,
        inventory: contents.inventory_grid.offset,
        hotbar: contents["hotbar_grid@common.hotbar_grid_template"].offset,
      };
    };
    expect(layout("_large")).toEqual({ size: [176, 222], container: [7, 17], inventory: [7, 138], hotbar: [7, 196] });
    expect(layout("_small")).toEqual({ size: [176, 168], container: [7, 17], inventory: [7, 84], hotbar: [7, 142] });
  });

  it("leaves icons and hidden glyphs alone and cuts spacing from the title", async () => {
    const zip = pack(
      [
        { type: "space", advances: { " ": 4, "\uf801": -8 } },
        menu("\uf802", "shop", -32768, -3),
        menu("\ue101", "icon", 8, 9),
        menu("\ue102", "small", 13, 64),
        menu("\ue100", "shop"),
      ],
      { shop: art(256, 0, 0, 176, 222), icon: art(16, 0, 0, 16, 16), small: art(64, 0, 0, 64, 64) },
    );
    const { ui, images } = await convert(zip);
    expect(images).toHaveLength(1);
    const title = JSON.stringify(ui).match(/"text":"(\(\$j2b_title[^"]*)"/)![1];
    expect(title).toBe("($j2b_title - '\ue100' - '\uf801' - '\uf802')");
  });

  it("survives the compact layout", async () => {
    const zip = pack([menu("\ue100", "shop")], { shop: art(256, 0, 0, 176, 222) });
    const { files, images } = await convert(zip, { optimizePack: true, compactLayout: true });
    expect(files.has(`${images[0]!.texture}.png`)).toBe(true);
  });
});
