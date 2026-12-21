import type { JavaElement, JavaModel } from "../java/model.js";

/**
 * Built-in vanilla model parents. Packs reference these without shipping them,
 * so the resolver falls back here when a parent is not in the pack. Definitions
 * mirror the vanilla assets (block/block display transforms, cube family, cross).
 */
export const BUILTIN_MODELS: Record<string, JavaModel> = {
  "minecraft:block/block": {
    display: {
      gui: { rotation: [30, 225, 0], translation: [0, 0, 0], scale: [0.625, 0.625, 0.625] },
      ground: { rotation: [0, 0, 0], translation: [0, 3, 0], scale: [0.25, 0.25, 0.25] },
      fixed: { rotation: [0, 0, 0], translation: [0, 0, 0], scale: [0.5, 0.5, 0.5] },
      thirdperson_righthand: { rotation: [75, 45, 0], translation: [0, 2.5, 0], scale: [0.375, 0.375, 0.375] },
      firstperson_righthand: { rotation: [0, 45, 0], translation: [0, 0, 0], scale: [0.4, 0.4, 0.4] },
      firstperson_lefthand: { rotation: [0, 225, 0], translation: [0, 0, 0], scale: [0.4, 0.4, 0.4] },
    },
  },
  "minecraft:block/cube": {
    parent: "minecraft:block/block",
    elements: [
      {
        from: [0, 0, 0],
        to: [16, 16, 16],
        faces: {
          down: { texture: "#down", cullface: "down" },
          up: { texture: "#up", cullface: "up" },
          north: { texture: "#north", cullface: "north" },
          south: { texture: "#south", cullface: "south" },
          west: { texture: "#west", cullface: "west" },
          east: { texture: "#east", cullface: "east" },
        },
      },
    ],
  },
  "minecraft:block/cube_all": {
    parent: "minecraft:block/cube",
    textures: {
      particle: "#all",
      down: "#all",
      up: "#all",
      north: "#all",
      east: "#all",
      south: "#all",
      west: "#all",
    },
  },
  "minecraft:block/cube_column": {
    parent: "minecraft:block/cube",
    textures: {
      particle: "#side",
      down: "#end",
      up: "#end",
      north: "#side",
      east: "#side",
      south: "#side",
      west: "#side",
    },
  },
  "minecraft:block/cube_bottom_top": {
    parent: "minecraft:block/cube",
    textures: {
      particle: "#side",
      down: "#bottom",
      up: "#top",
      north: "#side",
      east: "#side",
      south: "#side",
      west: "#side",
    },
  },
  "minecraft:block/orientable_with_bottom": {
    parent: "minecraft:block/cube",
    textures: {
      particle: "#front",
      down: "#bottom",
      up: "#top",
      north: "#front",
      east: "#side",
      south: "#side",
      west: "#side",
    },
  },
  "minecraft:block/orientable": {
    parent: "minecraft:block/orientable_with_bottom",
    textures: { bottom: "#top" },
  },
  "minecraft:block/cross": {
    parent: "minecraft:block/block",
    textures: { particle: "#cross" },
    elements: [
      {
        from: [0.8, 0, 8],
        to: [15.2, 16, 8],
        rotation: { origin: [8, 8, 8], axis: "y", angle: 45, rescale: true },
        shade: false,
        faces: {
          north: { uv: [0, 0, 16, 16], texture: "#cross" },
          south: { uv: [0, 0, 16, 16], texture: "#cross" },
        },
      },
      {
        from: [8, 0, 0.8],
        to: [8, 16, 15.2],
        rotation: { origin: [8, 8, 8], axis: "y", angle: -45, rescale: true },
        shade: false,
        faces: {
          west: { uv: [0, 0, 16, 16], texture: "#cross" },
          east: { uv: [0, 0, 16, 16], texture: "#cross" },
        },
      },
    ],
  },
  "minecraft:block/tinted_cross": {
    parent: "minecraft:block/cross",
  },

  // --- Vanilla item model parents ---
  // Packs reference these without shipping them. Only the `parent` field is
  // needed — the resolver follows the chain to the generic terminal parent
  // (generated / handheld / handheld_rod / handheld_mace) for kind
  // classification, and inferHostItemFromModel uses the specific vanilla item
  // name in the chain to infer the host item for custom-namespace modern items.
  //
  // Only the handheld family is listed here (these must route to
  // item/handheld* for sprite_handheld classification). All other vanilla
  // items parent to item/generated, which the resolver synthesizes as a
  // fallback for any minecraft:item/<name> not found here or in the pack —
  // so non-handheld items don't need an explicit entry.
  "minecraft:item/diamond_sword": { parent: "minecraft:item/handheld" },
  "minecraft:item/iron_sword": { parent: "minecraft:item/handheld" },
  "minecraft:item/golden_sword": { parent: "minecraft:item/handheld" },
  "minecraft:item/netherite_sword": { parent: "minecraft:item/handheld" },
  "minecraft:item/stone_sword": { parent: "minecraft:item/handheld" },
  "minecraft:item/wooden_sword": { parent: "minecraft:item/handheld" },
  "minecraft:item/diamond_pickaxe": { parent: "minecraft:item/handheld" },
  "minecraft:item/iron_pickaxe": { parent: "minecraft:item/handheld" },
  "minecraft:item/golden_pickaxe": { parent: "minecraft:item/handheld" },
  "minecraft:item/netherite_pickaxe": { parent: "minecraft:item/handheld" },
  "minecraft:item/stone_pickaxe": { parent: "minecraft:item/handheld" },
  "minecraft:item/wooden_pickaxe": { parent: "minecraft:item/handheld" },
  "minecraft:item/diamond_axe": { parent: "minecraft:item/handheld" },
  "minecraft:item/iron_axe": { parent: "minecraft:item/handheld" },
  "minecraft:item/golden_axe": { parent: "minecraft:item/handheld" },
  "minecraft:item/netherite_axe": { parent: "minecraft:item/handheld" },
  "minecraft:item/stone_axe": { parent: "minecraft:item/handheld" },
  "minecraft:item/wooden_axe": { parent: "minecraft:item/handheld" },
  "minecraft:item/diamond_shovel": { parent: "minecraft:item/handheld" },
  "minecraft:item/iron_shovel": { parent: "minecraft:item/handheld" },
  "minecraft:item/golden_shovel": { parent: "minecraft:item/handheld" },
  "minecraft:item/netherite_shovel": { parent: "minecraft:item/handheld" },
  "minecraft:item/stone_shovel": { parent: "minecraft:item/handheld" },
  "minecraft:item/wooden_shovel": { parent: "minecraft:item/handheld" },
  "minecraft:item/diamond_hoe": { parent: "minecraft:item/handheld" },
  "minecraft:item/iron_hoe": { parent: "minecraft:item/handheld" },
  "minecraft:item/golden_hoe": { parent: "minecraft:item/handheld" },
  "minecraft:item/netherite_hoe": { parent: "minecraft:item/handheld" },
  "minecraft:item/stone_hoe": { parent: "minecraft:item/handheld" },
  "minecraft:item/wooden_hoe": { parent: "minecraft:item/handheld" },
  "minecraft:item/mace": { parent: "minecraft:item/handheld_mace" },
  "minecraft:item/stick": { parent: "minecraft:item/handheld" },
  "minecraft:item/blaze_rod": { parent: "minecraft:item/handheld" },
  "minecraft:item/bone": { parent: "minecraft:item/handheld" },
  "minecraft:item/shears": { parent: "minecraft:item/handheld" },
  "minecraft:item/flint_and_steel": { parent: "minecraft:item/handheld" },
  "minecraft:item/brush": { parent: "minecraft:item/handheld" },
  "minecraft:item/fishing_rod": { parent: "minecraft:item/handheld_rod" },
  "minecraft:item/carrot_on_a_stick": { parent: "minecraft:item/handheld_rod" },
  "minecraft:item/warped_fungus_on_a_stick": { parent: "minecraft:item/handheld_rod" },
};

