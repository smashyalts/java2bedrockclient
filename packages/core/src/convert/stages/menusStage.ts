import type { ConversionContext, PipelineStage } from "../context.js";
import { layoutTag } from "../../bedrock/compactLayout.js";
import { crop, decodeCached, encodePng, type RgbaImage } from "../../image/png.js";
import { parseResourceLocation } from "../../java/javaPack.js";

/**
 * Menu backgrounds (beta, untested in a Bedrock client).
 *
 * Java servers draw a custom menu by putting one huge bitmap glyph in a chest's
 * title, shifted into place with negative-space characters. Bedrock confines a
 * glyph to one text cell, so that never works there. Its chest screen is
 * data-driven though: `ui/chest_screen.json` can look for a character in the
 * title and draw a normal image instead.
 *
 * Chests without a menu glyph in their title keep Bedrock's own screens. A
 * matching title switches to a panel of our own that puts the slots where Java
 * has them, because the art is drawn around Java's slot positions. That panel
 * replaces the touch layout too, which has no fixed slot positions to draw
 * around.
 *
 * The pack does not contain the title, only the server does, so the horizontal
 * shift is unknown. The visible part of the art is centred on the chest, which
 * is exact for art as wide as the chest itself (176) and for symmetric frames.
 * The vertical position is exact: it only depends on the glyph's `ascent`.
 */

/** Drawn size, in GUI pixels, from which a glyph counts as a menu background. */
const MIN_WIDTH = 140;
const MIN_HEIGHT = 60;
/** Every menu adds a control to each chest screen the client opens. */
const MAX_MENUS = 512;
/** Same limits as the glyph sheets; more is not a real font. */
const MAX_CHARS = 256;
/** Characters cut from the visible title. Past this the title is hidden instead. */
const MAX_TITLE_CUTS = 64;
/** An ascent this far off is how packs make a spacing glyph invisible. */
const MAX_SANE_ASCENT = 512;

/** Java's chest screen, in GUI pixels from its top left corner. */
const CHEST_WIDTH = 176;
const TITLE_Y = 6;
/**
 * Inside vanilla's chest panel, a slot draws its cell on layer 3 and its item on
 * layer 8. The art goes in between, covering the cells as it does in Java.
 */
const CONTENT_LAYER = 5;
const ART_LAYER = 4;

/** Where a glyph with ascent 0 starts, below the top of its line. */
const FONT_BASELINE = 7;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Menu {
  char: string;
  texture: string;
  size: [number, number];
  offset: [number, number];
}

type Json = Record<string, unknown>;

