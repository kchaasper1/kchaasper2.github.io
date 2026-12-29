// sprites.js
// Pixel art for the game, drawn in code (no image files to upload).
//
// WHAT IS HERE
//   Sprites   16x16 (the village is 20x16): the four unit types, the army token
//             of the overworld, the raiders' token, the village.
//   Recolor   The clothing of each sprite uses three "team" letters (A = main
//             colour, a = shade, B = highlight) that are filled in with the
//             owner's colour, so one picture serves every player.
//   Raiders   The enemy (the "ai" owner, see config) uses the same unit
//             sprites with a dark gear palette ("raider" skin).
//   Ground    Two sets of ground tiles made by a small deterministic generator:
//             "grass" for the world map and "field" (trodden earth) for the
//             battle grid. No two neighbours repeat in a pattern, and tiles
//             never have features on their edge, so they join seamlessly.
//
// HOW THE SCREENS USE IT
//   drawSprite(ctx, name, team, skin, cx, cy, size) draws a sprite centred on
//   (cx, cy) about `size` pixels wide, in whole-number steps so the pixels stay
//   sharp. It returns false when it could not draw (no canvas available, or
//   `size` is too small to be readable), and the screens then draw the plain
//   shapes they used before. So nothing here can stop the game from running.
//
// TO CHANGE A PICTURE: edit its rows below. One character per pixel, "." is
// transparent, letters are colours from PALETTE. The self test checks that every
// row has the right width and every letter exists.

export const SPRITE_SIZE = 16;

// Colours. Team letters (A, a, B) are NOT here: they come from the owner.
export const PALETTE = {
  o: "#14131c", // outline
  k: "#0b0a10", // eyes, soles
  x: "#ffffff", // white (arrow feathers, teeth)
  s: "#f2c9a0", // skin
  S: "#c98e6a", // skin shade
  m: "#9eabb8", // steel
  M: "#dfe6ed", // bright steel
  n: "#5f6b78", // dark steel
  l: "#8c5a34", // leather
  L: "#58371f", // dark leather
  w: "#b07a3e", // wood
  W: "#6f4a25", // dark wood
  c: "#ebdfc2", // plaster
  C: "#b9aa88", // plaster shade
  g: "#f6c744", // gold
  G: "#b48c2a", // gold shade
  r: "#d64541", // red
  R: "#8e2a2a", // dark red
  f: "#8d949c", // fur
  F: "#555c66", // dark fur
  y: "#c3c9d0", // light fur
  z: "#ffd23f", // yellow eyes
  q: "#d9627a", // tongue
  U: "#3c7733", // grass
  Y: "#d4b45c", // thatch
  N: "#a8883e", // dark thatch
  e: "#ffd98a", // lit window
  K: "#2d3340", // cloth (raider cloak)
  J: "#454d60", // cloth highlight
};

// The enemy's gear replaces some of the colours above.
export const RAIDER_PALETTE = { m: "#4a4e57", M: "#7c828d", n: "#2c2f36", l: "#3a3a40", L: "#222226", s: "#c9a483", S: "#9c7655", K: "#1a1a22", J: "#2c2c38" };

