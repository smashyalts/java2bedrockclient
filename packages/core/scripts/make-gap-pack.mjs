// Builds a Java resource pack where every item shows, in big letters, which
// predicate branch the client picked. Convert it and compare Java vs Bedrock:
// a Geyser gap shows the fallback label on Bedrock, a converter fix changes
// which label Bedrock shows. See gap-demo/README.md for the /give commands.
// Usage: node scripts/make-gap-pack.mjs <output.zip>
import { zipSync } from "fflate";
import { encode } from "fast-png";
import { writeFileSync } from "node:fs";

const enc = new TextEncoder();
const json = (v) => enc.encode(JSON.stringify(v, null, 2));

// 3x5 pixel font, rows top→bottom.
const FONT = {
  A: ["010", "101", "111", "101", "101"], B: ["110", "101", "110", "101", "110"],
  C: ["011", "100", "100", "100", "011"], D: ["110", "101", "101", "101", "110"],
  E: ["111", "100", "110", "100", "111"], F: ["111", "100", "110", "100", "100"],
  G: ["011", "100", "101", "101", "011"], H: ["101", "101", "111", "101", "101"],
  I: ["111", "010", "010", "010", "111"], J: ["001", "001", "001", "101", "010"],
  K: ["101", "101", "110", "101", "101"], L: ["100", "100", "100", "100", "111"],
  M: ["101", "111", "111", "101", "101"], N: ["110", "101", "101", "101", "101"],
  O: ["010", "101", "101", "101", "010"], P: ["110", "101", "110", "100", "100"],
  Q: ["010", "101", "101", "110", "011"], R: ["110", "101", "110", "101", "101"],
  S: ["011", "100", "010", "001", "110"], T: ["111", "010", "010", "010", "010"],
  U: ["101", "101", "101", "101", "111"], V: ["101", "101", "101", "101", "010"],
  W: ["101", "101", "111", "111", "101"], X: ["101", "101", "010", "101", "101"],
  Y: ["101", "101", "010", "010", "010"], Z: ["111", "001", "010", "100", "111"],
  0: ["111", "101", "101", "101", "111"], 1: ["010", "110", "010", "010", "111"],
  2: ["110", "001", "010", "100", "111"], 3: ["110", "001", "010", "001", "110"],
  4: ["101", "101", "111", "001", "001"], 5: ["111", "100", "110", "001", "110"],
  6: ["011", "100", "111", "101", "111"], 7: ["111", "001", "010", "010", "010"],
  8: ["111", "101", "111", "101", "111"], 9: ["111", "101", "111", "001", "110"],
  "%": ["101", "001", "010", "100", "101"], "+": ["000", "010", "111", "010", "000"],
  "?": ["110", "001", "010", "000", "010"], " ": ["000", "000", "000", "000", "000"],
};

const SIZE = 64;
const SCALE = 2;

/** 64×64 label tile: coloured background, white text, dark border. Up to 7 chars per line, 2 lines (split on "/"). */
function label(text, rgb, { transparentBg = false } = {}) {
  const data = new Uint8Array(SIZE * SIZE * 4);
  const set = (x, y, c) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
    data.set(c, (y * SIZE + x) * 4);
  };
  if (!transparentBg) {
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const edge = x < 3 || y < 3 || x >= SIZE - 3 || y >= SIZE - 3;
        set(x, y, edge ? [20, 20, 20, 255] : [...rgb, 255]);
      }
    }
  }
  const lines = text.split("/");
  const lineH = 5 * SCALE;
  const gap = 4;
  const blockH = lines.length * lineH + (lines.length - 1) * gap;
  lines.forEach((line, li) => {
    const w = line.length * 4 * SCALE - SCALE;
    const x0 = Math.floor((SIZE - w) / 2);
    const y0 = Math.floor((SIZE - blockH) / 2) + li * (lineH + gap);
    [...line.toUpperCase()].forEach((ch, ci) => {
      const glyph = FONT[ch] ?? FONT["?"];
      glyph.forEach((row, ry) => {
        [...row].forEach((bit, rx) => {
          if (bit !== "1") return;
          for (let sy = 0; sy < SCALE; sy++) {
            for (let sx = 0; sx < SCALE; sx++) {
              set(x0 + (ci * 4 + rx) * SCALE + sx, y0 + ry * SCALE + sy, transparentBg ? [255, 220, 0, 255] : [255, 255, 255, 255]);
            }
          }
        });
      });
    });
  });
  return new Uint8Array(encode({ width: SIZE, height: SIZE, data, channels: 4 }));
}