export const menusStage: PipelineStage = {
  name: "menus",
  run(ctx: ConversionContext): void {
    if (!ctx.options.menuBackgrounds) return;

    const tag = layoutTag(ctx.options.packName);
    const menus: Menu[] = [];
    const defined = new Set<string>();
    const spacing = new Set<string>();
    const written = new Map<string, string>();
    let overLimit = 0;

    for (const ns of ctx.java.namespaces()) {
      for (const path of ctx.java.list({ prefix: `assets/${ns}/font/`, suffix: ".json" })) {
        const providers = ctx.java.readJson<{ providers?: unknown }>(path)?.providers;
        if (!Array.isArray(providers)) continue;
        let found = 0;
        for (const provider of providers as unknown[]) {
          if (!isObject(provider)) continue;
          if (provider["type"] === "space" && isObject(provider["advances"])) {
            for (const char of Object.keys(provider["advances"])) addSpacing(spacing, char);
            continue;
          }
          const { file, chars } = provider;
          if (provider["type"] !== "bitmap" || typeof file !== "string" || !isCharTable(chars)) continue;
          const height = finite(provider["height"], 8);
          const ascent = finite(provider["ascent"], 0);
          if (height <= 0 || Math.abs(ascent) > MAX_SANE_ASCENT) {
            for (const row of chars) for (const char of row) addSpacing(spacing, char);
            continue;
          }
          // The first definition of a character wins, as on the glyph sheets.
          const fresh = chars.map((row) => [...row].map((char) => (defined.has(char) ? "" : char)));
          for (const row of fresh) for (const char of row) if (char !== "") defined.add(char);
          if (height < MIN_HEIGHT) continue;

          const loc = parseResourceLocation(file.replace(/\.png$/, ""));
          const source = `assets/${loc.namespace}/textures/${loc.path}.png`;
          const image = decodeCached(ctx.java.read.bind(ctx.java), source, ctx.textureCache);
          if (image === undefined) continue; // the fonts stage reports it
          const cellW = Math.floor(image.width / fresh[0]!.length);
          const cellH = Math.floor(image.height / fresh.length);
          if (cellW < 1 || cellH < 1) continue;
          const scale = height / cellH;

          for (const [row, line] of fresh.entries()) {
            for (const [col, char] of line.entries()) {
              if (!isMenuChar(char)) continue;
              const cell = { x: col * cellW, y: row * cellH, w: cellW, h: cellH };
              const art = opaqueBounds(image, cell);
              if (art === undefined || art.w * scale < MIN_WIDTH || art.h * scale < MIN_HEIGHT) continue;
              if (menus.length >= MAX_MENUS) {
                overLimit++;
                continue;
              }
              const key = `${source} ${art.x} ${art.y} ${art.w} ${art.h}`;
              let texture = written.get(key);
              if (texture === undefined) {
                texture = `textures/ui/j2b_${tag}/${written.size.toString(36)}`;
                written.set(key, texture);
                ctx.bedrock.write(`${texture}.png`, encodePng(crop(image, art.x, art.y, art.w, art.h)));
              }
              const width = art.w * scale;
              menus.push({
                char,
                texture,
                size: [round(width), round(art.h * scale)],
                offset: [
                  round((CHEST_WIDTH - width) / 2),
                  round(TITLE_Y + FONT_BASELINE - ascent + (art.y - cell.y) * scale),
                ],
              });
              found++;
            }
          }
        }
        if (found > 0) {
          ctx.report.approximated(
            "menus",
            path,
            `${found} menu background(s) drawn through the chest screen UI (beta); the pack does not say how far the server shifts them sideways, so they are centred on the chest`,
            ["ui/chest_screen.json"],
          );
        }
      }
    }
    if (overLimit > 0) {
      ctx.report.skipped("menus", "ui/chest_screen.json", `${overLimit} menu background(s) past the limit of ${MAX_MENUS}`);
    }
    if (menus.length === 0) return;

    const cuts = [...new Set([...menus.map((m) => m.char), ...spacing])];
    const showTitle = cuts.length <= MAX_TITLE_CUTS;
    if (!showTitle) {
      ctx.report.approximated(
        "menus",
        "ui/chest_screen.json",
        `text in menu titles is hidden: the pack has ${cuts.length} menu and spacing characters to cut from it (limit ${MAX_TITLE_CUTS})`,
      );
    }
    ctx.bedrock.writeJson("ui/chest_screen.json", chestScreen(`j2b_${tag}`, menus, showTitle ? cuts : undefined));
  },
};

/** The parts of `ui/chest_screen.json` we add; the client merges them into its own. */
function chestScreen(id: string, menus: Menu[], cuts: string[] | undefined): Json {
  const screen = (panel: string): Json => ({
    "$j2b_title|default": "$container_title",
    modifications: [
      {
        array_name: "variables",
        operation: "insert_back",
        value: menus.map(({ char }) => ({
          requires: titleHas(char),
          $screen_content: `chest.${panel}`,
          $screen_bg_content: "common.screen_background",
          $screen_background_alpha: 0.4,
          $use_custom_pocket_toast: false,
        })),
      },
    ],
  });
  return {
    namespace: "chest",
    [`${id}_art`]: {
      type: "panel",
      size: ["100%", "100%"],
      controls: menus.map((menu, i) => ({
        [`menu_${i}`]: {
          type: "image",
          texture: menu.texture,
          anchor_from: "top_left",
          anchor_to: "top_left",
          size: menu.size,
          offset: menu.offset,
          $j2b_title: "$container_title",
          visible: titleHas(menu.char),
        },
      })),
    },
    [`${id}_small`]: chestPanel(id, 3, cuts),
    [`${id}_large`]: chestPanel(id, 6, cuts),
    small_chest_screen: screen(`${id}_small`),
    large_chest_screen: screen(`${id}_large`),
  };
}