const DATA = {
  swordsman: [
    "......oooo..oMo.",
    ".....oBBBBo.oMo.",
    "....oAAAAAAooMno",
    "....omMMMmmooMno",
    "....ommmmmmooMno",
    "....onkssknooMno",
    "....onssssnooMno",
    ".ooomsSSSSsmoMno",
    "ommmmAAAAAAmAMno",
    "omBBmAAAAAAmAggg",
    "omgBmLLggLLoAsoo",
    "omBBmaaaaaaooLo.",
    "ommmmnnoonnooGo.",
    ".oooonnoonno.o..",
    "...oLLLooLLLo...",
    "....ooo..ooo....",
  ],
  spearman: [
    "............oMo.",
    ".....oooooo.oMno",
    "....oLLLLLLooMno",
    "....ollllllommmo",
    "....olksskloowAA",
    "....ossssssoowAA",
    "....osSSSSsoowWa",
    ".oooAAAAAAAoowWo",
    "oWwWAllLllAAAwWo",
    "owAwAllLllAAswWo",
    "owAwAllLllAoswWo",
    "oWwWaaaaaaaoowWo",
    ".ooooLLoLLo.owWo",
    "....oLLoLLo.owWo",
    "...okkkokkkoowWo",
    "....ooo.ooo..oo.",
  ],
  archer: [
    "......oooo......",
    "...o.oAAAAo.....",
    "..owoABBBBAo....",
    ".owoyAAAAAAoo...",
    ".owoyAksskArro..",
    "owooyAssssAxxo..",
    "owooyaSSSSaLLo..",
    "owoosaAAAAallo..",
    "owooAaAAAAallo..",
    "owoosaAAAAallo..",
    "owooyaLggLallo..",
    ".owoyaaaaaallo..",
    ".owoyLLoLLooo...",
    "..owoLLoLLo.....",
    "...okkkokkko....",
    "....ooo.ooo.....",
  ],
  wolf_pack: [
    "................",
    ".......o.o......",
    "o.....oFoFo.....",
    "Fo....oFFFFo....",
    "FooooooFFFzFo...",
    "FFFFFFFFFFFFo...",
    "fFFFFFFFoffffo..",
    "ffFFFFFFoffzfoo.",
    "ffFFFFFFFfffffko",
    "oofffffffAAffffo",
    ".ofyyyyyyyfoFxxo",
    "..oFofooFofooqo.",
    "..oFofooFofo.o..",
    "..oFofooFofo....",
    "..oFFffoFFffo...",
    "...oooo.oooo....",
  ],
  army: [
    "......oWBBBBBo..",
    ".o....oWAggAaoo.",
    "oMo...oWAgAAAoMo",
    "owo...oWaaaaaowo",
    "owo...oWoooooowo",
    "owo..ooWooo..owo",
    "owo.oMMMMMMo.owo",
    "owooommmmmmooowo",
    "MMMMoskssksoMMMM",
    "skskosSSSSsoksks",
    "ssssBBBBBBBBssss",
    "AAAAAAAggAAAAAAA",
    "AAAAAAAAAAAAAAAA",
    "aaaaaaaaaaaaaaaa",
    "ooookkkookkkoooo",
    "....ooo..ooo....",
  ],
  raiders: [
    ".oWoooo....oo...",
    ".oWKcKKo..oncoo.",
    ".oWKrcKoooocnono",
    ".oWKRrnmmmnnMWno",
    ".oWKrRnnnnnnMWno",
    ".oWKKKsrsrsnnWno",
    ".oWKKKssRssnoWno",
    ".oWKoJsSSSsJoWo.",
    ".oWoKKAKKKKKKWo.",
    ".oWooKAKKKKKKWo.",
    ".oWooLALLLLLsWo.",
    ".oWooKAKKKKKoWo.",
    ".oWo.oLLoLLooWo.",
    ".oWo.oLLoLLooWo.",
    ".oWookkkokkkoWo.",
    "..o..ooo.ooo.o..",
  ],
  village: [
    "....oWAAAo..........",
    "....oWAAao..........",
    "....oWooo...........",
    "....oWoo............",
    "....oYYYo...........",
    "...oNNNNNo.....oo...",
    "..oYYYYYYYo...oBBo..",
    ".oNNNNNNNNNo.oAAAAo.",
    "oYYYYYYYYYYYoAAAAAAo",
    "NNNNNNNNNNNNaaaaaaaa",
    "ooCWWcLLcecooCCCCCCo",
    ".oCWWcLLcecooCCLLCeo",
    ".oCcccLgcccooCCLLCCo",
    "ooCCCCLLCCCooccLLcco",
    "UUUUUUUUUUUUUUUUUUUU",
    "oUoooooooooUoooooooU",
  ],
};

// ---------------------------------------------------------------
// Canvas access (safe when there is none)
// ---------------------------------------------------------------

let canvasFactory = null; // tests can replace it with setCanvasFactory