/**
 * Additional vanilla block-model parents (R3 LG-02). Every entry mirrors the
 * texture variables and element shapes packs rely on when they parent to a
 * vanilla template without shipping it. Geometry is kept compact and exact for
 * the cube family; multi-box shapes (stairs, fences, doors, walls) use the same
 * box decomposition vanilla publishes, so UVs default per face.
 */
function faceSet(texture: string, cull = false): JavaElement["faces"] {
  const faces: NonNullable<JavaElement["faces"]> = {};
  for (const face of ["down", "up", "north", "south", "east", "west"] as const) {
    faces[face] = cull ? { texture, cullface: face } : { texture };
  }
  return faces;
}

function box(
  from: [number, number, number],
  to: [number, number, number],
  faces: JavaElement["faces"],
): JavaElement {
  return { from, to, faces };
}

const BLOCK_TEMPLATES: Record<string, JavaModel> = {
  "minecraft:block/cube_top": {
    parent: "minecraft:block/cube",
    textures: { particle: "#top", down: "#side", up: "#top", north: "#side", east: "#side", south: "#side", west: "#side" },
  },
  "minecraft:block/cube_column_horizontal": {
    parent: "minecraft:block/block",
    textures: { particle: "#side", down: "#side", up: "#side", north: "#end", south: "#end", east: "#side", west: "#side" },
    elements: [box([0, 0, 0], [16, 16, 16], {
      down: { texture: "#side", cullface: "down" }, up: { texture: "#side", cullface: "up" },
      north: { texture: "#end", cullface: "north" }, south: { texture: "#end", cullface: "south" },
      east: { texture: "#side", cullface: "east" }, west: { texture: "#side", cullface: "west" },
    })],
  },
  "minecraft:block/cube_directional": {
    parent: "minecraft:block/block",
    textures: { particle: "#side", down: "#top", up: "#top", north: "#front", south: "#side", east: "#side", west: "#side" },
    elements: [box([0, 0, 0], [16, 16, 16], {
      down: { texture: "#top", cullface: "down" }, up: { texture: "#top", cullface: "up" },
      north: { texture: "#front", cullface: "north" }, south: { texture: "#side", cullface: "south" },
      east: { texture: "#side", cullface: "east" }, west: { texture: "#side", cullface: "west" },
    })],
  },
  "minecraft:block/leaves": {
    parent: "minecraft:block/cube_all",
    textures: { all: "#all", particle: "#all" },
  },
  "minecraft:block/cube_mirrored": {
    parent: "minecraft:block/cube",
    textures: { down: "#down", up: "#up", north: "#north", south: "#south", east: "#east", west: "#west", particle: "#particle" },
  },
  "minecraft:block/cube_mirrored_all": {
    parent: "minecraft:block/cube_all",
    textures: { all: "#all" },
  },
  "minecraft:block/carpet": {
    parent: "minecraft:block/block",
    textures: { wool: "#wool", particle: "#wool" },
    elements: [box([0, 0, 0], [16, 1, 16], faceSet("#wool"))],
  },
  "minecraft:block/slab": {
    parent: "minecraft:block/block",
    textures: { particle: "#side", bottom: "#bottom", top: "#top", side: "#side" },
    elements: [box([0, 0, 0], [16, 8, 16], {
      down: { texture: "#bottom", cullface: "down" }, up: { texture: "#top" },
      north: { texture: "#side", cullface: "north" }, south: { texture: "#side", cullface: "south" },
      east: { texture: "#side", cullface: "east" }, west: { texture: "#side", cullface: "west" },
    })],
  },
  "minecraft:block/slab_top": {
    parent: "minecraft:block/block",
    textures: { particle: "#side", bottom: "#bottom", top: "#top", side: "#side" },
    elements: [box([0, 8, 0], [16, 16, 16], {
      down: { texture: "#bottom" }, up: { texture: "#top", cullface: "up" },
      north: { texture: "#side", cullface: "north" }, south: { texture: "#side", cullface: "south" },
      east: { texture: "#side", cullface: "east" }, west: { texture: "#side", cullface: "west" },
    })],
  },
  "minecraft:block/stairs": {
    parent: "minecraft:block/block",
    textures: { particle: "#side", bottom: "#bottom", top: "#top", side: "#side" },
    elements: [
      box([0, 0, 0], [16, 8, 16], {
        down: { texture: "#bottom", cullface: "down" }, up: { texture: "#top" },
        north: { texture: "#side", cullface: "north" }, south: { texture: "#side", cullface: "south" },
        east: { texture: "#side", cullface: "east" }, west: { texture: "#side", cullface: "west" },
      }),
      box([0, 8, 0], [16, 16, 8], {
        down: { texture: "#bottom" }, up: { texture: "#top", cullface: "up" },
        north: { texture: "#side", cullface: "north" }, south: { texture: "#side", cullface: "south" },
        east: { texture: "#side", cullface: "east" }, west: { texture: "#side", cullface: "west" },
      }),
    ],
  },
  "minecraft:block/fence_post": {
    parent: "minecraft:block/block",
    textures: { particle: "#texture", texture: "#texture" },
    elements: [box([6, 0, 6], [10, 16, 10], faceSet("#texture"))],
  },
  "minecraft:block/fence_side": {
    parent: "minecraft:block/block",
    textures: { particle: "#texture", texture: "#texture" },
    elements: [
      box([6, 0, 6], [10, 16, 10], faceSet("#texture")),
      box([7, 12, 0], [9, 15, 9], faceSet("#texture")),
    ],
  },
  "minecraft:block/fence_inventory": {
    parent: "minecraft:block/fence_post",
    textures: { texture: "#texture" },
  },
  "minecraft:block/wall_post": {
    parent: "minecraft:block/block",
    textures: { particle: "#wall", wall: "#wall" },
    elements: [box([4, 0, 4], [12, 16, 12], faceSet("#wall"))],
  },
  "minecraft:block/wall_side": {
    parent: "minecraft:block/block",
    textures: { particle: "#wall", wall: "#wall" },
    elements: [
      box([4, 0, 4], [12, 16, 12], faceSet("#wall")),
      box([5, 0, 0], [11, 14, 8], faceSet("#wall")),
    ],
  },
  "minecraft:block/wall_side_tall": {
    parent: "minecraft:block/block",
    textures: { particle: "#wall", wall: "#wall" },
    elements: [
      box([4, 0, 4], [12, 16, 12], faceSet("#wall")),
      box([5, 0, 0], [11, 16, 8], faceSet("#wall")),
    ],
  },
  "minecraft:block/trapdoor_bottom": {
    parent: "minecraft:block/block",
    textures: { particle: "#texture", texture: "#texture" },
    elements: [box([0, 0, 0], [16, 3, 16], faceSet("#texture"))],
  },
  "minecraft:block/trapdoor_top": {
    parent: "minecraft:block/block",
    textures: { particle: "#texture", texture: "#texture" },
    elements: [box([0, 13, 0], [16, 16, 16], faceSet("#texture"))],
  },
  "minecraft:block/trapdoor_open": {
    parent: "minecraft:block/block",
    textures: { particle: "#texture", texture: "#texture" },
    elements: [box([0, 0, 0], [16, 16, 3], faceSet("#texture"))],
  },
  "minecraft:block/door_bottom_left": {
    parent: "minecraft:block/block",
    textures: { particle: "#bottom", bottom: "#bottom", top: "#top", side: "#side" },
    elements: [box([0, 0, 7], [16, 16, 9], faceSet("#bottom"))],
  },
  "minecraft:block/door_bottom_right": {
    parent: "minecraft:block/door_bottom_left",
    textures: { bottom: "#bottom", top: "#top", side: "#side" },
  },
  "minecraft:block/door_top_left": {
    parent: "minecraft:block/block",
    textures: { particle: "#top", bottom: "#bottom", top: "#top", side: "#side" },
    elements: [box([0, 0, 7], [16, 16, 9], faceSet("#top"))],
  },
  "minecraft:block/door_top_right": {
    parent: "minecraft:block/door_top_left",
    textures: { bottom: "#bottom", top: "#top", side: "#side" },
  },
  "minecraft:block/crop": {
    parent: "minecraft:block/block",
    textures: { particle: "#crop", crop: "#crop" },
    elements: [
      box([0, 0, 0], [16, 16, 0.5], { north: { texture: "#crop" }, south: { texture: "#crop" } }),
      box([0, 0, 0], [0.5, 16, 16], { east: { texture: "#crop" }, west: { texture: "#crop" } }),
    ],
  },
  "minecraft:block/rail": {
    parent: "minecraft:block/block",
    textures: { particle: "#rail", rail: "#rail" },
    elements: [box([0, 0, 0], [16, 1, 16], { up: { texture: "#rail" } })],
  },
  "minecraft:block/button": {
    parent: "minecraft:block/block",
    textures: { particle: "#texture", texture: "#texture" },
    elements: [box([5, 6, 5], [11, 10, 11], faceSet("#texture"))],
  },
  "minecraft:block/pressure_plate_up": {
    parent: "minecraft:block/block",
    textures: { particle: "#texture", texture: "#texture" },
    elements: [box([1, 0, 1], [15, 1, 15], faceSet("#texture"))],
  },
  "minecraft:block/pressure_plate_down": {
    parent: "minecraft:block/block",
    textures: { particle: "#texture", texture: "#texture" },
    elements: [box([1, 0, 1], [15, 0.5, 15], faceSet("#texture"))],
  },
};

Object.assign(BUILTIN_MODELS, BLOCK_TEMPLATES);

export function lookupBuiltinModel(id: string): JavaModel | undefined {
  const normalized = id.includes(":") ? id : `minecraft:${id}`;
  return BUILTIN_MODELS[normalized];
}
