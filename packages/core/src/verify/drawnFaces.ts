import type { VirtualFs } from "../io/vfs.js";
import { decodePng, type RgbaImage } from "../image/png.js";
import { fastHash } from "../util/hash.js";

/** The part of a pack this needs, so a reopened .mcpack works too. */
type PackReader = Pick<VirtualFs, "list" | "read" | "readText">;

interface Cube {
  origin: number[];
  size: number[];
  pivot?: number[];
  rotation?: number[];
  uv: Record<string, { uv: [number, number]; uv_size: [number, number]; uv_rotation?: number }>;
}
interface Geometry {
  description: { identifier: string; texture_width: number; texture_height: number };
  bones: { name: string; parent?: string; cubes?: Cube[] }[];
}
interface Controller {
  arrays?: { textures?: Record<string, string[]> };
  geometry: string;
  textures: string[];
}

/** The client keeps 32-bit floats, so digits past that make no difference. */
const asFloat = (_key: string, value: unknown): unknown => (typeof value === "number" ? Math.fround(value) : value);

/**
 * Lists what an attachable draws at a moment in time: every cube face with the
 * pixels it samples, however the pack splits them over geometries and textures.
 * Two packs that give the same list for every item and time look the same.
 *
 * Only knows the time-indexed and fixed-texture render controllers this
 * converter writes; items using any other (bows, the vanilla one) are skipped.
 */
export class DrawnFaces {
  private readonly geometries = new Map<string, Geometry>();
  private readonly controllers = new Map<string, Controller>();
  private readonly attachables = new Map<
    string,
    { textures: Record<string, string>; geometry: Record<string, string>; render_controllers: string[] }
  >();
  private readonly images = new Map<string, RgbaImage>();
  private readonly crops = new Map<string, string>();

  constructor(private readonly pack: PackReader) {
    for (const path of pack.list()) {
      if (!path.endsWith(".json")) continue;
      if (path.startsWith("models/")) {
        const file = JSON.parse(pack.readText(path)!) as { "minecraft:geometry"?: Geometry[] };
        for (const g of file["minecraft:geometry"] ?? []) this.geometries.set(g.description.identifier, g);
      } else if (path.startsWith("render_controllers/")) {
        const file = JSON.parse(pack.readText(path)!) as { render_controllers: Record<string, Controller> };
        for (const [id, c] of Object.entries(file.render_controllers)) this.controllers.set(id, c);
      } else if (path.startsWith("attachables/")) {
        const { description } = (JSON.parse(pack.readText(path)!) as any)["minecraft:attachable"];
        this.attachables.set(description.identifier, description);
      }
    }
  }

  /** Items drawn by at least one time-indexed controller. */
  animatedItems(): string[] {
    return [...this.attachables.keys()].filter((id) =>
      this.attachables.get(id)!.render_controllers.some((c) => {
        const texture = this.controllers.get(c)?.textures[0];
        return texture !== undefined && texture.includes("q.life_time");
      }),
    );
  }

  at(identifier: string, seconds: number): string[] {
    const item = this.attachables.get(identifier)!;
    const faces: string[] = [];
    for (const id of item.render_controllers) {
      const controller = this.controllers.get(id);
      if (controller === undefined) throw new Error(`${identifier}: unknown render controller ${id}`);
      const texture = item.textures[this.textureShortname(controller, seconds)];
      const geometry = this.geometries.get(item.geometry[controller.geometry.replace("Geometry.", "")] ?? "");
      if (texture === undefined || geometry === undefined) throw new Error(`${identifier}: ${id} has a dangling reference`);
      for (const bone of geometry.bones) {
        for (const cube of bone.cubes ?? []) {
          for (const [face, uv] of Object.entries(cube.uv)) {
            const place = [bone.name, bone.parent, cube.origin, cube.size, cube.pivot, cube.rotation, face, uv.uv_rotation];
            faces.push(`${JSON.stringify(place, asFloat)} ${this.sample(texture, geometry, uv.uv, uv.uv_size)}`);
          }
        }
      }
    }
    return faces.sort();
  }

  private textureShortname(controller: Controller, seconds: number): string {
    const expression = controller.textures[0]!;
    if (expression.startsWith("Texture.")) return expression.slice("Texture.".length);
    const m = /^(Array\.\w+)\[math\.mod\(math\.floor\(q\.life_time \* ([\d.e-]+)\), (\d+)\)\]$/.exec(expression);
    if (m === null) throw new Error(`unsupported texture expression: ${expression}`);
    const frames = controller.arrays!.textures![m[1]!]!;
    return frames[Math.floor(seconds * Number(m[2])) % Number(m[3])]!.slice("Texture.".length);
  }

  /** Hash of the texels under a uv rect; the rect's sub-texel edges count too. */
  private sample(texture: string, geometry: Geometry, uv: [number, number], size: [number, number]): string {
    let image = this.images.get(texture);
    if (image === undefined) {
      const bytes = this.pack.read(`${texture}.png`);
      if (bytes === undefined) throw new Error(`missing texture ${texture}`);
      this.images.set(texture, (image = decodePng(bytes)));
    }
    const sx = image.width / geometry.description.texture_width;
    const sy = image.height / geometry.description.texture_height;
    const key = `${texture} ${uv} ${size} ${sx} ${sy}`;
    const cached = this.crops.get(key);
    if (cached !== undefined) return cached;
    const [u1, u2] = [uv[0] * sx, (uv[0] + size[0]) * sx];
    const [v1, v2] = [uv[1] * sy, (uv[1] + size[1]) * sy];
    // Rounded so 2.9999999 and 3 land on the same texel.
    const lo = (a: number, b: number): number => Math.floor(Math.min(a, b) + 1e-3);
    const hi = (a: number, b: number): number => Math.ceil(Math.max(a, b) - 1e-3);
    const [x0, x1, y0, y1] = [lo(u1, u2), hi(u1, u2), lo(v1, v2), hi(v1, v2)];
    const edges = [u1 - x0, u2 - x0, v1 - y0, v2 - y0].map((n) => (Math.round(n * 100) / 100 + 0).toFixed(2)).join();
    const inside = x0 >= 0 && y0 >= 0 && x1 <= image.width && y1 <= image.height;
    const pixels = new Uint8Array(Math.max(0, x1 - x0) * Math.max(0, y1 - y0) * 4);
    let o = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++, o += 4) {
        const i = (((y % image.height) + image.height) % image.height) * image.width * 4 + (((x % image.width) + image.width) % image.width) * 4;
        // A fully transparent texel is never drawn, whatever colour it holds.
        if (image.data[i + 3] !== 0) pixels.set(image.data.subarray(i, i + 4), o);
      }
    }
    const result = `${edges} ${inside ? "" : "outside "}${fastHash(pixels)}`;
    this.crops.set(key, result);
    return result;
  }
}