function newCanvas(w, h) {
  if (canvasFactory) return canvasFactory(w, h);
  try {
    if (typeof document !== "undefined" && document.createElement) {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      return c;
    }
    if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  } catch (e) {
    /* no canvas here */
  }
  return null;
}

export function setCanvasFactory(fn) {
  canvasFactory = fn;
  cache.clear();
}

const cache = new Map();

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const toHex = (a) => "#" + a.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
export const shade = (h, f) => toHex(hex(h).map((v) => v * f));
export const tint = (h, f) => toHex(hex(h).map((v) => v + (255 - v) * f));

// "#rrggbb" and an opacity as "rgba(...)".
export function withAlpha(h, a) {
  const [r, g, b] = /^#[0-9a-fA-F]{6}$/.test(h || "") ? hex(h) : [122, 135, 148];
  return `rgba(${r},${g},${b},${a})`;
}

function paletteFor(team, skin) {
  const t = /^#[0-9a-fA-F]{6}$/.test(team || "") ? team : "#7a8794";
  return { ...PALETTE, ...(skin === "raider" ? RAIDER_PALETTE : {}), A: t, a: shade(t, 0.62), B: tint(t, 0.38) };
}

export function hasSprite(name) {
  return Object.prototype.hasOwnProperty.call(DATA, name);
}

export function spriteSize(name) {
  const rows = DATA[name];
  return rows ? { w: rows[0].length, h: rows.length } : null;
}

// The picture of a sprite in one team's colour (cached), or null.
export function spriteCanvas(name, team = null, skin = "normal") {
  const rows = DATA[name];
  if (!rows) return null;
  const key = `${name}|${team}|${skin}`;
  if (cache.has(key)) return cache.get(key);
  const w = rows[0].length;
  const h = rows.length;
  const cv = newCanvas(w, h);
  const ctx = cv && cv.getContext ? cv.getContext("2d") : null;
  if (!ctx) {
    cache.set(key, null);
    return null;
  }
  const pal = paletteFor(team, skin);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const ch = rows[y][x];
      if (ch === ".") continue;
      ctx.fillStyle = pal[ch] || "#ff00ff";
      ctx.fillRect(x, y, 1, 1);
    }
  }
  cache.set(key, cv);
  return cv;
}

// Draws a sprite centred on (cx, cy), about `size` pixels wide, in whole-number
// steps. Returns the box it covered { x, y, w, h }, or null if nothing was drawn
// (then the caller draws its plain shape). minSize: below this width the sprite
// would be a smudge, so it is not used.
export function drawSprite(ctx, name, team, skin, cx, cy, size, minSize = 14) {
  if (!hasSprite(name) || !(size >= minSize)) return null;
  const cv = spriteCanvas(name, team, skin);
  if (!cv) return null;
  const { w, h } = spriteSize(name);
  const scale = Math.max(1, Math.round(size / SPRITE_SIZE));
  const dw = w * scale;
  const dh = h * scale;
  const dx = Math.round(cx - dw / 2);
  const dy = Math.round(cy - dh / 2);
  const prev = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(cv, dx, dy, dw, dh);
  ctx.imageSmoothingEnabled = prev === undefined ? true : prev;
  return { x: dx, y: dy, w: dw, h: dh };
}

// ---------------------------------------------------------------
// Ground
// ---------------------------------------------------------------

export const GROUND_VARIANTS = 12;
const TILE = 16;

const GROUND = {
  // The world map: meadow.
  grass: { base: "#4c8c3e", dark: "#437d37", light: "#5b9c49", patch: "#56953f", stone: "#9aa0a6", stoneDark: "#6d737a", flowers: ["#f3d84a", "#ffffff", "#e58bb5"], tuft: "#2f6a2c" },
  // The battle grid: trodden earth with scrub.
  field: { base: "#7e8a4e", dark: "#6e7a42", light: "#8e9b5c", patch: "#9a8a58", stone: "#b0ae9f", stoneDark: "#7f7d70", flowers: ["#c9b66a"], tuft: "#566334" },
};