/**
 * Bedrock's classic chest screen with every slot where Java's chest screen has
 * it. Built from vanilla's own parts, so dragging, tooltips and gamepads work.
 */
function chestPanel(id: string, rows: number, cuts: string[] | undefined): Json {
  const gridHeight = rows * 18;
  const at = (x: number, y: number): Json => ({ anchor_from: "top_left", anchor_to: "top_left", offset: [x, y] });
  const contents: Json[] = [
    {
      container_grid: {
        type: "grid",
        ...at(7, 17),
        size: [162, gridHeight],
        grid_dimensions: [9, rows],
        grid_item_template: "chest.chest_grid_item",
        collection_name: "container_items",
      },
    },
    {
      inventory_grid: {
        type: "grid",
        ...at(7, gridHeight + 30),
        size: [162, 54],
        grid_dimensions: [9, 3],
        grid_item_template: "common.grid_item_for_inventory",
        collection_name: "inventory_items",
      },
    },
    { "hotbar_grid@common.hotbar_grid_template": at(7, gridHeight + 88) },
    { [`art@chest.${id}_art`]: { layer: ART_LAYER } },
    {
      "inventory_label@common.section_heading_label": {
        ...at(8, gridHeight + 20),
        layer: ART_LAYER + 1,
        text: "container.inventory",
      },
    },
    { "inventory_take_progress_icon_button@common.inventory_take_progress_icon_button": {} },
    { "flying_item_renderer@common.flying_item_renderer": { layer: 15 } },
  ];
  if (cuts !== undefined) {
    contents.push({
      "title@chest.chest_label": {
        offset: [8, TITLE_Y],
        layer: ART_LAYER + 1,
        $j2b_title: "$container_title",
        text: `($j2b_title${cuts.map((char) => ` - '${char}'`).join("")})`,
      },
    });
  }
  return {
    type: "panel",
    controls: [
      { "container_gamepad_helpers@common.container_gamepad_helpers": {} },
      { "selected_item_details_factory@common.selected_item_details_factory": {} },
      { "item_lock_notification_factory@common.item_lock_notification_factory": {} },
      {
        "root_panel@common.root_panel": {
          size: [CHEST_WIDTH, gridHeight + 114],
          layer: 1,
          controls: [
            // The close button has to stay above the art: touch players need it.
            { "common_panel@common.common_panel": { $close_button_layer: CONTENT_LAYER + ART_LAYER + 1 } },
            { chest_panel: { type: "panel", layer: CONTENT_LAYER, controls: contents } },
            { "inventory_selected_icon_button@common.inventory_selected_icon_button": {} },
            { "gamepad_cursor@common.gamepad_cursor_button": {} },
          ],
        },
      },
    ],
  };
}

/** True when the chest title contains the character: cutting it out changes the text. */
const titleHas = (char: string): string => `(not (($j2b_title - '${char}') = $j2b_title))`;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const finite = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const round = (value: number): number => Math.round(value * 100) / 100;

/** Only characters that no ordinary title contains, and that need no escaping. */
const isMenuChar = (char: string): boolean => char !== "" && char.codePointAt(0)! > 0xff;

function addSpacing(spacing: Set<string>, char: string): void {
  if (isMenuChar(char)) spacing.add(char);
}

/** Equally long rows of characters, as the game requires. */
function isCharTable(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHARS) return false;
  if (!value.every((row) => typeof row === "string" && row !== "" && row.length <= MAX_CHARS * 2)) return false;
  const columns = [...(value[0] as string)].length;
  return value.every((row) => [...(row as string)].length === columns);
}

/** Smallest rectangle inside `cell` that holds every pixel with any opacity. */
function opaqueBounds(image: RgbaImage, cell: Rect): Rect | undefined {
  let left = cell.w;
  let right = -1;
  let top = -1;
  let bottom = -1;
  for (let y = 0; y < cell.h; y++) {
    for (let x = 0; x < cell.w; x++) {
      if (image.data[((cell.y + y) * image.width + cell.x + x) * 4 + 3] === 0) continue;
      if (top < 0) top = y;
      bottom = y;
      if (x < left) left = x;
      if (x > right) right = x;
    }
  }
  if (right < 0) return undefined;
  return { x: cell.x + left, y: cell.y + top, w: right - left + 1, h: bottom - top + 1 };
}