const RED = [200, 40, 40], GREEN = [40, 150, 60], BLUE = [40, 80, 200], GREY = [110, 110, 110];
const ORANGE = [220, 120, 20], PURPLE = [130, 50, 170], TEAL = [20, 140, 140], WHITE = [235, 235, 235];

const files = {
  "pack.mcmeta": json({
    pack: {
      pack_format: 55,
      supported_formats: { min_inclusive: 55, max_inclusive: 99 },
      description: "GeyserConverter gap demo — each item names its branch",
    },
  }),
  "pack.png": label("GAP/DEMO", PURPLE),
};

/** Register a sprite model gapdemo:item/<id> showing `text`. */
function sprite(id, text, rgb, parent = "minecraft:item/generated", opts) {
  files[`assets/gapdemo/textures/item/${id}.png`] = label(text, rgb, opts);
  files[`assets/gapdemo/models/item/${id}.json`] = json({ parent, textures: { layer0: `gapdemo:item/${id}` } });
  return { type: "minecraft:model", model: `gapdemo:item/${id}` };
}

/** Override a vanilla item's definition (host item is then fixed for the converter). */
function item(host, model) {
  files[`assets/minecraft/items/${host}.json`] = json({ model });
}

/* ---------- Geyser gaps: Bedrock shows the fallback label ---------- */

// G1 display_context — Java: GUI in inventory, HAND when held. Geyser can't test it.
item("stick", {
  type: "minecraft:select",
  property: "minecraft:display_context",
  cases: [
    { when: "gui", model: sprite("g1_gui", "G1/GUI", BLUE) },
    {
      when: ["firstperson_righthand", "thirdperson_righthand", "firstperson_lefthand", "thirdperson_lefthand"],
      model: sprite("g1_hand", "G1/HAND", RED, "minecraft:item/handheld"),
    },
  ],
  fallback: sprite("g1_other", "G1/OTHER", GREY),
});

// G2 using_item — Java: EAT while eating.
item("apple", {
  type: "minecraft:condition",
  property: "minecraft:using_item",
  on_true: sprite("g2_eat", "G2/EAT", RED),
  on_false: sprite("g2_idle", "G2/IDLE", GREEN),
});

// G3 using_item + crossbow/pull — Java: P1→P2→P3 while drawing.
item("crossbow", {
  type: "minecraft:condition",
  property: "minecraft:using_item",
  on_true: {
    type: "minecraft:range_dispatch",
    property: "minecraft:crossbow/pull",
    entries: [
      { threshold: 0.58, model: sprite("g3_p2", "G3/PULL2", ORANGE) },
      { threshold: 1.0, model: sprite("g3_p3", "G3/PULL3", RED) },
    ],
    fallback: sprite("g3_p1", "G3/PULL1", BLUE),
  },
  on_false: {
    type: "minecraft:select",
    property: "minecraft:charge_type",
    cases: [
      { when: "arrow", model: sprite("g3_arrow", "G3/ARROW", GREEN) },
      { when: "rocket", model: sprite("g3_rocket", "G3/ROCKET", PURPLE) },
    ],
    fallback: sprite("g3_empty", "G3/EMPTY", GREY),
  },
});

// G4 component select (1.21.5+) — Java: by rarity component.
item("emerald", {
  type: "minecraft:select",
  property: "minecraft:component",
  component: "minecraft:rarity",
  cases: [
    { when: "epic", model: sprite("g4_epic", "G4/EPIC", PURPLE) },
    { when: "rare", model: sprite("g4_rare", "G4/RARE", BLUE) },
  ],
  fallback: sprite("g4_common", "G4/COMMON", GREY),
});

// G5 selected — Java: SEL while it's the selected hotbar slot.
item("feather", {
  type: "minecraft:condition",
  property: "minecraft:selected",
  on_true: sprite("g5_sel", "G5/SEL", GREEN),
  on_false: sprite("g5_nosel", "G5/NOSEL", GREY),
});

// G6 block_state — Java: by the item's block_state component.
item("light", {
  type: "minecraft:select",
  property: "minecraft:block_state",
  block_state_property: "level",
  cases: [
    { when: "0", model: sprite("g6_l0", "G6/LVL0", BLUE) },
    { when: "15", model: sprite("g6_l15", "G6/LVL15", ORANGE) },
  ],
  fallback: sprite("g6_lx", "G6/LVL?", GREY),
});