// Same input, same number, on every device.
function hash(a, b, c) {
  let h = (Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1274126177)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

// Which of the tile variants goes at column i, row j.
// Three tiles in four are plain meadow (variants 0 to 5); one in four carries a
// small decoration (variants 6 to 11), so the ground stays calm.
export function groundVariant(i, j, seed = 0) {
  const r = hash(i, j, 977 + seed) % 24;
  return r < 18 ? r % 6 : 6 + (r - 18);
}

// The 16x16 colours of one tile, as rows of "#rrggbb" (pure).
export function groundPixels(set, variant) {
  const g = GROUND[set];
  if (!g) return null;
  const px = Array.from({ length: TILE }, () => Array(TILE).fill(g.base));
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      const r = hash(x, y, variant * 31 + (set === "grass" ? 1 : 2)) % 100;
      px[y][x] = r < 13 ? g.dark : r < 23 ? g.light : r < 29 ? g.patch : g.base;
    }
  }
  // Decoration stays 2 pixels away from the edge, so tiles join seamlessly.
  const at = (n) => 2 + (hash(variant, n, 7) % (TILE - 5));
  const put = (x, y, c) => {
    if (x >= 2 && y >= 2 && x < TILE - 2 && y < TILE - 2) px[y][x] = c;
  };
  if (variant >= 6 && variant <= 7) {
    const x = at(1), y = at(2);
    put(x, y, g.light); put(x - 1, y + 1, g.tuft); put(x, y + 1, g.tuft); put(x + 1, y + 1, g.tuft);
    const x2 = at(3), y2 = at(4);
    put(x2, y2, g.light); put(x2, y2 + 1, g.tuft);
  } else if (variant === 8) {
    for (let n = 0; n < 3; n++) {
      const x = at(10 + n), y = at(20 + n);
      put(x, y, g.flowers[hash(variant, n, 3) % g.flowers.length]);
      put(x, y + 1, g.tuft);
    }
  } else if (variant === 9) {
    const x = at(1), y = at(2);
    put(x, y, g.stone); put(x + 1, y, g.stone); put(x, y + 1, g.stoneDark); put(x + 1, y + 1, g.stoneDark);
    const x2 = at(5), y2 = at(6);
    put(x2, y2, g.stone); put(x2, y2 + 1, g.stoneDark);
  } else if (variant === 10) {
    const x = at(1), y = at(2);
    put(x, y, g.light); put(x, y + 1, g.tuft); put(x - 1, y + 2, g.tuft); put(x + 1, y + 2, g.tuft); put(x, y + 2, g.light);
  } else if (variant === 11) {
    const x = at(1), y = at(2);
    put(x, y, g.light); put(x + 1, y, g.light); put(x, y + 1, g.light); put(x + 1, y + 1, g.tuft);
  }
  return px;
}

// One ground tile as a picture (cached), or null.
export function groundCanvas(set, variant) {
  const key = `ground|${set}|${variant}`;
  if (cache.has(key)) return cache.get(key);
  const px = groundPixels(set, variant);
  const cv = px ? newCanvas(TILE, TILE) : null;
  const ctx = cv && cv.getContext ? cv.getContext("2d") : null;
  if (!ctx) {
    cache.set(key, null);
    return null;
  }
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      ctx.fillStyle = px[y][x];
      ctx.fillRect(x, y, 1, 1);
    }
  }
  cache.set(key, cv);
  return cv;
}

// Draws ground over the rectangle (x, y, w, h) made of columns x cols, rows x
// rows tiles starting at world column i0 / row j0. Returns false if the tiles
// cannot be drawn (the caller then fills a flat colour).
export function drawGround(ctx, set, x, y, tileW, tileH, i0, j0, cols, rows, seed = 0) {
  if (!groundCanvas(set, 0)) return false;
  const prev = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = false;
  for (let j = 0; j < rows; j++) {
    const y0 = Math.round(y + j * tileH);
    const y1 = Math.round(y + (j + 1) * tileH);
    for (let i = 0; i < cols; i++) {
      const x0 = Math.round(x + i * tileW);
      const x1 = Math.round(x + (i + 1) * tileW);
      const cv = groundCanvas(set, groundVariant(i0 + i, j0 + j, seed));
      ctx.drawImage(cv, x0, y0, x1 - x0, y1 - y0);
    }
  }
  ctx.imageSmoothingEnabled = prev === undefined ? true : prev;
  return true;
}