// G7 custom_model_data tint — Java: tile takes the colour from the item; Bedrock stays white.
files["assets/gapdemo/textures/item/g7_tint.png"] = label("G7/TINT", WHITE);
files["assets/gapdemo/models/item/g7_tint.json"] = json({
  parent: "minecraft:item/generated",
  textures: { layer0: "gapdemo:item/g7_tint" },
});
item("clay_ball", {
  type: "minecraft:model",
  model: "gapdemo:item/g7_tint",
  tints: [{ type: "minecraft:custom_model_data", index: 0, default: -1 }],
});

/* ---------- Converter fix: before vs after this branch ---------- */

// F1 damage normalize — iron sword max damage 250.
item("iron_sword", {
  type: "minecraft:range_dispatch",
  property: "minecraft:damage",
  entries: [
    { threshold: 0.25, model: sprite("f1_25", "F1/25%", GREEN, "minecraft:item/handheld") },
    { threshold: 0.5, model: sprite("f1_50", "F1/50%", ORANGE, "minecraft:item/handheld") },
    { threshold: 0.75, model: sprite("f1_75", "F1/75%", RED, "minecraft:item/handheld") },
  ],
  fallback: sprite("f1_new", "F1/NEW", BLUE, "minecraft:item/handheld"),
});

// F2 count normalize — max stack 64.
item("gold_nugget", {
  type: "minecraft:range_dispatch",
  property: "minecraft:count",
  entries: [{ threshold: 0.5, model: sprite("f2_half", "F2/HALF+", ORANGE) }],
  fallback: sprite("f2_few", "F2/FEW", BLUE),
});

// F3 custom_model_data index on range_dispatch — reads floats[1].
item("paper", {
  type: "minecraft:range_dispatch",
  property: "minecraft:custom_model_data",
  index: 1,
  entries: [{ threshold: 1, model: sprite("f3_idx1", "F3/IDX1", GREEN) }],
  fallback: sprite("f3_none", "F3/NONE", GREY),
});

// F4 custom_model_data index on select — reads strings[1].
item("name_tag", {
  type: "minecraft:select",
  property: "minecraft:custom_model_data",
  index: 1,
  cases: [{ when: "gold", model: sprite("f4_gold", "F4/GOLD", ORANGE) }],
  fallback: sprite("f4_plain", "F4/PLAIN", GREY),
});

/* ---------- Converter gaps: unfixed on both ---------- */

// C1 composite — Java draws COMP with a yellow X overlay; Bedrock only the first model.
item("brick", {
  type: "minecraft:composite",
  models: [
    sprite("c1_base", "C1/COMP", TEAL),
    sprite("c1_overlay", "X", [0, 0, 0], "minecraft:item/generated", { transparentBg: true }),
  ],
});

// C2 multipart blockstate — note_block[instrument=banjo,note=1] shows a labelled cube.
files["assets/gapdemo/textures/block/c2_note.png"] = label("C2/MULTI", PURPLE);
files["assets/gapdemo/models/block/c2_note.json"] = json({
  parent: "minecraft:block/cube_all",
  textures: { all: "gapdemo:block/c2_note" },
});
const otherNotes = Array.from({ length: 25 }, (_, i) => i).filter((n) => n !== 1).join("|");
const otherInstruments = [
  "harp", "basedrum", "snare", "hat", "bass", "flute", "bell", "guitar", "chime", "xylophone",
  "iron_xylophone", "cow_bell", "didgeridoo", "bit", "pling", "zombie", "skeleton", "creeper",
  "dragon", "wither_skeleton", "piglin", "custom_head",
].join("|");
files["assets/minecraft/blockstates/note_block.json"] = json({
  multipart: [
    { when: { instrument: "banjo", note: "1" }, apply: { model: "gapdemo:block/c2_note" } },
    { when: { instrument: "banjo", note: otherNotes }, apply: { model: "minecraft:block/note_block" } },
    { when: { instrument: otherInstruments }, apply: { model: "minecraft:block/note_block" } },
  ],
});

const out = process.argv[2];
if (!out) {
  console.error("usage: node scripts/make-gap-pack.mjs <output.zip>");
  process.exit(1);
}
writeFileSync(out, zipSync(files));
console.log(`wrote ${out} (${Object.keys(files).length} files)`);