// ---------------------------------------------------------------
// Self test
// ---------------------------------------------------------------

export function spritesSelfTest() {
  const eq = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`spritesSelfTest "${label}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  };
  const letters = new Set([...Object.keys(PALETTE), "A", "a", "B", "."]);

  // Every picture is a clean rectangle of known letters.
  for (const [name, rows] of Object.entries(DATA)) {
    const w = name === "village" ? 20 : 16;
    eq(rows.length, 16, `${name} has 16 rows`);
    eq(rows.filter((r) => r.length !== w).map((r) => r.length), [], `${name}: every row is ${w} wide`);
    const bad = [...new Set(rows.join("").split("").filter((c) => !letters.has(c)))];
    eq(bad, [], `${name}: only known colour letters`);
    eq(rows.join("").split("").filter((c) => c !== ".").length > 60, true, `${name} is not empty`);
    eq(rows[0][0] === "." || rows[0].includes("o"), true, `${name}: starts inside the frame`);
  }
  // Each sprite has team-coloured parts (that is how owners are told apart).
  for (const name of Object.keys(DATA)) {
    eq(DATA[name].join("").split("").some((c) => c === "A" || c === "a" || c === "B"), true, `${name} shows the team colour`);
  }
  // Every sprite has an outline around it (no coloured pixel touches the frame
  // without one being next to it): the outermost pixels of the sprite are outline.
  for (const [name, rows] of Object.entries(DATA)) {
    const w = rows[0].length;
    let loose = 0;
    for (let y = 0; y < rows.length; y++) for (let x = 0; x < w; x++) {
      const c = rows[y][x];
      if (c === "." || c === "o") continue;
      const outer = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => rows[y + dy]?.[x + dx] === ".");
      if (outer) loose++;
    }
    eq(loose === 0, true, `${name}: its edge is outlined (${loose} loose pixels)`);
  }
  eq(spriteSize("village"), { w: 20, h: 16 }, "the village is wider");
  eq([hasSprite("archer"), hasSprite("dragon")], [true, false], "known and unknown sprites");

  // Colours
  eq(shade("#808080", 0.5), "#404040", "shade darkens");
  eq(tint("#000000", 0.5), "#808080", "tint lightens");
  eq(withAlpha("#ff8000", 0.5), "rgba(255,128,0,0.5)", "withAlpha");
  eq(withAlpha("red", 0.5), "rgba(122,135,148,0.5)", "withAlpha falls back to grey for a colour it cannot read");
  const pal = paletteFor("#4f8ff7", "normal");
  eq([pal.A, pal.a === pal.A, pal.B === pal.A], ["#4f8ff7", false, false], "team colours");
  eq(paletteFor("nonsense", "normal").A, "#7a8794", "a bad team colour falls back to grey");
  eq(paletteFor("#ff0000", "raider").m, RAIDER_PALETTE.m, "the raider skin swaps the gear");

  // Ground: deterministic, seamless, varied.
  eq(groundVariant(5, 9), groundVariant(5, 9), "the same tile gets the same variant");
  const seen = new Set();
  for (let j = 0; j < 40; j++) for (let i = 0; i < 40; i++) seen.add(groundVariant(i, j));
  eq(seen.size, GROUND_VARIANTS, "every variant is used on a big map");
  for (const set of Object.keys(GROUND)) {
    for (let v = 0; v < GROUND_VARIANTS; v++) {
      const px = groundPixels(set, v);
      eq([px.length, px.every((r) => r.length === TILE)], [TILE, true], `${set} ${v} is 16x16`);
      eq(JSON.stringify(px), JSON.stringify(groundPixels(set, v)), `${set} ${v} is deterministic`);
      eq(px.flat().every((c) => /^#[0-9a-f]{6}$/.test(c)), true, `${set} ${v} has valid colours`);
    }
    const flat = (v) => groundPixels(set, v).flat().join();
    eq(new Set(Array.from({ length: GROUND_VARIANTS }, (_, v) => flat(v))).size, GROUND_VARIANTS, `${set}: all variants differ`);
    // Decoration never touches the edge (two outer pixels are plain noise only).
    const base = new Set(Object.values(GROUND[set]).filter((c) => typeof c === "string"));
    const edgeDecor = [];
    for (let v = 6; v < GROUND_VARIANTS; v++) {
      const px = groundPixels(set, v);
      for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
        if (x < 2 || y < 2 || x >= TILE - 2 || y >= TILE - 2) {
          const c = px[y][x];
          if ([GROUND[set].stone, GROUND[set].stoneDark, GROUND[set].tuft, ...GROUND[set].flowers].includes(c)) edgeDecor.push([v, x, y]);
        }
      }
    }
    eq(edgeDecor, [], `${set}: decorations stay off the tile edge`);
    eq(base.size > 3, true, `${set} has a palette`);
  }
  eq(groundPixels("lava", 0), null, "unknown ground set");

  // Without a canvas, nothing is drawn and nothing breaks.
  setCanvasFactory(() => null);
  eq([spriteCanvas("archer", "#4f8ff7"), groundCanvas("grass", 0)], [null, null], "no canvas: no pictures");
  eq(drawSprite({}, "archer", "#4f8ff7", "normal", 10, 10, 40), null, "no canvas: drawSprite says it did not draw");
  eq(drawGround({}, "grass", 0, 0, 10, 10, 0, 0, 2, 2), false, "no canvas: drawGround says it did not draw");

  // With a recording canvas.
  const log = [];
  const rec = () => ({
    getContext: () => ({
      set fillStyle(v) {
        this._f = v;
      },
      fillRect(x, y, w, h) {
        log.push(["px", x, y, this._f]);
      },
    }),
  });
  setCanvasFactory(() => rec());
  const out = [];
  const target = {
    imageSmoothingEnabled: true,
    drawImage(img, x, y, w, h) {
      out.push([x, y, w, h, this.imageSmoothingEnabled]);
    },
  };
  eq(drawSprite(target, "archer", "#4f8ff7", "normal", 100, 100, 10), null, "too small: not drawn (the caller draws a shape)");
  const box = drawSprite(target, "archer", "#4f8ff7", "normal", 100, 100, 48);
  eq([box.w, box.h, box.x, box.y], [48, 48, 76, 76], "48 px = 3x, centred");
  eq(out[0], [76, 76, 48, 48, false], "drawn with smoothing off");
  eq(target.imageSmoothingEnabled, true, "and smoothing is restored");
  eq(log.filter((p) => p[3] === "#4f8ff7").length > 0, true, "the team colour was painted");
  const before = log.length;
  drawSprite(target, "archer", "#4f8ff7", "normal", 0, 0, 48);
  eq(log.length, before, "the picture is cached");
  drawSprite(target, "archer", "#ef5b5b", "normal", 0, 0, 48);
  eq(log.length > before, true, "another team gets its own picture");
  const village = drawSprite(target, "village", "#ef5b5b", "normal", 0, 0, 48);
  eq([village.w, village.h], [60, 48], "the village keeps its proportions");
  out.length = 0;
  eq(drawGround(target, "grass", 0, 0, 20, 20, 3, 4, 3, 2), true, "ground is drawn");
  eq(out.length, 6, "one tile per cell");
  eq([out[0][0], out[1][0], out[2][0], out[2][2]], [0, 20, 40, 20], "tiles join without gaps");
  setCanvasFactory(null);
  return true;
}

export default { SPRITE_SIZE, PALETTE, RAIDER_PALETTE, drawSprite, drawGround, groundVariant, groundPixels, hasSprite, spriteSize, spritesSelfTest };
