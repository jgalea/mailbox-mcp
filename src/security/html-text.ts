// Converts an HTML email body to the text a human would actually see in a mail
// client. Anything the client would not render (hidden elements, comments,
// scripts, styles, template/noscript) is dropped and counted, so the caller
// can warn that hidden text was removed.

export interface VisibleText {
  text: string;
  hiddenChars: number;
  /** Characters kept in the text that some mail clients may hide. */
  doubtfulChars: number;
}

const words = (list: string) => list.split(" ");

const VOID_ELEMENTS = new Set(words("br hr img input meta link area base col embed source track wbr"));
const DROP_WITH_CONTENT = new Set(words("script style title iframe noscript noembed noframes"));
const COUNTED_WHEN_DROPPED = new Set(words("noscript noembed noframes"));
const LITERAL_TEXT = new Set(words("textarea xmp"));
const NEVER_RENDERED = new Set(words("template svg object datalist"));
// Before any other content these belong to the head, so they are not siblings of what follows.
const METADATA = new Set(words("base link meta noscript script style template title"));
const BLOCK_ELEMENTS = new Set(words(
  "p div br tr li h1 h2 h3 h4 h5 h6 table blockquote hr ul ol pre section article header footer center dd dt address " +
  "aside details dir dl fieldset figcaption figure form main menu nav summary",
));
const CELL_ELEMENTS = new Set(["td", "th"]);
const HEADINGS = new Set(words("h1 h2 h3 h4 h5 h6"));
const FORMATTING = new Set(words("a b big code em font i nobr s small strike strong tt u"));
const TABLE_PARTS = new Set(words("table tbody thead tfoot tr"));
const BGCOLOR_ELEMENTS = new Set(words("body table tbody thead tfoot tr td th marquee"));

// Element groups the HTML parsing rules use to decide which open element an
// end tag closes.
const SCOPE = "applet caption html table td th marquee object template select";
const SPECIAL = new Set([
  ...BLOCK_ELEMENTS,
  ...words(SCOPE),
  ...words("area base body button col colgroup embed frame frameset head hgroup iframe img input link meta param search source style tbody textarea tfoot thead title track wbr"),
]);
const GROUPS: Array<[string, Set<string>]> = Object.entries({
  "@scope": SCOPE,
  "@button": SCOPE + " button",
  "@list": SCOPE + " ol ul",
  "@marker": "applet caption td th marquee object template",
  "@cell": "td th",
  "@cellOrCaption": "td th caption template",
  "@tableRoot": "table template",
  "@sectionRoot": "table tbody thead tfoot template",
  "@rowRoot": "table tbody thead tfoot tr template",
  "@heading": "h1 h2 h3 h4 h5 h6",
  "@special": [...SPECIAL].join(" "),
  "@term": "dd dt",
  "@listStop": [...SPECIAL].filter((tag) => !/^(?:address|div|p)$/.test(tag)).join(" "),
}).map(([key, tags]) => [key, new Set(words(tags))]);

/** Browsers do not open formatting elements again before these. */
const OUTSIDE_FORMATTING = new Set([...SPECIAL].filter((tag) => !/^(?:applet|br|button|img|input|marquee|object|select)$/.test(tag)));
const MARKERS = new Set(words("applet caption td th marquee object template"));

/** Red, green, blue and alpha. */
type Paint = [number, number, number, number];

const NAMED_COLORS = new Map<string, string>();
const COLOR_TABLE = words(
  "aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 blanchedalmond ffebcd " +
  "blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed " +
  "cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 " +
  "darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f " +
  "darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff " +
  "dimgray 696969 dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc " +
  "ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c " +
  "indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 " +
  "lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a " +
  "lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 " +
  "limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db " +
  "mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 midnightblue 191970 " +
  "mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 " +
  "orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 " +
  "peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 " +
  "saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd " +
  "slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 " +
  "violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32" +
  // System colours: Word writes color:windowtext on most runs.
  " window ffffff canvas ffffff field ffffff windowtext 000000 canvastext 000000 fieldtext 000000 buttontext 000000",
);
for (let i = 0; i < COLOR_TABLE.length; i += 2) NAMED_COLORS.set(COLOR_TABLE[i], COLOR_TABLE[i + 1]);

const WHITE: Paint = [255, 255, 255, 1];
const BLACK: Paint = [0, 0, 0, 1];
const TRANSPARENT: Paint = [0, 0, 0, 0];
const LINK_BLUE: Paint = [0, 0, 238, 1];
const VISIBLE_ALPHA = 0.05;

function hexColor(digits: string): Paint | undefined {
  const h = digits.length <= 4 ? digits.replace(/./g, "$&$&") : digits;
  if (h.length !== 6 && h.length !== 8) return undefined;
  const [r, g, b, a = 255] = h.match(/../g)!.map((pair) => parseInt(pair, 16));
  return [r, g, b, a / 255];
}

function hueColor(kind: string, parts: string[]): Paint | null | undefined {
  const [hue, ...rest] = parts;
  const turn = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(deg|grad|rad|turn)?$/.exec(hue === "none" ? "0" : hue ?? "");
  const h = Number(turn?.[1]) * { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 }[turn?.[2] ?? "deg"]!;
  const [x, y, a = 1] = rest.map((p, i) => {
    const n = p === "none" ? 0 : /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?$/.test(p) ? parseFloat(p) : NaN;
    return Math.min(1, Math.max(0, i === 2 && !p.endsWith("%") ? n : n / 100));
  });
  if (rest.length < 2 || rest.length > 3 || [h, x, y, a].some(Number.isNaN)) return hue === "from" ? null : undefined;
  // Clients disagree on angles this large.
  if (Math.abs(h) > 1e5) return null;
  const [s, l] = kind === "hsl" ? [x, y] : [1, 0.5];
  const channel = (n: number) => {
    const k = (((n + h / 30) % 12) + 12) % 12;
    const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return 255 * (kind === "hsl" ? c : x + y >= 1 ? x / (x + y) : c * (1 - x - y) + x);
  };
  return [channel(0), channel(8), channel(4), a];
}

/** null is a valid colour we cannot work out; undefined is an invalid one, which a client ignores. */
const RGB_ARGUMENTS = (() => {
  const word = String.raw`(?:[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?)`;
  return new RegExp(`^ ?${word}(?: ?, ?${word}){2,3} ?$|^ ?(?:${word}|none)(?: (?:${word}|none)){2}(?: ?/ ?(?:${word}|none))? ?$`);
})();

function parseColor(v: string): Paint | null | undefined {
  if (v === "transparent") return TRANSPARENT;
  const hex = NAMED_COLORS.get(v) ?? /^#([0-9a-f]{3,8})$/.exec(v)?.[1];
  if (hex) return hexColor(hex);
  const fn = /^rgba?\(([^()]*)\)?$/.exec(v);
  if (fn) {
    if (!RGB_ARGUMENTS.test(fn[1])) return null;
    // Only the form without commas can mix numbers and percentages.
    if (fn[1].includes(",") && new Set(fn[1].split(",").slice(0, 3).map((part) => part.includes("%"))).size > 1) return null;
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean);
    const n = parts.map((p) => (p === "none" ? 0 : parseLength(p)?.n ?? NaN));
    if (parts.length < 3 || parts.length > 4 || n.some(Number.isNaN)) return undefined;
    const [r, g, b] = n.map((x, i) => Math.min(255, Math.max(0, parts[i].endsWith("%") ? x * 2.55 : x)));
    return [r, g, b, parts.length < 4 ? 1 : n[3] / (parts[3].endsWith("%") ? 100 : 1)];
  }
  const hue = /^(hsl|hwb)a?\(([^()]*)\)?$/.exec(v);
  // With commas, only hsl() is valid, and only with percentages.
  if (hue?.[2].includes(",") && (hue[1] === "hwb" || !/^[^,/]+,[^,/]+% ?,[^,/]+% ?(?:,[^,/]+)?$/.test(hue[2]))) return null;
  if (hue) return hueColor(hue[1], hue[2].split(/[\s,/]+/).filter(Boolean));
  if (!/^(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color|color-mix|light-dark|var)\(/.test(v)) return undefined;
  return /\/ ?(?:0|0?\.0+|0\.)%? ?\)$/.test(v) ? TRANSPARENT : null;
}

/** The bgcolor, color and text attributes: the hash is optional, and any other text is still some colour. */
function parseLegacyColor(raw: string | undefined): Paint | null | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v || v === "transparent") return undefined;
  return hexColor(NAMED_COLORS.get(v) ?? /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v)?.[1] ?? "") ?? null;
}

/** The colour seen when paint covers base; undefined when base is unknown and shows through. */
function over(paint: Paint, base: Paint | undefined): Paint | undefined {
  const alpha = paint[3];
  if (!base) return alpha >= 1 - VISIBLE_ALPHA ? paint : undefined;
  const mix = (i: number) => paint[i] * alpha + base[i] * (1 - alpha);
  return [mix(0), mix(1), mix(2), 1];
}

function sameColor(a: Paint, b: Paint): boolean {
  return [0, 1, 2].every((i) => Math.abs(a[i] - b[i]) <= 24);
}

/** Index of the last character of the string, url() or escape starting at i, or i itself if none does. */
function skipCssToken(css: string, i: number): number {
  const ch = css[i];
  if (ch === "\\") return i + 1;
  if (ch === '"' || ch === "'") {
    let j = i + 1;
    while (j < css.length && css[j] !== ch && !/[\n\r\f]/.test(css[j])) j += css[j] === "\\" ? 2 : 1;
    return j;
  }
  if (ch === "(" && css.slice(Math.max(0, i - 3), i).toLowerCase() === "url") {
    let j = i + 1;
    while (/\s/.test(css[j] ?? "")) j++;
    if (css[j] === '"' || css[j] === "'") return i;
    const end = css.indexOf(")", j);
    return end < 0 ? css.length : end;
  }
  return i;
}

function stripCssComments(css: string): string {
  if (!css.includes("/*")) return css;
  const kept: string[] = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === "/" && css[i + 1] === "*") {
      kept.push(css.slice(start, i));
      const end = css.indexOf("*/", i + 2);
      start = end < 0 ? css.length : end + 2;
      i = start - 1;
    } else {
      i = skipCssToken(css, i);
    }
  }
  kept.push(css.slice(start));
  return kept.join(" ");
}

/** Index of the first of the stop characters outside strings and brackets, or the end of the text. */
function findTopLevel(css: string, from: number, stops: string): number {
  let depth = 0;
  for (let i = from; i < css.length; i++) {
    const ch = css[i];
    if (depth === 0 && stops.includes(ch)) return i;
    const end = skipCssToken(css, i);
    if (end > i) i = end;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (depth > 0 && (ch === ")" || ch === "]" || ch === "}")) depth--;
  }
  return css.length;
}

const CSS_SPACE = /[ \t\n\r\f]/;
const CSS_SPACES = /[ \t\n\r\f]+/g;

function splitTopLevel(css: string, separator: string, keepEmpty = false): string[] {
  const parts: string[] = [];
  let start = 0;
  while (start <= css.length) {
    const end = findTopLevel(css, start, separator);
    parts.push(trimCss(css.slice(start, end)));
    start = end + 1;
  }
  return keepEmpty ? parts : parts.filter(Boolean);
}

/** Without the white space of CSS. Any other, such as a no-break space, is part of a word. */
function trimCss(css: string): string {
  let [start, end] = [0, css.length];
  while (start < end && CSS_SPACE.test(css[start])) start++;
  while (end > start && CSS_SPACE.test(css[end - 1])) end--;
  return css.slice(start, end);
}

function unescapeCss(text: string): string {
  return text.replace(/\\(?:([0-9a-f]{1,6})\s?|([\s\S]))/gi, (_, code: string | undefined, ch: string) => (code ? fromCodePoint(parseInt(code, 16)) : ch));
}

/** Works out a calculation for a font size, a root font size and the size that percentages are of. */
type Calc = (em: number, rem: number, full: number) => number;
type Span = [low: number, high: number];
/** The same for every size percentages may be of and every screen in a span. */
type SpanCalc = (em: number, rem: number, full: Span, screen: Span) => Span;
type Length = {
  n: number;
  unit: string;
  calc?: Calc;
  span?: SpanCalc;
  /** Without a unit, which only some documents may leave out. In the others a client ignores it. */
  loose?: boolean;
};
/** What a calculation gives. A percentage can be added to a length, and a plain number to neither. */
type Kind = "number" | "length" | "percentage" | "mixed";
type Term = { calc: Calc; span: SpanCalc; kind: Kind };

// Mail is judged on a desktop screen in these sizes, in light colours.
const SCREEN = { width: [801, 2560], height: [500, 1600] };
const PX_PER_UNIT: Record<string, number> = { "": 1, px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 37.8, mm: 3.78, q: 0.945, vw: 10, vh: 10, vmin: 10, vmax: 10 };
const EM_PER_UNIT: Record<string, number> = { em: 1, "%": 0.01, ex: 0.5, ch: 0.5 };

function parseNumeric(v: string): (Length & { kind: Kind }) | undefined {
  const m = /^(calc\( ?)?([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)(?: ?\))?$/.exec(v);
  if (!m || (!m[1] && v.endsWith(")"))) {
    const term = MATH.test(v) ? parseMath(v) : undefined;
    return term && { n: finite(term.calc(16, 16, 600)), unit: "calc", ...term };
  }
  const [, calculated, number, unit] = m;
  if (!(unit === "rem" || Object.hasOwn(PX_PER_UNIT, unit) || Object.hasOwn(EM_PER_UNIT, unit))) return undefined;
  const n = finite(Number(number));
  if (calculated && !unit) return { n, unit: "calc", calc: () => n, span: () => [n, n], kind: "number" };
  return { n, unit, kind: unit === "%" ? "percentage" : unit ? "length" : "number" };
}

/** A client takes a plain zero for a length, but not a calculation that gives a plain number. */
function parseLength(v: string): Length | undefined {
  const length = parseNumeric(v);
  return length?.calc && length.kind === "number" ? undefined : length;
}

/** A plain number or a percentage of one. */
function parseAmount(v: string): number | undefined {
  const amount = parseNumeric(v);
  return amount && (amount.kind === "number" || amount.kind === "percentage") ? toPx(amount, 0, 0, 1) : undefined;
}

/** Bounded, so that a zero multiple of it is still zero. */
function finite(n: number): number {
  return Math.max(-1e6, Math.min(1e6, n));
}

const MATH = /^(?:(?:-webkit-)?calc|min|max|clamp)\(/;
const MATH_TOKEN = /(?:[+-](?=[\d.]))?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[a-z%]*|(?:-webkit-)?[a-z]*\(|[-+*/,)]/g;

const MAX_MATH = 200;

function parseMath(v: string): Term | undefined {
  const tokens = (v.length <= MAX_MATH && v.match(MATH_TOKEN)) || [];
  if (tokens.join("") !== v.replace(/ /g, "")) return undefined;
  const invalid: Term = { calc: () => NaN, span: () => [NaN, NaN], kind: "number" };
  let at = 0;
  /** Of terms it grows with. */
  const combine = (terms: Term[], work: (...values: number[]) => number): Term => {
    const kinds = new Set(terms.map(({ kind }) => kind));
    if (kinds.size > 1 && kinds.has("number")) return invalid;
    return {
      calc: (...sizes) => work(...terms.map(({ calc }) => calc(...sizes))),
      span: (...sizes) => {
        const spans = terms.map(({ span }) => span(...sizes));
        return [work(...spans.map(([low]) => low)), work(...spans.map(([, high]) => high))];
      },
      kind: kinds.size === 1 ? terms[0].kind : "mixed",
    };
  };
  const negative = ({ calc, span, kind }: Term): Term => ({
    calc: (...sizes) => -calc(...sizes),
    span: (...sizes) => {
      const [low, high] = span(...sizes);
      return [-high, -low];
    },
    kind,
  });
  const sum = (): Term => {
    let left = product();
    while (tokens[at] === "+" || tokens[at] === "-") {
      const adds = tokens[at++] === "+";
      const next = product();
      left = combine([left, adds ? next : negative(next)], (a, b) => a + b);
    }
    return left;
  };
  const product = (): Term => {
    let left = value();
    while (tokens[at] === "*" || tokens[at] === "/") {
      const divides = tokens[at++] === "/";
      const [a, b] = [left, value()];
      if (b.kind !== "number" && (divides || a.kind !== "number")) left = invalid;
      else {
        const work = (x: number, y: number) => (divides ? x / y : x * y);
        left = {
          calc: (...sizes) => work(a.calc(...sizes), b.calc(...sizes)),
          span: (...sizes) => {
            const ends = a.span(...sizes).flatMap((x) => b.span(...sizes).map((y) => work(x, y)));
            return [Math.min(...ends), Math.max(...ends)];
          },
          kind: a.kind === "number" ? b.kind : a.kind,
        };
      }
    }
    return left;
  };
  const value = (): Term => {
    const token = tokens[at++] ?? "";
    if (!token.endsWith("(")) {
      const length = parseNumeric(token);
      return length ? { calc: (...sizes) => toPx(length, ...sizes), span: (...sizes) => toSpan(length, ...sizes), kind: length.kind } : invalid;
    }
    const args = [sum()];
    while (tokens[at] === ",") {
      at++;
      args.push(sum());
    }
    // A client closes what is still open at the end.
    if (at < tokens.length && tokens[at] !== ")") return invalid;
    at++;
    switch (token) {
      case "(":
      case "-webkit-calc(":
      case "calc(": return args.length === 1 ? args[0] : invalid;
      case "min(": return combine(args, Math.min);
      case "max(": return combine(args, Math.max);
      case "clamp(": return args.length === 3 ? combine(args, (least, size, most) => Math.max(least, Math.min(size, most))) : invalid;
      default: return invalid;
    }
  };
  const term = sum();
  return at < tokens.length || Number.isNaN(term.calc(16, 16, 600)) ? undefined : term;
}

function toPx({ n, unit, calc }: Length, em: number, rem: number, full = em): number {
  if (calc) return finite(calc(em, rem, full) || 0);
  if (unit === "rem") return n * rem;
  if (unit === "%") return (n * full) / 100;
  return n * (PX_PER_UNIT[unit] ?? EM_PER_UNIT[unit] * em);
}

/** In a calculation, what depends on the screen does so on all of them. */
function toSpan(length: Length, em: number, rem: number, full: Span, screen: Span): Span {
  if (length.span) return length.span(em, rem, full, screen);
  const of = /^v/.test(length.unit) ? screen : length.unit === "%" ? full : undefined;
  if (!of) return [toPx(length, em, rem), toPx(length, em, rem)];
  const [a, b] = of.map((size) => (length.n * size) / 100);
  return [Math.min(a, b), Math.max(a, b)];
}

const WIDTHS = [0, 300, 480, 768, 1000, 1200, 1400, 1600, 1800, 2000, 2400, 3000, 4000];
const SCREENS = WIDTHS.slice(1).map((width, i): Span => [WIDTHS[i], width]);
/** The least and most a calculation gives on any screen, without the narrowest for "least", and whether it can be wider than the screen. */
type Extremes = { low: number; least: number; high: number; far: boolean };
const knownExtremes = new WeakMap<Length, Map<string, Extremes>>();
/** Mail sets text in a few sizes. A calculation that meets more of them than this may give anything. */
const MAX_TEXT_SIZES = 50;
const ANYTHING: Extremes = { low: -1e6, least: -1e6, high: 1e6, far: true };

function extremes(length: Length, em: number, rem: number): Extremes {
  const known = knownExtremes.get(length) ?? new Map<string, Extremes>();
  knownExtremes.set(length, known);
  const sizes = em + " " + rem;
  if (known.has(sizes) || known.size >= MAX_TEXT_SIZES) return known.get(sizes) ?? ANYTHING;
  const spans = SCREENS.map((screen) => toSpan(length, em, rem, screen, [Math.max(300, screen[0]), screen[1]]).map((n) => finite(n || 0)) as Span);
  const lows = spans.map(([low]) => low);
  const found = {
    low: Math.min(...lows), least: Math.min(...lows.slice(1)), high: Math.max(...spans.map(([, high]) => high)),
    far: spans.some(([, high], i) => high >= Math.max(999, SCREENS[i][1])),
  };
  known.set(sizes, found);
  return found;
}

type BoxProp =
  | "height" | "maxHeight" | "minHeight" | "width" | "maxWidth" | "minWidth" | "left" | "top" | "right" | "bottom" | "textIndent"
  | "marginLeft" | "marginTop" | "marginRight" | "marginBottom" | "paddingLeft" | "paddingTop" | "paddingRight" | "paddingBottom"
  | MoveProp;
/** How far a transform moves an element, where percentages are of its own size. */
type MoveProp = "transformX" | "transformY" | "translateX" | "translateY";
const MOVES = ["transformX", "transformY", "translateX", "translateY"] as const;
const BOX_PROPS = new Map(words(
  "height max-height min-height width max-width min-width left top right bottom text-indent " +
  "margin-left margin-top margin-right margin-bottom padding-left padding-top padding-right padding-bottom",
).map((name) => [name, name.replace(/-(.)/, (_, ch: string) => ch.toUpperCase()) as BoxProp]));

const MARGINS = ["marginTop", "marginRight", "marginBottom", "marginLeft"] as const;
const OFFSETS = ["left", "top", "right", "bottom"] as const;

/** Each hides an element by itself, whatever the others say. */
const BLOCK_HIDERS = ["transformedAway", "movedAway", "contentHidden"] as const;

interface Props extends Record<BoxProp, Length | null>, Record<(typeof BLOCK_HIDERS)[number], boolean> {
  display: string;
  /** Hidden by something a later display or visibility declaration cannot undo. */
  gone: boolean;
  /** Hidden by a rule that may not apply. */
  doubtful: boolean;
  invisible: boolean | null;
  opacity: number;
  filterOpacity: number;
  /** How much smaller each of these draws the text. */
  scale: number;
  transformScale: number;
  zoom: number;
  fontSize: Length;
  lineHeight: Length | null;
  clipsOverflow: boolean;
  floats: boolean;
  position: string;
  clipRect: boolean;
  clipPath: boolean;
  color: Paint | null | "inherit";
  textFill: Paint | null | "inherit" | "currentcolor";
  /** Set by rules that may not apply. */
  doubtfulColors: Paint[];
  doubtfulInherit: boolean;
  doubtfulFills: Paint[];
  doubtfulBackgrounds: Paint[];
  doubtfulBox: Declared;
  /** Its lines may stand beside each other. */
  sideBySide: boolean;
  /** A rule that may not apply puts space on the right of the element, or below it. */
  mayPush: boolean;
  /** Perhaps coloured by a rule there was no budget left to check. */
  recolored: boolean;
  backgroundColor: Paint | null;
  /** An image or gradient, whose colours are unknown. */
  backgroundImage: boolean;
  clipsToText: boolean;
  preserve: boolean | null;
}

/** Winning declarations: rank orders them by importance, specificity and position. */
type Declared = { [K in keyof Props]?: { value: Props[K]; rank: number } };
type Setter = <K extends keyof Props>(prop: K, value: Props[K] | undefined) => void;

/** Whether what a length comes to depends on where the element is. */
function dependsOnPlace(prop: keyof Props, { n, unit, calc }: Length): boolean {
  return !!calc || (n !== 0 && (unit === "rem" || Object.hasOwn(EM_PER_UNIT, unit) || (prop === "lineHeight" && !unit)));
}

/** Whether a size or offset is one that may hide text. */
function couldShrink(prop: keyof Props, length: Length): boolean {
  if (dependsOnPlace(prop, length)) return true;
  const n = toPx(length, 16, 16, 600);
  return SIZE.test(prop) ? n <= NARROW : Math.abs(n) >= 400;
}

const SIZE = /^(?:min|max|width|height|padding|fontSize|lineHeight)/;

/** Sizes and margins count in a block, and flex and grid containers turn their children into blocks as well. */
function displayReach(display: string): number {
  return /(?:flex|grid|box)$/.test(display) ? 2 : /^(?:inline|contents|revert|table-(?!caption).*)$/.test(display) ? 0 : 1;
}

/** Of two boxes that may apply, takes from each what hides more. */
function worseBox(a: Declared, b: Declared): Declared {
  const box: Declared = { ...a, ...b };
  if (a.display && b.display && displayReach(a.display.value) > displayReach(b.display.value)) box.display = a.display;
  for (const prop of Object.keys(b) as Array<keyof Props>) {
    const [old, added] = [a[prop]?.value as Length | null | undefined, b[prop]!.value as Length | null];
    if (!old || typeof old !== "object" || !("unit" in old)) continue;
    // Which of these hides more cannot be told yet.
    if (added && (old.n !== added.n || old.unit !== added.unit || old.calc) && (dependsOnPlace(prop, old) || dependsOnPlace(prop, added))) box.doubtful = { value: true, rank: 0 };
    const [n, m] = [old, added ?? { n: Infinity, unit: "" }].map((length) => toPx(length, 16, 16, 600));
    if (SIZE.test(prop) ? n < m : !added || Math.abs(n) > Math.abs(m)) Object.assign(box, { [prop]: a[prop] });
  }
  return box;
}

function declare<K extends keyof Props>(into: Declared, prop: K, value: Props[K], rank: number): void {
  const current = into[prop];
  const wins = !current || rank >= current.rank;
  const [winner, loser] = wins ? [value, current?.value] : [current.value, value];
  if (loser && winner && (winner as Length).loose && couldShrink(prop, loser as Length)) mergeDeclared(into, { doubtfulBox: { value: { [prop]: { value: loser, rank: 0 } }, rank: 0 } });
  if (wins) into[prop] = { value, rank } as Declared[K];
}

/** Declares at one rank. Undefined stands for an invalid value, which a client ignores. */
function setter(into: Declared, rank: number): Setter {
  return (prop, value) => {
    if (prop === "doubtfulBox") mergeDeclared(into, { doubtfulBox: { value: value as Declared, rank } });
    else if (value !== undefined) declare(into, prop, value, rank);
  };
}

const MAX_DOUBTFUL_PAINTS = 8;

/** One more than the maximum at most, which stands for too many to check. */
function distinctPaints(a: Paint[] = [], b: Paint[] = []): Paint[] {
  return [...new Map([...a, ...b].map((paint) => [paint.join(), paint])).values()].slice(0, MAX_DOUBTFUL_PAINTS + 1);
}

function mergeDeclared(into: Declared, from: Declared, extraRank = 0): void {
  for (const prop of Object.keys(from) as Array<keyof Props>) {
    // Any combination of the rules that may not apply is possible, so none of them replaces another.
    if (prop === "doubtfulColors" || prop === "doubtfulFills" || prop === "doubtfulBackgrounds") {
      const paints = distinctPaints(into[prop]?.value, from[prop]!.value);
      into[prop] = { value: paints, rank: 0 };
      if (paints.length > MAX_DOUBTFUL_PAINTS) into.doubtful = { value: true, rank: 0 };
    } else if (prop === "doubtfulBox") {
      const box = worseBox(into[prop]?.value ?? {}, from[prop]!.value);
      // An absolute position can hide all that a relative one can, and more.
      if (into[prop]?.value.position && box.position?.value === "relative") box.position = into[prop]!.value.position;
      into[prop] = { value: box, rank: 0 };
    } else {
      declare(into, prop, from[prop]!.value, from[prop]!.rank + extraRank);
    }
  }
}

const DEFAULTING = new Set(words("inherit initial unset revert"));
const FONT_SIZES: Record<string, Length> = {
  smaller: { n: 0.83, unit: "em" }, larger: { n: 1.2, unit: "em" }, inherit: { n: 1, unit: "em" }, unset: { n: 1, unit: "em" }, revert: { n: 1, unit: "em" },
};
for (const name of words("xx-small x-small small medium large x-large xx-large xxx-large initial")) FONT_SIZES[name] = { n: 16, unit: "px" };
// Only values that clients accept: any other leaves an earlier display:none in force.
const DISPLAY = new RegExp(
  "^(?:none|contents|block|inline|flow|flow-root|list-item|ruby|ruby-text|inherit|initial|unset|revert|(?:inline-)?(?:flex|grid|table)|inline-block|" +
  "table-(?:row|cell|caption|column|(?:row|header|footer|column)-group)|-webkit-(?:inline-)?(?:box|flex)|(?:block|inline) (?:flow|flow-root|flex|grid|table|ruby))$",
);
const BACKGROUND_KEYWORD = /^(?:(?:no-)?repeat(?:-[xy])?|space|round|scroll|fixed|local|top|bottom|left|right|center|auto|cover|contain|none|(?:border|padding|content)-box|text)$/;
const IMAGE = /^(?:url|image|element|var|(?:-[a-z]+-)?(?:image-set|cross-fade|gradient|(?:repeating-)?(?:linear|radial|conic)-gradient))\(/;

function parseFontSize(v: string): Length | undefined {
  if (Object.hasOwn(FONT_SIZES, v)) return FONT_SIZES[v];
  const length = parseLength(v);
  return length && !length.calc && (length.n < 0 || (length.n > 0 && !length.unit)) ? undefined : length;
}

const CUSTOM_FUNCTION = String.raw`(?:(?<![\w-]|[^\x00-\x7f])|(?<=<!--))--(?:[\w-]|[^\x00-\x7f])*\(`;
/** Holds a function, unit or keyword whose result we may not be able to work out. */
const UNRESOLVED = new RegExp(
  String.raw`(?:^|[^a-z])(?:calc|min|max|clamp|var|env|attr|round|mod|rem|abs|sign|sin|cos|tan|pow|sqrt|hypot|log|exp|if)\(|${CUSTOM_FUNCTION}|` +
  String.raw`\d(?:cap|ic|r?lh|r(?:cap|ch|ex|ic)|(?:cq|[dls]v)(?:[bhiw]|min|max)|v[bi])(?![\w-])|^revert-(?:layer|rule)$`,
);

/** The box to assume when a value cannot be worked out: the one that hides most. */
function worstBox(prop: BoxProp): Declared {
  if (/^(?:padding|min)/.test(prop)) return {};
  return { [prop]: { value: { n: /^(?:max|width|height)/.test(prop) ? 0 : -9999, unit: "px" }, rank: 0 } };
}

/** One word the background shorthand cannot contain makes a client ignore all of it. */
function setBackground(v: string, set: Setter): void {
  let color: Paint | null | undefined;
  let image = false;
  let clipsToText = false;
  const layers = DEFAULTING.has(v) ? [] : splitTopLevel(v, ",");
  for (const [i, layer] of layers.entries()) {
    for (const word of splitTopLevel(layer, " ")) {
      if (IMAGE.test(word)) {
        image = true;
        continue;
      }
      const c = word === "currentcolor" ? null : parseColor(word);
      if (c !== undefined) {
        if (color !== undefined || i < layers.length - 1) return;
        color = c;
      } else if (word === "text") clipsToText = true;
      else if (!word.split("/").every((p) => !p || BACKGROUND_KEYWORD.test(p) || parseLength(p))) return;
    }
  }
  set("backgroundColor", color === undefined ? TRANSPARENT : color);
  set("backgroundImage", image);
  set("clipsToText", clipsToText);
}

function boxLength(v: string): Length | undefined {
  const length = parseLength(v);
  return length && !length.unit && length.n ? { ...length, loose: true } : length;
}

const SIZE_KEYWORD = /^(?:auto|(?:min|max|fit)-content|stretch|-webkit-fill-available|-moz-available)$/;

function isBoxKeyword(prop: string, v: string): boolean {
  if (/^max/.test(prop)) return v === "none" || (v !== "auto" && SIZE_KEYWORD.test(v));
  if (/^(?:min|width|height)/.test(prop)) return SIZE_KEYWORD.test(v);
  return v === "auto" && /^(?:margin|left|top|right|bottom)/.test(prop);
}

/** The style, variant, weight and stretch. Each may come once before the size, in any order. */
const FONT_PREFIXES = [/^(?:italic|oblique)$/, /^small-caps$/, /^(?:bold|bolder|lighter|[1-9]\d{0,2}|1000)$/, /^(?:(?:ultra|extra|semi)-)?(?:condensed|expanded)$/];
/** Replaced by a value that is only known later. */
const SUBSTITUTION = new RegExp(String.raw`(?:var|env|attr|if)\(|${CUSTOM_FUNCTION}`);
const RESERVED_FAMILY = /^(?:inherit|initial|unset|revert|revert-layer|revert-rule|default)$/;
const NORMAL_LINE: Length = { n: 1.2, unit: "" };
const FONT_FAMILY = /^(?:"[^"]*"|'[^']*'|var\([^]*\)|(?:-?[a-z_]|[^\x00-\x7f])(?:[\w-]|[^\x00-\x7f])*(?: (?:-?[a-z_]|[^\x00-\x7f])(?:[\w-]|[^\x00-\x7f])*)*)$/;

function acceptsFontPrefix(parts: string[]): boolean {
  const words = parts.filter((part, i) => !(parts[i - 1] === "oblique" && part !== "0" && Math.abs(parseAngle(part) ?? Infinity) <= Math.PI / 2));
  const kinds = words.filter((word) => word !== "normal").map((word) => FONT_PREFIXES.findIndex((kind) => kind.test(word)));
  return words.length <= FONT_PREFIXES.length && !kinds.includes(-1) && new Set(kinds).size === kinds.length;
}

function acceptsFontFamilies(v: string): boolean {
  return splitTopLevel(v, ",", true).every((family) => FONT_FAMILY.test(family) && !RESERVED_FAMILY.test(family));
}

function setFont(v: string, set: Setter): void {
  // A string, a percentage or a function needs no space beside it.
  const spaced = v.replace(/"[^"]*(?:"|$)|'[^']*(?:'|$)|[%)](?![%),])/g, (token) => (token.length > 1 ? " " + token + " " : token + " "));
  const parts = splitTopLevel(spaced.replace(/ *\/ */g, "/"), " ");
  const at = parts.findIndex((part) => parseFontSize(splitTopLevel(part, "/", true)[0]));
  if (at < 0) return UNRESOLVED.test(v) ? set("doubtful", true) : undefined;
  const [sizePart, linePart, ...more] = splitTopLevel(parts[at], "/", true);
  const size = parseFontSize(sizePart)!;
  const families = parts.slice(at + 1).join(" ");
  const line = linePart === undefined || linePart === "normal" ? null : parseNumeric(linePart);
  const negativeLine = !!line && !line.calc && line.n < 0;
  const [known, unknown] = [false, true].map((later) => parts.slice(0, at).filter((part) => UNRESOLVED.test(part) === later));
  // What stands before the size may be a size of its own.
  if (unknown.length) set("doubtful", true);
  const refused = more.length > 0 || DEFAULTING.has(sizePart) || (line === undefined && !SUBSTITUTION.test(linePart)) || negativeLine || !acceptsFontPrefix(known) || !acceptsFontFamilies(families);
  if (SUBSTITUTION.test(v)) {
    // A client that finds the result invalid takes the size of the parent, and ignores a malformed function.
    const [likely, other] = refused ? [FONT_SIZES.inherit, size] : [size, FONT_SIZES.inherit];
    // Right after the size, it may bring a line height.
    const unknownLine = line === undefined || (linePart === undefined && families.search(SUBSTITUTION) === 0);
    const otherLine = unknownLine ? { n: 0, unit: "px" } : refused && line;
    set("doubtfulBox", { fontSize: { value: other, rank: 0 }, ...(otherLine && { lineHeight: { value: otherLine, rank: 0 } }) });
    set("fontSize", { ...likely, loose: true });
    return set("lineHeight", { ...(refused || !line ? NORMAL_LINE : line), loose: true });
  }
  if (refused) {
    // A client ignores this if it is as wrong as it looks.
    const unknownLine = line === undefined && UNRESOLVED.test(linePart);
    return set("doubtfulBox", { fontSize: { value: size, rank: 0 }, lineHeight: { value: unknownLine ? { n: 0, unit: "px" } : negativeLine ? null : line ?? null, rank: 0 } });
  }
  set("fontSize", size);
  set("lineHeight", line);
}

function setClip(v: string, set: Setter): void {
  if (v === "auto" || DEFAULTING.has(v)) return set("clipRect", false);
  const argument = /^rect\(([^()]*)\)?$/.exec(v)?.[1].trim();
  const sides = argument && (argument.includes(",") ? argument.split(/ ?, ?/) : argument.split(" "));
  if (!sides || sides.length !== 4) return UNRESOLVED.test(v) ? set("doubtful", true) : undefined;
  const [top, right, bottom, left] = sides.map((side, i) => (side === "auto" ? (i === 1 || i === 2 ? Infinity : 0) : plainLength(side)));
  if (top === undefined || right === undefined || bottom === undefined || left === undefined) return UNRESOLVED.test(v) ? set("doubtful", true) : undefined;
  const [height, width] = [bottom - Math.max(0, top), right - Math.max(0, left)];
  if (top > 4 || left > NARROW || height < 12 || width <= NARROW) set("doubtful", true);
  set("clipRect", height <= 2 || width <= 2);
}

function setClipPath(v: string, set: Setter): void {
  if (v === "none" || DEFAULTING.has(v) || /^(?:(?:margin|border|padding|content|fill|stroke|view)-box)$/.test(v)) return set("clipPath", false);
  const [[name, argument], ...more] = cssFunctions(v) ?? [["", ""]];
  if (name === "inset" && !more.length) {
    const sides = splitTopLevel(argument.split(/ ?\bround\b/)[0], " ").map(parseNumeric);
    if (!sides.length || sides.length > 4 || !sides.every((side) => side && (side.kind !== "number" || !side.n))) return UNRESOLVED.test(v) ? set("doubtful", true) : undefined;
    const [top, right = top, bottom = top, left = right] = sides.map((side) => toPx(side!, 16, 16, 100));
    const cuts = [top, right, bottom, left].map((side) => Math.max(0, side));
    const cut = Math.max(cuts[0] + cuts[2], cuts[1] + cuts[3], ...cuts);
    const relative = sides.every((side) => side!.unit === "%" || !side!.n);
    if (cut > (relative ? 20 : 10)) set("doubtful", true);
    return set("clipPath", relative && cut >= 100);
  }
  if (/^(?:circle|ellipse)\( ?0(?![\d.])/.test(v)) return set("clipPath", true);
  if (/^(?:circle|ellipse|polygon|path|rect|xywh|shape|url)$/.test(name) || UNRESOLVED.test(v)) set("doubtful", true);
}

function setProperty(name: string, v: string, set: Setter): void {
  const defaulting = DEFAULTING.has(v);
  const boxProp = BOX_PROPS.get(name);
  if ((boxProp || name === "margin" || name === "padding") && splitTopLevel(v, " ").some((part) => part.length > MAX_MATH)) set("doubtful", true);
  if (boxProp && UNRESOLVED.test(v) && !parseLength(v)) return set("doubtfulBox", worstBox(boxProp));
  if (boxProp) return set(boxProp, boxLength(v) ?? (defaulting || isBoxKeyword(name, v) ? null : undefined));
  switch (name) {
    case "margin":
    case "padding": {
      const parts = splitTopLevel(v, " ");
      const sides = parts.map((side) => boxLength(side) ?? (name === "margin" && side === "auto" ? null : undefined));
      if (!defaulting && (parts.length > 4 || sides.includes(undefined))) {
        if (name === "margin" && UNRESOLVED.test(v)) for (const side of MARGINS) set("doubtfulBox", worstBox(side));
        return;
      }
      const [top = null, right = top, bottom = top, left = right] = sides;
      set(name === "margin" ? "marginTop" : "paddingTop", top);
      set(name === "margin" ? "marginLeft" : "paddingLeft", left);
      set(name === "margin" ? "marginRight" : "paddingRight", right);
      return set(name === "margin" ? "marginBottom" : "paddingBottom", bottom);
    }
    case "display":
      if (UNRESOLVED.test(v)) return set("doubtful", true);
      if (v === "inherit") set("doubtfulBox", { display: { value: "flex", rank: 0 } });
      return set("display", DISPLAY.test(v) ? v : undefined);
    case "content-visibility":
      if (UNRESOLVED.test(v)) return set("doubtful", true);
      // It clips like overflow:hidden for as long as it is not visible.
      if (v === "auto") set("doubtfulBox", { clipsOverflow: { value: true, rank: 0 } });
      return set("contentHidden", v === "hidden" || (v === "visible" || v === "auto" || defaulting ? false : undefined));
    case "contain":
      if (/\b(?:paint|strict|content)\b/.test(v) || UNRESOLVED.test(v)) set("doubtfulBox", { clipsOverflow: { value: true, rank: 0 } });
      return;
    case "visibility":
      if (UNRESOLVED.test(v)) return set("doubtful", true);
      if (v === "hidden" || v === "collapse") return set("invisible", true);
      return set("invisible", v === "visible" || v === "initial" ? false : defaulting ? null : undefined);
    case "opacity": {
      const amount = defaulting ? 1 : parseAmount(v);
      if (amount !== undefined) set("opacity", clampToOne(amount));
      else if (UNRESOLVED.test(v)) set("doubtful", true);
      return;
    }
    case "font-size":
      if (UNRESOLVED.test(v) && !parseFontSize(v)) return set("doubtful", true);
      return set("fontSize", parseFontSize(v));
    case "font":
      if (/^(?:caption|icon|menu|message-box|small-caption|status-bar)$/.test(v) || defaulting) {
        if (defaulting && v !== "initial") set("lineHeight", { ...NORMAL_LINE, loose: true });
        return set("fontSize", parseFontSize(defaulting ? v : "initial"));
      }
      return setFont(v, set);
    case "line-height": {
      const height = v === "normal" || v === "initial" ? null : parseNumeric(v);
      if (height === undefined && UNRESOLVED.test(v)) set("doubtfulBox", { lineHeight: { value: { n: 0, unit: "px" }, rank: 0 } });
      return set("lineHeight", defaulting && v !== "initial" ? { ...NORMAL_LINE, loose: true } : height);
    }
    case "overflow":
    case "overflow-x":
    case "overflow-y":
      if (UNRESOLVED.test(v)) return set("doubtfulBox", { clipsOverflow: { value: true, rank: 0 } });
      return set("clipsOverflow", /^(?:hidden|clip|auto|scroll|overlay)\b/.test(v) || (v === "visible" || defaulting ? false : undefined));
    case "float":
      if (UNRESOLVED.test(v)) return set("doubtfulBox", { floats: { value: true, rank: 0 } });
      return set("floats", /^(?:left|right|inline-start|inline-end)$/.test(v) || (v === "none" || defaulting ? false : undefined));
    case "columns":
    case "column-count":
    case "column-width":
    case "-webkit-columns":
    case "-webkit-column-count":
    case "-webkit-column-width":
    case "writing-mode":
    case "-webkit-writing-mode":
      // Its lines may stand side by side.
      return set("sideBySide", true);
    case "position":
      if (UNRESOLVED.test(v)) return set("doubtfulBox", { position: { value: "absolute", rank: 0 } });
      return set("position", /^(?:static|relative|absolute|fixed|sticky)$/.test(v) || defaulting ? v : undefined);
    case "clip":
      return setClip(v, set);
    case "-webkit-clip-path":
    case "clip-path":
      return setClipPath(v, set);
    case "-webkit-transform":
    case "transform": {
      const effect = v === "none" || defaulting ? transformEffect([]) : transformEffect(cssFunctions(v));
      // What we cannot read leaves an earlier declaration in force.
      if (!effect) return set("doubtful", true);
      if (movesFar(effect.moves)) set("doubtful", true);
      set("transformedAway", effect.moves.some((n) => n <= OFF_SCREEN));
      const [x, y] = transformLengths(v, effect.moves);
      set("transformX", x);
      set("transformY", y);
      return set("transformScale", effect.scale);
    }
    case "translate": {
      const moves = v === "none" || defaulting ? [0] : splitTopLevel(v, " ").map(distance);
      if (moves.length > 3 || !allKnown(moves)) return set("doubtful", true);
      if (movesFar(moves)) set("doubtful", true);
      const [x, y = null] = v === "none" || defaulting ? [null] : splitTopLevel(v, " ").map((part) => parseLength(part)!);
      set("translateX", x);
      set("translateY", y);
      return set("movedAway", moves.slice(0, 2).some((n) => n <= OFF_SCREEN));
    }
    case "scale": {
      const amounts = v === "none" || defaulting ? [1] : splitTopLevel(v, " ").map(parseAmount);
      if (amounts.length > 3 || !allKnown(amounts)) return set("doubtful", true);
      return set("scale", Math.min(...amounts.slice(0, 2).map(Math.abs)));
    }
    case "rotate":
      // Turned about any axis but the one that faces the reader, it can end up edge-on.
      if (v !== "none" && !defaulting && parseAngle(v.replace(/^z | z$/, "")) === undefined) set("doubtful", true);
      return;
    case "zoom": {
      const amount = v === "normal" || v === "reset" || defaulting ? 1 : parseAmount(v);
      if (amount !== undefined && amount >= 0) set("zoom", amount || 1);
      else if (UNRESOLVED.test(v)) set("doubtful", true);
      return;
    }
    case "-webkit-filter":
    case "filter": {
      // Old Internet Explorer filters, which other clients ignore.
      if (/^(?:progid:|(?:alpha|gray|chroma|mask|shadow|glow|dropshadow)\b(?!-))/.test(v)) return;
      const filters = v === "none" || defaulting ? [] : cssFunctions(v);
      if (!filters) return set("doubtful", true);
      let opacity = 1;
      for (const [kind, argument] of filters) {
        if (kind === "drop-shadow" && isShadow(argument)) continue;
        const amount = kind === "blur" ? plainLength(argument || "0") : kind === "hue-rotate" ? parseAngle(argument || "0") : parseAmount(argument || "1");
        if (!FILTERS.has(kind) || amount === undefined || (amount < 0 && kind !== "hue-rotate")) return set("doubtful", true);
        if (kind === "opacity") opacity *= clampToOne(amount);
        // These leave the text too faint to read, depending on what surrounds it.
        else if ((kind === "blur" && amount >= 2) || (kind === "brightness" && (amount < 0.2 || amount > 5)) || (kind === "contrast" && amount < 0.2) || (kind === "invert" && amount > 0.4 && amount < 0.6)) {
          set("doubtful", true);
        }
      }
      return set("filterOpacity", opacity);
    }
    case "color":
    case "-webkit-text-fill-color": {
      if (name !== "color" && (v === "initial" || v === "currentcolor")) return set("textFill", "currentcolor");
      const color = v === "initial" ? BLACK : defaulting || v === "currentcolor" ? "inherit" : parseColor(v);
      return set(name === "color" ? "color" : "textFill", color);
    }
    case "background":
      return setBackground(v, set);
    case "background-color":
      return set("backgroundColor", defaulting ? TRANSPARENT : v === "currentcolor" ? null : parseColor(v));
    case "background-image": {
      const images = splitTopLevel(v, ",").filter((image) => image !== "none" && !DEFAULTING.has(image));
      return set("backgroundImage", images.every((image) => IMAGE.test(image)) ? images.length > 0 : undefined);
    }
    case "-webkit-background-clip":
    case "background-clip":
      return set("clipsToText", v === "text");
    case "white-space":
      if (/^(?:pre|pre-wrap|pre-line|break-spaces|-moz-pre-wrap)$/.test(v)) return set("preserve", true);
      return set("preserve", v === "normal" || v === "nowrap" || v === "initial" ? false : defaulting ? null : undefined);
  }
}

const FILTERS = new Set(words("blur brightness contrast grayscale hue-rotate invert opacity saturate sepia"));

function clampToOne(n: number): number {
  return Math.min(1, Math.max(0, n));
}

function allKnown(values: Array<number | undefined>): values is number[] {
  return values.every((value) => value !== undefined);
}

/** As lengths, because the size of the text and the screen may count. */
function transformLengths(v: string, moves: number[]): Array<Length | null> {
  const [first, ...more] = cssFunctions(v) ?? [];
  const [, axis] = /^translate(x|y|3d|)$/.exec(first?.[0] ?? "") ?? [];
  if (axis !== undefined && !more.length) {
    const lengths = splitTopLevel(first[1], ",").map((part) => parseLength(part) ?? null);
    return axis === "y" ? [null, lengths[0]] : [lengths[0], lengths[1] ?? null];
  }
  // Not worth working out for one transform among several.
  const loose = /\d(?:r?em|ex|ch|v[a-z]+|%)|\b(?:min|max|clamp)\(/.test(v) && /translate/.test(v);
  return moves.map((n) => ({ n: loose ? Math.min(n, n * 4, -1) : n, unit: "px" }));
}

function distance(v: string): number | undefined {
  const length = parseLength(v);
  return length && (length.calc || length.unit || !length.n) ? toPx(length, 16, 16, 600) : undefined;
}

/** In pixels, and not a percentage. */
function plainLength(v: string): number | undefined {
  return parseNumeric(v)?.kind === "percentage" || parseNumeric(v)?.kind === "mixed" ? undefined : distance(v);
}

function plainNumber(v: string): number | undefined {
  return parseNumeric(v)?.kind === "number" ? parseAmount(v) : undefined;
}

function isShadow(argument: string): boolean {
  const parts = splitTopLevel(argument, " ");
  const lengths = parts.filter((part) => plainLength(part) !== undefined);
  const colors = parts.filter((part) => plainLength(part) === undefined);
  return lengths.length >= 2 && lengths.length <= 3 && colors.length <= 1 && colors.every((color) => color === "currentcolor" || !!parseColor(color)) &&
    (plainLength(lengths[2] ?? "0") ?? 0) >= 0;
}

/** Far enough to be out of sight in some places, or once something else turns it around. */
function movesFar(moves: number[]): boolean {
  return moves.some((n) => n <= -400 || n >= -OFF_SCREEN);
}

const RADIANS: Record<string, number> = { deg: Math.PI / 180, grad: Math.PI / 200, rad: 1, turn: 2 * Math.PI };

function parseAngle(v: string): number | undefined {
  const [, number, unit] = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(deg|grad|rad|turn|)$/.exec(v) ?? [];
  if (number === undefined || (!unit && Number(number))) return undefined;
  return finite(Number(number)) * (RADIANS[unit] ?? 0);
}

/** The functions in a value that holds nothing else, each with its arguments. */
function cssFunctions(v: string): Array<[name: string, argument: string]> | undefined {
  const functions: Array<[string, string]> = [];
  for (let at = 0; at < v.length;) {
    if (v[at] === " ") {
      at++;
      continue;
    }
    const open = v.indexOf("(", at);
    const name = v.slice(at, open);
    if (open < 0 || !/^[a-z][a-z0-9-]*$/.test(name)) return undefined;
    const close = findTopLevel(v, open + 1, ")");
    functions.push([name, v.slice(open + 1, close).trim()]);
    at = close + 1;
  }
  return functions;
}

type Matrix = [a: number, b: number, c: number, d: number, e: number, f: number];

/** Undefined for a transform we cannot work out, such as one in three dimensions. */
function transformEffect(functions: Array<[string, string]> | undefined): { scale: number; moves: number[] } | undefined {
  if (!functions) return undefined;
  let [a, b, c, d, e, f]: Matrix = [1, 0, 0, 1, 0, 0];
  for (const [name, argument] of functions) {
    const args = splitTopLevel(argument, ",");
    // An empty argument makes a client ignore the whole declaration.
    const m = /^,|, ?,|,$/.test(argument) ? undefined : transformMatrix(name, args);
    if (!m) return undefined;
    [a, b, c, d, e, f] = [
      a * m[0] + c * m[1], b * m[0] + d * m[1], a * m[2] + c * m[3], b * m[2] + d * m[3], a * m[4] + c * m[5] + e, b * m[4] + d * m[5] + f,
    ].map(finite) as Matrix;
  }
  // The smaller of the two factors by which it stretches.
  const scale = Math.abs(Math.hypot((a + d) / 2, (b - c) / 2) - Math.hypot((a - d) / 2, (b + c) / 2));
  return { scale, moves: [e, f] };
}

function transformMatrix(name: string, args: string[]): Matrix | undefined {
  const [kind, axis] = /^(translate|scale|rotate|skew)(x|y|z|3d)$/.exec(name)?.slice(1) ?? [name, ""];
  const read = (parse: (v: string) => number | undefined, least: number, most: number): number[] | undefined => {
    const values = args.map(parse);
    return args.length >= least && args.length <= most && allKnown(values) ? values : undefined;
  };
  const count = axis === "3d" ? 3 : 1;
  switch (kind) {
    case "translate": {
      const moves = read(distance, count, axis ? count : 2);
      if (!moves || (axis === "z" ? moves[0] : moves[2])) return undefined;
      return [1, 0, 0, 1, axis === "y" || axis === "z" ? 0 : moves[0], axis === "y" ? moves[0] : moves[1] ?? 0];
    }
    case "scale": {
      const amounts = read(parseAmount, count, axis ? count : 2);
      if (!amounts) return undefined;
      return [axis === "y" || axis === "z" ? 1 : amounts[0], 0, 0, axis === "x" || axis === "z" ? 1 : amounts[1] ?? amounts[0], 0, 0];
    }
    case "rotate": {
      const [angle] = read(parseAngle, 1, 1) ?? [];
      if (angle === undefined || (axis && axis !== "z" && angle)) return undefined;
      return [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0];
    }
    case "skew": {
      const angles = read(parseAngle, 1, axis ? 1 : 2);
      if (!angles) return undefined;
      return [1, Math.tan(axis === "x" ? 0 : axis ? angles[0] : angles[1] ?? 0), Math.tan(axis === "y" ? 0 : angles[0]), 1, 0, 0];
    }
    case "matrix": return read(plainNumber, 6, 6) as Matrix | undefined;
    case "perspective": return args[0] === "none" || (read(plainLength, 1, 1)?.[0] ?? -1) >= 0 ? [1, 0, 0, 1, 0, 0] : undefined;
    default: return undefined;
  }
}

const IMPORTANT_RANK = 1e14;
const SPECIFICITY_RANK = 1e7;
const INLINE_RANK = 1e6 * SPECIFICITY_RANK;
const HINT_RANK = -1;

/** Whether this may mean something else to a client than it seems to once decoded, which most often makes it invalid. */
function isMisleading(css: string, plain: RegExp): boolean {
  if (/[^\S \t\n\r\f]|\u{212a}/u.test(css)) return true;
  if ((css.match(/"(?:[^"\\]|\\[^])*(?:"|$)|'(?:[^'\\]|\\[^])*(?:'|$)/g) ?? []).some((string) => /[\n\r\f]/.test(string))) return true;
  return (css.match(/\\(?:[0-9a-f]{1,6}|[^])/gi) ?? []).map(unescapeCss).some((ch) => !plain.test(ch) && !/^[^\x00-\x7f\s\u{212a}]+$/u.test(ch));
}

function parseDeclarations(style: string, rank: number): Declared {
  const out: Declared = {};
  for (const decl of splitTopLevel(stripCssComments(style), ";")) {
    const idx = decl.indexOf(":");
    if (idx < 0) continue;
    const name = unescapeCss(decl.slice(0, idx)).trim().toLowerCase();
    const raw = unescapeCss(decl.slice(idx + 1)).replace(CSS_SPACES, " ").trim().toLowerCase();
    const value = raw.replace(/ ?! ?important$/, "");
    const misleading = isMisleading(decl.slice(0, idx), /^[\w-]$/) || isMisleading(decl.slice(idx + 1), /^[a-df-z]$/i);
    const declared: Declared = misleading ? {} : out;
    setProperty(name, value, setter(declared, value === raw ? rank : rank + IMPORTANT_RANK));
    if (misleading) mergeDeclared(out, { ...doubtfulCase(declared), ...(/^font(?:-size)?$/.test(name) && { doubtful: { value: true, rank: 0 } }) });
  }
  return out;
}

interface Compound {
  tag?: string;
  id?: string;
  classes: Set<string>;
  /** Attribute names, with the value when the selector gives one. */
  attrs: Array<[name: string, value: string | undefined]>;
  firstChild: boolean;
  /** How it is joined to the compound before it. */
  join: string;
}

type Rule = { parts: Compound[]; declared: Declared };

interface Bucket {
  rules: Rule[];
  /** What to assume of an element with this key once there is no budget left to check the rules. */
  worst: Declared;
}

interface Stylesheet {
  /** Rules by the key of their last compound. */
  buckets: Map<string, Bucket>;
  bySelector: Map<string, Rule>;
  /** Keys that appear in an ancestor position. */
  ancestorKeys: Set<string>;
  usesSiblings: boolean;
  ruleCount: number;
}

const NAME = String.raw`(?:[\w-]|[^\x00-\x7f]|\\[^]|(?<=\\[0-9a-f]{1,6}) )+`;
const SELECTOR_PIECE = new RegExp(
  String.raw`(?<join> ?[>+~] ?| )|(?<tag>\*|${NAME})|(?<mark>[.#])(?<name>${NAME})|::?(?<pseudo>[\w-]+)|` +
  String.raw`\[ ?(?<attr>[\w-]+) ?(?:= ?(?:"(?<double>[^"]*)"|'(?<single>[^']*)'|(?<bare>${NAME})) ?)?\]`, "iy",
);
// These never apply to the element as it is first shown.
const OTHER_STATE = /^(?:hover|active|focus.*|visited|target|before|after|first-l.*|selection|marker|placeholder|backdrop)$/;
const MAX_SELECTOR_LENGTH = 10_000;
const MAX_COMPOUNDS = 100;

/** Undefined for a selector that is invalid or never applies; exact is false when only part of it is understood. */
function parseSelector(selector: string): { parts: Compound[]; exact: boolean } | undefined {
  if (selector.length > MAX_SELECTOR_LENGTH) return undefined;
  const parts: Compound[] = [];
  let part: Compound | undefined;
  let join = "";
  let exact = true;
  let next: number;
  for (let i = 0; i < selector.length; i = next) {
    SELECTOR_PIECE.lastIndex = i;
    const piece = SELECTOR_PIECE.exec(selector)?.groups;
    next = SELECTOR_PIECE.lastIndex;
    if (piece?.join) {
      if (!part) return undefined;
      join = piece.join.trim() || " ";
      part = undefined;
      continue;
    }
    if (piece?.tag && part) return undefined;
    if (!part) parts.push(part = { classes: new Set(), attrs: [], firstChild: false, join });
    if (!piece) {
      if (selector[i] !== "[") return undefined;
      exact = false;
      next = findTopLevel(selector, i + 1, "]") + 1;
    } else if (piece.tag) {
      if (piece.tag !== "*") part.tag = unescapeCss(piece.tag).toLowerCase();
    } else if (piece.attr) {
      part.attrs.push([piece.attr.toLowerCase(), piece.double ?? piece.single ?? piece.bare]);
    } else if (piece.mark === ".") {
      part.classes.add(unescapeCss(piece.name));
    } else if (piece.mark === "#") {
      const id = unescapeCss(piece.name);
      if (part.id !== undefined && part.id !== id) return undefined;
      part.id = id;
    } else if (/^first-child$/i.test(piece.pseudo)) {
      part.firstChild = true;
    } else {
      if (OTHER_STATE.test(piece.pseudo.toLowerCase())) return undefined;
      exact = false;
      if (selector[next] === "(") next = findTopLevel(selector, next + 1, ")") + 1;
    }
  }
  return part && parts.length <= MAX_COMPOUNDS ? { parts, exact } : undefined;
}

function compoundKey({ tag, id, classes, attrs }: Compound): string {
  if (id !== undefined) return "#" + id;
  for (const cls of classes) return "." + cls;
  return attrs.length ? "[" + attrs[0][0] : tag ?? "*";
}

function specificityOf(parts: Compound[]): number {
  const count = (n: (part: Compound) => number) => Math.min(99, parts.reduce((sum, part) => sum + n(part), 0));
  return count((p) => (p.id ? 1 : 0)) * 1e4 + count((p) => p.classes.size + p.attrs.length + (p.firstChild ? 1 : 0)) * 100 + count((p) => (p.tag ? 1 : 0));
}

function paintsBackground({ backgroundColor, backgroundImage }: Declared): boolean {
  return !!backgroundImage?.value || (!!backgroundColor && backgroundColor.value?.[3] !== 0);
}

function couldHide(declared: Declared, parent: Style): boolean {
  const clipped: Declared = { position: { value: "absolute", rank: 0 }, clipsOverflow: { value: true, rank: 0 } };
  return /^table-column/.test(declared.display?.value ?? "") || textHidden(computeStyle(parent, "", { ...clipped, ...declared }));
}

/** Whether a margin is one that moves what comes after the element. */
function pullsBack(margin?: Length | null): margin is Length {
  return !!margin && (!!margin.calc || margin.n < 0);
}

function displaces(offset?: Length | null): boolean {
  return !!offset && (!!offset.calc || offset.n !== 0);
}

function movesBack(move?: Length | null): boolean {
  return !!move && (!!move.calc || move.n < 0);
}

function pushesInward(declared: Declared): boolean {
  return (["marginRight", "marginBottom", "paddingRight", "paddingBottom"] as const).some((prop) => {
    const length = declared[prop]?.value;
    return !!length && (!!length.calc || length.n > 0);
  });
}

/** What a rule could do to an element, combined with whatever else is declared for it. */
function worstCase(declared: Declared): Declared {
  const worst: Declared = {};
  const assume = setter(worst, HINT_RANK);
  if (couldHide(declared, NEARLY_HIDDEN)) assume("gone", true);
  if (paintsBackground(declared)) assume("backgroundColor", null);
  if (declared.color || declared.textFill) assume("recolored", true);
  if (declared.clipsOverflow?.value) assume("clipsOverflow", true);
  if (declared.position) assume("position", "absolute");
  for (const side of MARGINS) if (pullsBack(declared[side]?.value)) assume(side, declared[side]!.value);
  if (OFFSETS.some((side) => displaces(declared[side]?.value)) || MOVES.some((prop) => movesBack(declared[prop]?.value))) assume("doubtful", true);
  if ([...BOX_PROPS.values(), "fontSize" as const, "lineHeight" as const].some((prop) => declared[prop]?.value?.calc)) assume("doubtful", true);
  if (declared.sideBySide) assume("sideBySide", true);
  if (pushesInward(declared)) assume("mayPush", true);
  if (declared.floats?.value) assume("floats", true);
  if (declared.display && declared.display.value !== "none") assume("doubtfulBox", { display: { value: "flex", rank: 0 } });
  if (declared.doubtful || declared.doubtfulBox || declared.color?.value === "inherit" || /^(?:inherit|currentcolor)$/.test(String(declared.textFill?.value))) assume("doubtful", true);
  return worst;
}

/** All that is kept of a rule that may not apply: the text it would hide or recolour is shown, with a warning. */
function doubtfulCase(declared: Declared): Declared {
  const doubt: Declared = {};
  if (paintsBackground(declared)) doubt.backgroundImage = { value: true, rank: INLINE_RANK - 1 };
  if (declared.backgroundColor?.value) doubt.doubtfulBackgrounds = { value: [declared.backgroundColor.value], rank: 0 };
  const box: Declared = { ...declared.doubtfulBox?.value };
  for (const prop of ["width", "maxWidth", "height", "maxHeight"] as const) {
    const length = declared[prop]?.value;
    if (length && (length.calc || toPx(length, 16, 16, 600) <= 1)) box[prop] = { value: length, rank: 0 };
  }
  for (const prop of MOVES) if (movesBack(declared[prop]?.value)) box[prop] = declared[prop];
  for (const prop of ["fontSize", "lineHeight", "textIndent"] as const) if (declared[prop]?.value?.calc) Object.assign(box, { [prop]: declared[prop] });
  for (const side of MARGINS) if (pullsBack(declared[side]?.value)) box[side] = declared[side];
  for (const side of OFFSETS) if (displaces(declared[side]?.value)) box[side] = declared[side];
  if (/^(?:absolute|fixed|relative)$/.test(declared.position?.value ?? "")) box.position = declared.position;
  if (declared.clipsOverflow?.value) box.clipsOverflow = declared.clipsOverflow;
  if (declared.sideBySide) doubt.sideBySide = declared.sideBySide;
  if (pushesInward(declared)) box.mayPush = { value: true, rank: 0 };
  if (declared.floats?.value) box.floats = declared.floats;
  if (declared.display && !/^(?:none|inherit)$/.test(declared.display.value)) box.display = declared.display;
  if (Object.keys(box).length) doubt.doubtfulBox = { value: box, rank: 0 };
  const color = declared.color?.value;
  const fill = declared.textFill?.value;
  if (color && color !== "inherit") doubt.doubtfulColors = { value: [color], rank: 0 };
  if (fill && fill !== "inherit" && fill !== "currentcolor") doubt.doubtfulFills = { value: [fill], rank: 0 };
  if (color === "inherit") doubt.doubtfulInherit = { value: true, rank: 0 };
  if (declared.doubtful || color === null || fill === null || fill === "inherit" || fill === "currentcolor" || couldHide(declared, { ...NEARLY_HIDDEN, background: undefined })) doubt.doubtful = { value: true, rank: 0 };
  return doubt;
}

function addRule(sheet: Stylesheet, selectors: string, block: string, certain: boolean): void {
  const declared = parseDeclarations(block, sheet.ruleCount++);
  if (Object.keys(declared).length) addSelectors(sheet, selectors, certain ? declared : {}, doubtfulCase(declared), certain);
}

function addSelectors(sheet: Stylesheet, selectors: string, declared: Declared, doubt: Declared, certain: boolean): void {
  const worst = worstCase(declared);
  for (const raw of splitTopLevel(selectors, ",")) {
    const selector = raw.replace(CSS_SPACES, " ");
    const parsed = parseSelector(selector);
    if (!parsed) continue;
    const applies = certain && parsed.exact;
    if (!applies && !Object.keys(doubt).length) continue;
    const target = parsed.parts[parsed.parts.length - 1];
    const parts = parsed.exact ? parsed.parts : [{ ...target, join: "" }];
    const key = compoundKey(target);
    let bucket = sheet.buckets.get(key);
    if (!bucket) sheet.buckets.set(key, bucket = { rules: [], worst: {} });
    let rule = sheet.bySelector.get(selector);
    if (!rule) {
      sheet.bySelector.set(selector, rule = { parts, declared: {} });
      bucket.rules.push(rule);
      for (const part of parts.slice(0, -1)) sheet.ancestorKeys.add(compoundKey(part));
      sheet.usesSiblings ||= parts.some(({ join }) => join === "+" || join === "~");
    }
    mergeDeclared(rule.declared, applies ? declared : doubt, applies ? specificityOf(parts) * SPECIFICITY_RANK : 0);
    mergeDeclared(bucket.worst, applies ? worst : doubt);
  }
}

/** Undefined when we cannot tell. */
type Verdict = boolean | undefined;
const not = (verdict: Verdict): Verdict => (verdict === undefined ? undefined : !verdict);

function mediaFeature(term: string): Verdict {
  if (/^(?:all|screen|)$/.test(term)) return true;
  if (/^[\w-]+$/.test(term)) return false;
  const [, name, op, value] = /^\( ?([a-z-]+) ?([:<>]=?) ?([^()<>=]+?) ?\)$/.exec(term) ?? [];
  const [, bound, side] = /^(min-|max-)?(?:device-)?(width|height)$/.exec(name ?? "") ?? [];
  const limit = side && parseLength(value);
  if (limit && !!bound === (op === ":")) {
    const [smallest, largest] = SCREEN[side as "width" | "height"].map((size) => {
      const room = size - toPx(limit, 16, 16);
      return bound === "min-" || op[0] === ">" ? room > 0 || (room === 0 && op !== ">") : room < 0 || (room === 0 && op !== "<");
    });
    return smallest === largest ? smallest : undefined;
  }
  if (op !== ":") return undefined;
  if (name === "orientation") return value === "landscape";
  return name === "prefers-color-scheme" ? value === "light" : undefined;
}

function mediaApplies(list: string): Verdict {
  const queries = list.replace(/\s+/g, " ").toLowerCase().split(",").map((raw) => {
    const [, modifier, query] = /^(only |not )?(.*)$/s.exec(raw.trim())!;
    const terms = query.split(" and ").map(mediaFeature);
    const verdict = terms.includes(false) ? false : terms.includes(undefined) ? undefined : true;
    return modifier === "not " ? not(verdict) : verdict;
  });
  return queries.includes(true) ? true : queries.includes(undefined) ? undefined : false;
}

/** Checks one declaration, and only for properties whose every value is known here. */
function supportsApplies(condition: string): Verdict {
  const [, negated, name, value] = /^(not ?)?\( ?([a-z-]+) ?: ?([^()]+?) ?\)$/.exec(condition.replace(/\s+/g, " ").trim().toLowerCase()) ?? [];
  let known: Verdict;
  if (/^(?:display|visibility|position)$/.test(name) && !isMisleading(condition, /^$/)) setProperty(name, value, (prop, parsed) => { if (parsed !== undefined && prop !== "doubtful" && prop !== "doubtfulBox") known = true; });
  return negated ? not(known) : known;
}

function blockApplies(prelude: string): Verdict {
  const [, name, condition] = /^@((?:[\w-]|\\[0-9a-f]{1,6} ?|\\[^])+)([^]*)$/i.exec(prelude) ?? [];
  const keyword = unescapeCss(name ?? "").toLowerCase();
  switch (keyword) {
    case "layer": return true;
    case "media": return mediaApplies(condition);
    case "supports": return supportsApplies(condition);
    default: return /^(?:-[a-z]+-)?(?:font-[a-z-]+|keyframes|page|viewport|import|charset|namespace|property|counter-style)$/.test(keyword) ? false : undefined;
  }
}

/** The text between braces, wherever they are nested. */
function splitAtBraces(css: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === "{" || css[i] === "}") {
      pieces.push(css.slice(start, i));
      start = i + 1;
    } else {
      i = skipCssToken(css, i);
    }
  }
  pieces.push(css.slice(start));
  return pieces;
}

function lastSemicolon(css: string): number {
  let last = -1;
  for (let i = findTopLevel(css, 0, ";"); i < css.length; i = findTopLevel(css, i + 1, ";")) last = i;
  return last;
}

/** Not every client reads nested rules. What they declare may apply to the outer rule or to the last part of their own selector. */
function addNestedRules(sheet: Stylesheet, outer: string, block: string): void {
  const doubt: Declared = {};
  const pieces = splitAtBraces(block);
  pieces.forEach((piece, i) => {
    const doubtful = doubtfulCase(parseDeclarations(piece, 0));
    mergeDeclared(doubt, doubtful);
    const before = i ? pieces[i - 1] : "";
    const inner = before.slice(lastSemicolon(before) + 1).trim();
    if (!inner || inner.startsWith("@")) return;
    const selectors = splitTopLevel(inner, ",").map((selector) => selector.replace(/&/g, " ").replace(/^[>+~\s]+/, "").trim());
    addSelectors(sheet, selectors.join(","), {}, doubtful, false);
  });
  addSelectors(sheet, outer, {}, doubt, false);
}

function parseStylesheet(source: string, into: Stylesheet, media: Verdict): void {
  const css = stripCssComments(source);
  /** Whether each block we are in is certain to apply. */
  const certain = [media === true];
  for (let pos = 0; pos < css.length;) {
    while (CSS_SPACE.test(css[pos] ?? "")) pos++;
    // The marks of an HTML comment count for nothing between rules.
    const mark = certain.length === 1 && /^(?:<!--|-->)/.exec(css.slice(pos, pos + 4));
    if (mark) {
      pos += mark[0].length;
      continue;
    }
    const atRule = css[pos] === "@";
    const nested = certain.length > 1;
    const open = findTopLevel(css, pos, (atRule ? "{;" : "{") + (nested ? "}" : ""));
    const prelude = css.slice(pos, open);
    pos = open + 1;
    if (css[open] === "}") certain.pop();
    if (css[open] !== "{") continue;
    const verdict = atRule && blockApplies(prelude);
    if (verdict !== false) {
      certain.push(certain[certain.length - 1] && verdict === true);
      continue;
    }
    const end = findTopLevel(css, pos, "}");
    const block = css.slice(pos, end);
    pos = end + 1;
    if (atRule) continue;
    // Older clients refuse a rule after a stray semicolon.
    const semicolon = nested ? lastSemicolon(prelude) : -1;
    addRule(into, prelude.slice(semicolon + 1), block, certain[certain.length - 1] && semicolon < 0);
    if (block.includes("{")) addNestedRules(into, prelude.slice(semicolon + 1), block);
  }
}

interface Style {
  /** Not rendered at all, whatever the descendants declare. */
  gone: boolean;
  /** Dropped without a warning. */
  silent: boolean;
  invisible: boolean;
  opacity: number;
  /** How much of its size the text keeps once drawn. */
  scale: number;
  /** The same if the scales of inline elements count too, as they do in a flex container. */
  worstScale: number;
  fontSize: number;
  rootFontSize: number;
  indent: number;
  color: Paint | null;
  textFill?: Paint | null;
  recolored: boolean;
  background?: Paint;
  /** An image, or a rule that may not apply, may cover the background. */
  covered: boolean;
  /** Set when a declared colour is one we cannot work out. */
  unresolvedColor: boolean;
  unresolvedFill: boolean;
  /** Perhaps too narrow or too low for any text, which only matters once something clips it. */
  zeroWidth: boolean;
  zeroHeight: boolean;
  /** Inside something that clips and is only as tall as its content. */
  clipped: boolean;
  /** Inside something that clips and is only as wide as its content. */
  shrunk: boolean;
  /** Lines too low to show text, which only matters once something clips them. */
  flat: boolean;
  /** A flex or grid container, which turns its children into blocks. */
  blockifies: boolean;
  mayBlockify: boolean;
  /** Not drawn, and takes up no room. */
  absent: boolean;
  /** How far its margins move what comes after it, zero or less. */
  pull: number;
  /** How far it and what surrounds it move to the left and up, zero or less. */
  shiftX: number;
  /** The same as "pull" and "shiftY", upwards only and in full. */
  lift: number;
  rise: number;
  /** Whether the text in it is sure to push down what comes after it. */
  roomy: boolean;
  /** Certain room above what it holds. */
  padding: number;
  /** Placed against something else than what comes before it. */
  anchored: boolean;
  shiftY: number;
  /** Margins inside it do not move what comes after it. */
  contains: boolean;
  doubtful: boolean;
  doubtfulColors?: Paint[];
  doubtfulFills?: Paint[];
  doubtfulBackgrounds?: Paint[];
  preserve: boolean;
}

const PAGE_STYLE: Style = {
  gone: false, silent: false, invisible: false, opacity: 1, scale: 1, worstScale: 1, fontSize: 16, rootFontSize: 16, indent: 0,
  color: BLACK, recolored: false, background: WHITE, covered: false, unresolvedColor: false, unresolvedFill: false, zeroWidth: false, zeroHeight: false, clipped: false, shrunk: false, flat: false, blockifies: false, mayBlockify: false, absent: false, pull: 0, shiftX: 0, shiftY: 0, lift: 0, rise: 0, roomy: true, padding: 0, anchored: false, contains: false,
  doubtful: false, preserve: false,
};
/** A style that any further step towards hiding text takes over the limit. */
const NEARLY_HIDDEN: Style = { ...PAGE_STYLE, opacity: 0.2, fontSize: 4, color: null };
const OFF_SCREEN = -999;
/** Far enough to be off the screen when little comes before it. */
const MAYBE_OFF_SCREEN = -100;
/** How high a line is at least, in the size of its text. */
const LINE = 1.15;
/** Smaller moves are overlaps, as designs use them, so they count for half. */
const OVERLAP = -50;
const countMove = (move: number): number => Math.min(0, move <= OVERLAP ? move : move / 2);
/** Too narrow for more than a letter or two. */
const NARROW = 16;

function textPaint(style: Style): Paint | null {
  return style.textFill === undefined ? style.color : style.textFill;
}

function computeStyle(parent: Style, tag: string, declared: Declared): Style {
  if (!Object.keys(declared).length) {
    const contains = parent.blockifies || CELL_ELEMENTS.has(tag);
    return parent.blockifies || parent.mayBlockify || parent.pull || parent.lift || parent.padding || parent.anchored || parent.contains || contains || tag === "details"
      ? { ...parent, blockifies: false, mayBlockify: false, pull: 0, lift: 0, padding: 0, anchored: false, contains, roomy: parent.roomy && !parent.blockifies && !parent.mayBlockify && tag !== "details" }
      : parent;
  }
  const get = <K extends keyof Props>(prop: K) => declared[prop]?.value as Props[K] | undefined;
  const style: Style = { ...parent };

  style.fontSize = Math.max(0, Math.min(10_000, toPx(get("fontSize") ?? FONT_SIZES.inherit, parent.fontSize, parent.rootFontSize)));
  if (tag === "html") style.rootFontSize = style.fontSize;
  // Percentages are of a size we do not know, so take 600px, a usual width for mail.
  const px = (prop: BoxProp, missing = 0, full: number | "least" | "high" = 600) => {
    const length = get(prop);
    if (!length) return missing;
    if (typeof full === "number") return toPx(length, style.fontSize, style.rootFontSize, full);
    return length.calc ? extremes(length, style.fontSize, style.rootFontSize)[full] : toPx(length, style.fontSize, style.rootFontSize, full === "least" ? 300 : 1200);
  };
  /** The least that the size of the text or its lines comes to on any screen. */
  const smallest = (length?: Length | null, em = style.fontSize) => (length?.span ? length.span(em, style.rootFontSize, [em, em], [300, 4000])[0] : Infinity);
  style.doubtful ||= smallest(get("fontSize"), parent.fontSize) <= UNREADABLE_FONT_PX;
  style.opacity = parent.opacity * (get("opacity") ?? 1) * (get("filterOpacity") ?? 1);
  style.invisible = get("invisible") ?? parent.invisible;
  style.preserve = get("preserve") ?? parent.preserve;

  const position = get("position");
  const outOfFlow = position === "absolute" || position === "fixed";
  const ownDisplay = get("display") ?? "revert";
  // Table parts become blocks once they float, leave the flow or are items of a flex or grid container.
  const asBlock = outOfFlow || !!get("floats") || parent.blockifies;
  const tablePart = !asBlock && (ownDisplay === "revert" ? CELL_ELEMENTS.has(tag) || (TABLE_PARTS.has(tag) && tag !== "table") : /^table-(?!caption|column)/.test(ownDisplay));
  style.blockifies = ownDisplay === "contents" ? parent.blockifies : /(?:^|[ -])(?:flex|grid)$/.test(ownDisplay);
  // Browsers do not agree on what the old boxes do to table parts.
  style.mayBlockify = ownDisplay === "contents" ? parent.mayBlockify : /-box$/.test(ownDisplay);
  // Table parts grow to fit their content, whatever size they are given.
  const grows = (CELL_ELEMENTS.has(tag) || TABLE_PARTS.has(tag)) && (tablePart || /^(?:inline-)?table$/.test(ownDisplay) || (tag === "table" && ownDisplay === "revert"));
  const clips = !!get("clipsOverflow") && !grows;
  // A percentage height has nothing to be a percentage of, so only zero counts.
  const tall = (prop: BoxProp, missing: number, full?: number | "least" | "high") => (get(prop)?.unit === "%" && get(prop)!.n ? missing : px(prop, missing, full));
  const heightIn = (full?: number | "least" | "high") => Math.max(Math.min(tall("height", Infinity, full), tall("maxHeight", Infinity, full)), tall("minHeight", 0, full));
  const widthIn = (full: number | "least" | "high", auto = Infinity) => Math.max(Math.min(px("width", auto, full), px("maxWidth", Infinity, full)), px("minWidth", 0, full));
  // A calculation can give nothing on one screen and enough on another.
  const heights = (["least", "high"] as const).map((full) => heightIn(full) + px("paddingBottom"));
  const widths = (["least", "high"] as const).map((full) => widthIn(full) + px("paddingRight"));
  // The text starts after the top and left padding, so only the other two leave room for it.
  const cell = grows && !outOfFlow && CELL_ELEMENTS.has(tag);
  // Sizes and moves do nothing to an inline element, unless what surrounds it makes it a block.
  const inline = (tag === "span" || FORMATTING.has(tag)) && /^(?:inline|)$/.test(get("display") ?? "") && !outOfFlow;
  // Rows and cells have no margins.
  const margins = [px("marginLeft") + px("paddingLeft"), px("marginTop") + px("paddingTop")];
  const offsets = tablePart ? [0] : margins;
  if (outOfFlow || position === "relative") offsets.push(px("left"), px("top"), px("right"), px("bottom"));
  const blockGone = (clips && (Math.max(...heights) <= 1 || Math.max(...widths) <= 1)) || BLOCK_HIDERS.some((prop) => get(prop));
  style.gone ||= !!(
    get("display") === "none" || get("gone") || (/^table-column/.test(ownDisplay) && !asBlock) || Math.min(...offsets) <= OFF_SCREEN || (blockGone && !inline) ||
    (outOfFlow && get("clipRect")) || get("clipPath")
  );
  const scale = (get("scale") ?? 1) * (get("transformScale") ?? 1);
  // Nor do they to anything else shown inline or without a box.
  const unscaled = inline || (!asBlock && /^(?:inline|initial|unset|inline flow|ruby|ruby-text)$/.test(ownDisplay)) || ownDisplay === "contents";
  style.scale = finite(parent.scale * (get("zoom") ?? 1) * (unscaled ? 1 : scale));
  // What enlarges it may not apply, so it never makes up for what shrinks it.
  style.worstScale = finite(parent.worstScale * Math.min(1, get("zoom") ?? 1) * Math.min(1, scale));
  if (inline && (blockGone || px("textIndent") <= OFF_SCREEN)) style.doubtful = true;
  else if (get("textIndent") !== undefined) style.indent = px("textIndent");

  const color = get("color");
  const fill = get("textFill");
  if (color !== undefined && color !== "inherit") style.color = color;
  if (color !== undefined && color !== "inherit") style.doubtfulColors = get("doubtfulColors");
  else if (get("doubtfulColors")) style.doubtfulColors = distinctPaints(parent.doubtfulColors, get("doubtfulColors"));
  if (fill !== undefined && fill !== "inherit") style.doubtfulFills = get("doubtfulFills");
  else if (get("doubtfulFills")) style.doubtfulFills = distinctPaints(parent.doubtfulFills, get("doubtfulFills"));
  if (get("doubtfulInherit")) {
    style.doubtfulColors = distinctPaints(style.doubtfulColors, [...(parent.color ? [parent.color] : []), ...(parent.doubtfulColors ?? [])]);
    style.doubtful ||= !parent.color;
  }
  if (color !== undefined && color !== "inherit") style.unresolvedColor = color === null;
  if (fill !== undefined && fill !== "inherit") style.unresolvedFill = fill === null;
  if (fill !== undefined && fill !== "inherit") style.textFill = fill === "currentcolor" ? undefined : fill;
  style.recolored ||= !!get("recolored");
  const narrow = parent.zeroWidth && !outOfFlow;
  const cellGone = cell && get("maxWidth") !== undefined && px("maxWidth", Infinity) <= 0;
  style.zeroWidth = cellGone || !grows && (narrow ? widthIn(0, 0) : widthIn("least")) <= NARROW;
  style.zeroHeight = !grows && (!inline || asBlock) && heightIn("least") <= 4;
  const fixedHeight = Math.max(Math.min(tall("height", 0, "least"), tall("maxHeight", Infinity, "least")), tall("minHeight", 0, "least"));
  style.clipped = !grows && !inline && fixedHeight >= 16 ? false : clips || parent.clipped;
  const sliver = Math.min(...heights) <= 4 || Math.min(...widths) <= NARROW ||
    (["height", "maxHeight"] as const).some((prop) => get(prop)?.unit === "%" && (get(prop)!.n < 5 || parent.zeroHeight));
  style.doubtful ||= !!get("doubtful") || !!(clips && (sliver || style.zeroWidth)) || !!(cellGone && get("clipsOverflow")) || (parent.clipped && (style.zeroHeight || outOfFlow));
  style.doubtful ||= (parent.shrunk && style.zeroWidth) || ((!inline || asBlock) && Math.min(...offsets) <= MAYBE_OFF_SCREEN) || (asBlock && px("marginRight") <= MAYBE_OFF_SCREEN) || (tablePart && (Math.min(...margins) <= OFF_SCREEN || !!(get("clipsOverflow") && sliver)));
  if (!inline && Math.min(...widths) < Infinity && !style.zeroWidth) style.shrunk = false;
  else if (get("clipsOverflow")) style.shrunk ||= asBlock || CELL_ELEMENTS.has(tag) || TABLE_PARTS.has(tag) || /^(?:inline-|table)/.test(ownDisplay);
  const lineHeight = get("lineHeight");
  if (lineHeight !== undefined) {
    style.flat = !!lineHeight && (lineHeight.unit || lineHeight.calc ? toPx(lineHeight, style.fontSize, style.rootFontSize) : lineHeight.n * style.fontSize) <= style.fontSize * 0.3;
    style.flat ||= smallest(lineHeight) <= style.fontSize * 0.3;
    // It may be that of the parent after all.
    style.flat ||= !!lineHeight?.loose && parent.flat;
  }
  // Pushed out on the other side, it may be clipped there or need scrolling.
  const pushes = ["textIndent", "marginLeft", "marginTop", "paddingLeft", "paddingTop", ...(outOfFlow || position === "relative" ? ["left", "top"] as const : [])] as const;
  const textIndent = get("textIndent");
  style.doubtful ||= !!textIndent?.calc && extremes(textIndent, style.fontSize, style.rootFontSize).low <= MAYBE_OFF_SCREEN;
  style.doubtful ||= pushes.some((prop) => px(prop) >= -OFF_SCREEN || (!!get(prop)?.calc && extremes(get(prop)!, style.fontSize, style.rootFontSize).far) || (get(prop)?.unit === "%" && get(prop)!.n >= 100)) ||
    px("marginLeft") + px("paddingLeft") >= -OFF_SCREEN || px("marginTop") + px("paddingTop") >= -OFF_SCREEN ||
    ((outOfFlow || position === "relative") && (["right", "bottom"] as const).some((prop) => get(prop)?.unit === "%" && get(prop)!.n <= -100));
  style.absent ||= ownDisplay === "none";
  style.contains = asBlock || (!!get("clipsOverflow") && !inline && !/^(?:inline|initial|unset|inherit|contents|inline flow|ruby|ruby-text)$/.test(ownDisplay)) || tag === "table" || (CELL_ELEMENTS.has(tag) && tablePart) || /(?:flex|grid|box|table|table-cell|table-caption|inline-block|flow-root)$/.test(ownDisplay);
  // Room only makes up for a margin when its size is certain.
  const certain = (prop: BoxProp) => !(get(prop)?.calc || get(prop)?.loose || get(prop)?.unit === "%");
  const onScreens = (prop: BoxProp) => {
    const length = get(prop);
    if (!length?.calc) return [px(prop, 0, 0), px(prop, 0, 1200)];
    const { low, high } = extremes(length, style.fontSize, style.rootFontSize);
    return [low, high];
  };
  const spare = (prop: BoxProp) => (certain(prop) ? px(prop) : Math.min(0, ...onScreens(prop)));
  const room = (["height", "maxHeight", "minHeight"] as const).every(certain) ? Math.max(Math.min(px("height"), px("maxHeight", Infinity)), px("minHeight")) : 0;
  const pullY = spare("marginTop") + spare("paddingTop") + spare("marginBottom") + spare("paddingBottom") + room;
  const pullX = spare("marginLeft") + spare("paddingLeft") + spare("marginRight") + spare("paddingRight");
  const inRow = parent.blockifies || parent.mayBlockify || inline || /^(?:-webkit-)?inline|^(?:initial|unset|inherit|ruby)/.test(ownDisplay);
  const still = style.absent || tablePart || ((outOfFlow || !!get("floats")) && !((parent.blockifies || parent.mayBlockify) && !outOfFlow)) || ownDisplay === "contents";
  const upwards = still || (inline && !parent.blockifies && !parent.mayBlockify) ? 0 : pullY;
  style.pull = still ? 0 : countMove(Math.min(upwards, inRow ? pullX : 0));
  style.lift = Math.min(0, upwards);
  // Small moves add up from one element to the next.
  const most = (prop: BoxProp) => Math.max(...onScreens(prop));
  const shift = (own: number, start: BoxProp, end: BoxProp, margin: BoxProp, padding: BoxProp) => {
    // What an element is placed against may have no size of its own, and a margin that pulls it back may not apply.
    if (outOfFlow) return Math.min(own + spare(start), get(end) ? -most(end) - Math.max(0, most(margin)) - Math.max(0, most(padding)) : 0);
    if (position !== "relative") return own;
    // Which side wins depends on the direction of the text, and on whether the first is valid.
    const wins = start === "top" && get(start) && certain(start);
    return own + Math.min(spare(start), wins ? 0 : -most(end));
  };
  // Its own size may be anything, so nothing makes up for a share of it.
  const share = (prop: BoxProp) => (get(prop)?.unit === "%" ? get(prop)!.n : 0);
  const move = (props: readonly MoveProp[]) => {
    if (unscaled) return 0;
    const back = props.reduce((sum, prop) => sum + share(prop), 0);
    return Math.min(0, back) * 6 + props.reduce((sum, prop) => sum + (certain(prop) ? px(prop) : get(prop)!.calc ? Math.min(0, ...onScreens(prop)) : 0), 0);
  };
  style.shiftX += countMove(move(["transformX", "translateX"]) + shift(tablePart ? 0 : spare("marginLeft") + spare("paddingLeft"), "left", "right", "marginRight", "paddingRight"));
  const ownTop = tablePart || (inline && !asBlock) ? 0 : spare("marginTop") + spare("paddingTop");
  const down = shift(ownTop, "top", "bottom", "marginBottom", "paddingBottom");
  const moveY = move(["transformY", "translateY"]);
  style.shiftY += countMove(moveY + down);
  style.rise += Math.min(0, moveY + (outOfFlow && get("top") && certain("top") ? ownTop + px("top") : down));
  // Only plain blocks, tables and cells of the height of what they hold are sure to push down what comes after them.
  const plain = CELL_ELEMENTS.has(tag) || TABLE_PARTS.has(tag) ? ownDisplay === "revert" : /^(?:revert|block|flow-root|list-item)$/.test(ownDisplay);
  const lowLines = lineHeight && (lineHeight.calc || (lineHeight.unit ? toPx(lineHeight, style.fontSize, style.rootFontSize) : lineHeight.n * style.fontSize) < Math.min(16, style.fontSize));
  style.roomy &&= plain && !asBlock && !parent.mayBlockify && !get("height") && !get("maxHeight") && !lowLines && !get("doubtfulBox") && !get("sideBySide") && tag !== "details";
  style.padding = style.roomy && (CELL_ELEMENTS.has(tag) || (BLOCK_ELEMENTS.has(tag) && !TABLE_PARTS.has(tag))) ? Math.max(0, Math.max(0, spare("paddingTop")) + Math.min(0, tablePart ? 0 : spare("marginTop"))) : 0;
  style.anchored = outOfFlow && !!(get("top") || get("bottom"));
  // What it holds may move along, or run off the side of a float that has no width.
  style.doubtful ||= style.pull <= MAYBE_OFF_SCREEN || (!!get("floats") && style.zeroWidth) || (outOfFlow && !!get("mayPush"));
  const box = parent.mayBlockify && !asBlock ? { floats: { value: true, rank: 0 }, ...get("doubtfulBox") } : get("doubtfulBox");
  if (box) {
    const worst = computeStyle(parent, tag, { ...declared, doubtfulBox: undefined, ...box });
    style.doubtful ||= worst.gone || worst.doubtful;
    style.zeroWidth ||= worst.zeroWidth;
    style.zeroHeight ||= worst.zeroHeight;
    style.clipped ||= worst.clipped;
    style.shrunk ||= worst.shrunk;
    style.flat ||= worst.flat;
    style.mayBlockify ||= worst.blockifies || worst.mayBlockify;
    style.pull = Math.min(style.pull, worst.pull);
    style.shiftX = Math.min(style.shiftX, worst.shiftX);
    style.shiftY = Math.min(style.shiftY, worst.shiftY);
    style.lift = Math.min(style.lift, worst.lift);
    style.rise = Math.min(style.rise, worst.rise);
    style.roomy &&= worst.roomy;
    style.anchored ||= worst.anchored;
    style.doubtful ||= worst.indent <= OFF_SCREEN || worst.fontSize * worst.scale <= UNREADABLE_FONT_PX;
  }

  style.roomy &&= !style.gone && !style.absent && !style.doubtful && (get("zoom") ?? 1) >= 1;
  if (!style.roomy) style.padding = 0;

  const backgroundColor = get("backgroundColor");
  const image = get("backgroundImage");
  let background = parent.background;
  if (backgroundColor === null) background = undefined;
  else if (backgroundColor) background = over(backgroundColor, background);
  if (!get("clipsToText")) {
    style.background = background;
    if (backgroundColor && backgroundColor[3] >= 1 - VISIBLE_ALPHA) style.doubtfulBackgrounds = get("doubtfulBackgrounds");
    else if (get("doubtfulBackgrounds")) style.doubtfulBackgrounds = distinctPaints(parent.doubtfulBackgrounds, get("doubtfulBackgrounds"));
    style.covered = !!image || (parent.covered && !(backgroundColor && backgroundColor[3] >= 1 - VISIBLE_ALPHA));
  } else if ((backgroundColor !== undefined || image) && (textPaint(style)?.[3] ?? 1) <= VISIBLE_ALPHA) {
    // The background is painted through see-through letters.
    style[style.textFill === undefined ? "color" : "textFill"] = image ? null : background ?? null;
  }
  return style;
}

function boxHidden(style: Style): boolean {
  return style.gone || style.invisible || style.opacity <= VISIBLE_ALPHA || style.scale <= 0.01;
}

const UNREADABLE_FONT_PX = 1.6;

function textHidden(style: Style): boolean {
  if (boxHidden(style) || style.fontSize * style.scale <= UNREADABLE_FONT_PX || style.indent <= OFF_SCREEN) return true;
  // White text would already count as hidden, so any other colour can only match another background.
  if (style.recolored && style.background && !style.covered && !sameColor(style.background, WHITE)) return true;
  const paint = textPaint(style);
  if (!paint) return false;
  return paint[3] <= VISIBLE_ALPHA || (!style.covered && matchesBackground(style));
}

function matchesBackground(style: Style, paint = textPaint(style), background = style.background): boolean {
  return !!paint && !!background && sameColor(over(paint, background)!, background);
}

/** For text that is not hidden for certain, after elements that pull it so far. */
/** What the same margins move, and how much certainly stands above what comes next. */
interface Flow {
  pull: number;
  lift: number;
  above: number;
  /** What stood above it where it began. */
  base: number;
  /** Whether "above" has the line that is being written. */
  lineCounted: boolean;
}

const newFlow = (): Flow => ({ pull: 0, lift: 0, above: 0, base: 0, lineCounted: false });

/** Whether a line may be above the top of the page. */
function aboveThePage(style: Style, { lift, above }: Flow): boolean {
  return lift + style.rise < 0 && above + lift + style.rise <= -style.fontSize * LINE;
}

function mayBeHidden(style: Style, flow?: Flow): boolean {
  if (flow && aboveThePage(style, flow)) return true;
  if ((flow?.pull ?? 0) + Math.min(style.shiftX + Math.min(0, style.indent), style.shiftY) <= MAYBE_OFF_SCREEN) return true;
  if (style.flat && style.clipped) return true;
  // Some clients leave out what enlarges it.
  if (style.fontSize * Math.min(1, style.worstScale) <= UNREADABLE_FONT_PX) return true;
  if (style.doubtful || (style.textFill === undefined ? style.unresolvedColor : style.unresolvedFill) || !style.background || (style.covered && matchesBackground(style))) return true;
  const { doubtfulColors = [], doubtfulFills = [], doubtfulBackgrounds = [] } = style;
  if (Math.max(doubtfulColors.length, doubtfulFills.length, doubtfulBackgrounds.length) > MAX_DOUBTFUL_PAINTS) return true;
  const paints = style.textFill === undefined ? [...doubtfulFills, ...doubtfulColors] : doubtfulFills;
  return paints.some((paint) => matchesBackground(style, paint)) ||
    doubtfulBackgrounds.some((background) => [textPaint(style), ...paints].some((paint) => matchesBackground(style, paint, background)));
}

const LATIN1_ENTITIES =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo " +
  "frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve " +
  "Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute " +
  "ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const OTHER_ENTITIES =
  "amp & lt < gt > quot \" apos ' AMP & LT < GT > QUOT \" COPY © REG ® excl ! num # dollar $ percnt % lpar ( rpar ) ast * plus + comma , period . sol / " +
  "colon : semi ; equals = quest ? commat @ lsqb [ lbrack [ bsol \\ rsqb ] rbrack ] Hat ^ lowbar _ grave ` lcub { lbrace { verbar | vert | rcub } rbrace } " +
  "hellip … mdash — ndash – lsquo ‘ rsquo ’ sbquo ‚ ldquo “ rdquo ” bdquo „ lsaquo ‹ rsaquo › euro € trade ™ bull • dagger † Dagger ‡ permil ‰ prime ′ Prime ″ " +
  "larr ← uarr ↑ rarr → darr ↓ harr ↔ minus − ne ≠ le ≤ ge ≥ asymp ≈ infin ∞ radic √ sum ∑ check ✓ cross ✗ star ☆ starf ★ hearts ♥ phone ☎ numero № " +
  "OElig Œ oelig œ Scaron Š scaron š Yuml Ÿ fnof ƒ circ ˆ tilde ˜ Amacr Ā amacr ā Abreve Ă abreve ă Aogon Ą aogon ą Cacute Ć cacute ć Ccirc Ĉ ccirc ĉ Cdot Ċ cdot ċ " +
  "Ccaron Č ccaron č Dcaron Ď dcaron ď Dstrok Đ dstrok đ Emacr Ē emacr ē Edot Ė edot ė Eogon Ę eogon ę Ecaron Ě ecaron ě Gcirc Ĝ gcirc ĝ Gbreve Ğ gbreve ğ " +
  "Gdot Ġ gdot ġ Gcedil Ģ Hcirc Ĥ hcirc ĥ Hstrok Ħ hstrok ħ Itilde Ĩ itilde ĩ Imacr Ī imacr ī Iogon Į iogon į Idot İ imath ı inodot ı Jcirc Ĵ jcirc ĵ " +
  "Kcedil Ķ kcedil ķ Lacute Ĺ lacute ĺ Lcedil Ļ lcedil ļ Lcaron Ľ lcaron ľ Lstrok Ł lstrok ł Nacute Ń nacute ń Ncedil Ņ ncedil ņ Ncaron Ň ncaron ň " +
  "Omacr Ō omacr ō Odblac Ő odblac ő Racute Ŕ racute ŕ Rcaron Ř rcaron ř Sacute Ś sacute ś Scirc Ŝ scirc ŝ Scedil Ş scedil ş Tcedil Ţ tcedil ţ " +
  "Tcaron Ť tcaron ť Utilde Ũ utilde ũ Umacr Ū umacr ū Ubreve Ŭ ubreve ŭ Uring Ů uring ů Udblac Ű udblac ű Uogon Ų uogon ų Zacute Ź zacute ź Zdot Ż zdot ż " +
  "Zcaron Ž zcaron ž";
const ENTITIES = new Map<string, string>(words(LATIN1_ENTITIES).map((name, i) => [name, String.fromCharCode(160 + i)]));
const ENTITY_PAIRS = words(OTHER_ENTITIES);
for (let i = 0; i < ENTITY_PAIRS.length; i += 2) ENTITIES.set(ENTITY_PAIRS[i], ENTITY_PAIRS[i + 1]);
for (const name of words("nbsp ensp emsp thinsp Tab")) ENTITIES.set(name, " ");
for (const name of words("zwnj zwj shy lrm rlm")) ENTITIES.set(name, "");
ENTITIES.set("NewLine", "\n");

// Codes 0x80 to 0x9f in windows-1252. Node 20's own decoder reads them as control characters.
const WINDOWS_1252 = "€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ";

function fromCodePoint(code: number): string {
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
}

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+);?|#(\d+);?|([a-z][a-z0-9]*);)/gi, (whole, hex?: string, dec?: string, name?: string) => {
    if (name) return ENTITIES.get(name) ?? whole;
    const code = hex ? parseInt(hex, 16) : parseInt(dec!, 10);
    if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252[code - 0x80];
    return code > 0x10ffff ? whole : fromCodePoint(code);
  });
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ");
}

function visibleLength(text: string): number {
  return collapse(decodeEntities(text)).trim().length;
}

/** Outlook's conditional comments hold markup and settings, which hide nothing by themselves. */
function commentLength(text: string): number {
  if (!/^\s*(?:\[if\b|<!\[endif\])/i.test(text)) return visibleLength(text);
  const markup = text.replace(/^\s*\[if\b[^\]]*\]>/i, "").replace(/<(xml|style)\b[^]*?(?:<\/\1\s*>|$)/gi, " ");
  return visibleLength(markup.replace(/<[^<>]*(?:>|$)/g, " "));
}

type Attributes = Map<string, string>;
type Token =
  | { kind: "text"; text: string }
  | { kind: "comment"; text: string }
  | { kind: "raw"; tag: string; attrs: Attributes; text: string }
  | { kind: "open"; tag: string; attrs: Attributes }
  | { kind: "close"; tag: string };

/** Reads the tag whose name starts at pos, the way a browser does. Undefined when the input ends inside it. */
function readTag(html: string, pos: number): { tag: string; attrs: Attributes; end: number } | undefined {
  const find = (stop: RegExp, from: number) => {
    stop.lastIndex = from;
    return stop.test(html) ? stop.lastIndex - 1 : html.length;
  };
  let i = find(/[\t\n\f\r />]/g, pos);
  const tag = html.slice(pos, i).toLowerCase();
  const attrs: Attributes = new Map();
  for (;;) {
    i = find(/[^\t\n\f\r /]/g, i);
    if (i >= html.length) return undefined;
    if (html[i] === ">") return { tag, attrs, end: i + 1 };
    const nameEnd = find(/[\t\n\f\r />=]/g, i + 1);
    const name = html.slice(i, nameEnd).toLowerCase();
    let value = "";
    i = find(/[^\t\n\f\r ]/g, nameEnd);
    if (html[i] === "=") {
      i = find(/[^\t\n\f\r ]/g, i + 1);
      const quoted = html[i] === '"' || html[i] === "'";
      const start = quoted ? i + 1 : i;
      const end = quoted ? html.indexOf(html[i], start) : find(/[\t\n\f\r >]/g, i);
      if (end < 0) return undefined;
      value = html.slice(start, end);
      i = quoted ? end + 1 : end;
    }
    // Not white space to CSS, unlike what we show for them in text.
    if (!attrs.has(name)) attrs.set(name, decodeEntities(name === "style" ? value.replace(/&(?:nbsp|ensp|emsp|thinsp|zwnj|zwj|shy|lrm|rlm);/g, "\xa0") : value));
  }
}

function* tokenize(html: string): Generator<Token> {
  // Remembers the last hit, so a terminator that never appears is searched for once.
  const finder = (needle: string) => {
    let at = 0;
    return (from: number) => {
      if (at >= 0 && at < from) at = html.indexOf(needle, from);
      return at < 0 ? html.length : at;
    };
  };
  const commentEnd = finder("-->");
  const bangCommentEnd = finder("--!>");
  let pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt < 0) {
      yield { kind: "text", text: html.slice(pos) };
      return;
    }
    if (lt > pos) yield { kind: "text", text: html.slice(pos, lt) };

    if (html.startsWith("<!--", lt)) {
      const end = commentEnd(lt + 2);
      const bangEnd = bangCommentEnd(lt + 4);
      yield { kind: "comment", text: html.slice(lt + 4, Math.min(end, bangEnd)) };
      pos = bangEnd < end ? bangEnd + 4 : end + 3;
      continue;
    }
    const closing = html[lt + 1] === "/";
    const start = closing ? lt + 2 : lt + 1;
    if (!/[a-z]/i.test(html[start] ?? "")) {
      if (!closing && html[start] !== "!" && html[start] !== "?") {
        yield { kind: "text", text: "<" };
        pos = start;
        continue;
      }
      const gt = html.indexOf(">", start);
      const end = gt < 0 ? html.length : gt;
      const text = html.slice(start, end);
      if (!/^(?:!doctype|!\[(?:if|endif)|\?xml)/i.test(text)) yield { kind: "comment", text: text.replace(/^[!?]/, "") };
      pos = end + 1;
      continue;
    }
    const read = readTag(html, start);
    if (!read) {
      yield { kind: "comment", text: html.slice(start) };
      return;
    }
    const { tag, attrs } = read;
    pos = read.end;
    if (closing) {
      yield { kind: "close", tag };
    } else if (DROP_WITH_CONTENT.has(tag) || LITERAL_TEXT.has(tag)) {
      const closeRe = new RegExp("</" + tag + "(?=[\\t\\n\\f\\r />])", "gi");
      closeRe.lastIndex = pos;
      const end = closeRe.exec(html)?.index ?? html.length;
      yield { kind: "raw", tag, attrs, text: html.slice(pos, end) };
      pos = end;
    } else {
      yield { kind: "open", tag, attrs };
    }
  }
}

/** The rules of every stylesheet, and the attributes of every <html> and <body> tag, which apply to the whole page. */
function readPageSetup(html: string): { sheet: Stylesheet; roots: Record<"html" | "body", Attributes> } {
  const sheet: Stylesheet = { buckets: new Map(), bySelector: new Map(), ancestorKeys: new Set(), usesSiblings: false, ruleCount: 0 };
  const roots: Record<"html" | "body", Attributes> = { html: new Map(), body: new Map() };
  let templates = 0;
  for (const token of tokenize(html)) {
    if (token.kind === "open" && token.tag === "template") templates++;
    else if (token.kind === "close" && token.tag === "template") templates = Math.max(0, templates - 1);
    else if (templates) continue;
    else if (token.kind === "open" && (token.tag === "html" || token.tag === "body")) {
      const root = roots[token.tag];
      for (const [name, value] of token.attrs) if (!root.has(name)) root.set(name, value);
    } else if (token.kind === "raw" && token.tag === "style") {
      const media = mediaApplies(token.attrs.get("media") ?? "");
      if (media !== false && /^(?:text\/css)?$/i.test(token.attrs.get("type") ?? "")) parseStylesheet(token.text, sheet, media);
    }
  }
  return { sheet, roots };
}

interface OpenElement {
  tag: string;
  attrs: Attributes;
  id?: string;
  classes: Set<string>;
  /** What this element can be looked up by while it is open. */
  keys: string[];
  declared: Declared;
  style: Style;
  link?: { href: string; mark: number; textMark: number };
  firstChild: boolean;
  lastChild?: OpenElement;
  /** The element before it, kept only when a selector needs it. */
  previous?: OpenElement;
  open?: boolean;
  /** The same number for elements with the same tag and attributes. */
  signature?: number;
  /** Formatting elements from before it do not open again inside it. */
  marksFormatting?: boolean;
  /** How much text had been shown before it. */
  shownBefore: number;
  /** Shared by all elements that the same margins move. */
  flow: Flow;
  /** What stood above its content where it began. */
  start: number;
}

// Caps the work hostile markup could make quadratic: matching selectors and
// restyling open elements. Real mail stays far below it.
const WORK_BUDGET = 3_000_000;

export function htmlToVisibleText(html: string): VisibleText {
  const { sheet, roots } = readPageSetup(html);
  const stack: OpenElement[] = [];
  const openAt = new Map<string, number[]>();
  let budget = WORK_BUDGET;
  let hiddenChars = 0;
  let doubtfulChars = 0;
  let shownChars = 0;

  const out: string[] = [];
  let breaks = 0;
  let gap = "";
  let indented = false;
  let textWrites = 0;

  const write = (text: string) => {
    if (out.length && breaks) out.push(breaks > 1 ? "\n\n" : "\n");
    if (indented || (out.length && !breaks)) out.push(gap);
    out.push(text);
    breaks = 0;
    gap = "";
    indented = false;
  };
  const lineBreak = (total: number) => {
    breaks = total;
    gap = "";
    indented = false;
  };
  const writeCollapsed = (decoded: string) => {
    const text = collapse(decoded);
    const trimmed = text.trim();
    if (text.startsWith(" ")) gap ||= " ";
    if (!trimmed) return;
    write(trimmed);
    if (text.endsWith(" ")) gap = " ";
  };
  const writePreserved = (decoded: string) => {
    for (const [i, line] of decoded.replace(/\r\n?/g, "\n").split("\n").entries()) {
      if (i > 0) lineBreak(breaks + 1);
      const body = line.trimStart();
      if (body.length < line.length) {
        gap += line.slice(0, line.length - body.length);
        indented = true;
      }
      const trimmed = body.trimEnd();
      if (!trimmed) continue;
      write(trimmed);
      gap = body.slice(trimmed.length);
    }
  };

  const last = (key: string) => openAt.get(key)?.at(-1) ?? -1;

  const fits = ({ tag, id, classes, attrs, firstChild }: Compound, el: OpenElement): boolean => {
    budget -= 1 + classes.size + attrs.length;
    if ((tag && tag !== el.tag) || (id !== undefined && id !== el.id) || (firstChild && !el.firstChild)) return false;
    for (const cls of classes) if (!el.classes.has(cls)) return false;
    return attrs.every(([name, value]) => (value === undefined ? el.attrs.has(name) : el.attrs.get(name) === value));
  };

  // Matches parts[k] against an element at the given depth, and the parts before
  // it against what surrounds that element. Undefined means that no ancestor can
  // complete the match, so there is no point in trying the next one up.
  const matches = (parts: Compound[], k: number, el: OpenElement, depth: number): boolean | undefined => {
    if (budget <= 0 || !fits(parts[k], el)) return false;
    if (k === 0) return true;
    const { join } = parts[k];
    if (join === ">") return depth > 0 ? matches(parts, k - 1, stack[depth - 1], depth - 1) : undefined;
    if (join !== " ") {
      for (let sibling = el.previous; sibling; sibling = join === "~" ? sibling.previous : undefined) {
        const found = matches(parts, k - 1, sibling, depth);
        if (found !== false) return found;
      }
      return false;
    }
    const key = compoundKey(parts[k - 1]);
    const depths = key === "*" ? undefined : openAt.get(key) ?? [];
    for (let i = (depths ?? stack).length - 1; i >= 0; i--) {
      if (--budget <= 0) return false;
      const at = depths ? depths[i] : i;
      const found = at < depth && matches(parts, k - 1, stack[at], at);
      if (found !== false) return found;
    }
    return undefined;
  };

  const declaredFor = (el: OpenElement, keys: string[]): Declared => {
    const { tag, attrs } = el;
    const declared: Declared = {};
    const hint = setter(declared, HINT_RANK);
    if (attrs.has("hidden")) hint("display", "none");
    if (attrs.get("aria-hidden")?.trim().toLowerCase() === "true" || NEVER_RENDERED.has(tag)) hint("gone", true);
    // Shown only after a click, or at once by clients that do not know them.
    const parent = stack.at(-1);
    const closedDetails = parent?.tag === "details" && !parent.attrs.has("open") && !(tag === "summary" && el.firstChild);
    if (closedDetails || (tag === "dialog" && !attrs.has("open")) || attrs.has("popover")) hint("doubtful", true);
    if (tag === "pre" || LITERAL_TEXT.has(tag)) hint("preserve", true);
    if (tag === "a" && attrs.has("href")) hint("color", LINK_BLUE);
    if (tag === "table") hint("textIndent", null);
    if (tag === "font" && /^\s*[+-]?\d/.test(attrs.get("size") ?? "")) hint("fontSize", FONT_SIZES.medium);
    if (tag === "font" || tag === "body") hint("color", parseLegacyColor(attrs.get(tag === "font" ? "color" : "text")));
    if (BGCOLOR_ELEMENTS.has(tag)) {
      hint("backgroundColor", parseLegacyColor(attrs.get("bgcolor")));
      if (attrs.get("background")?.trim()) hint("backgroundImage", true);
    }

    for (const key of keys) {
      const bucket = sheet.buckets.get(key);
      if (!bucket) continue;
      for (const rule of bucket.rules) {
        if (budget <= 0) break;
        if (!matches(rule.parts, rule.parts.length - 1, el, stack.length)) continue;
        budget -= 8;
        mergeDeclared(declared, rule.declared);
      }
      if (budget <= 0) mergeDeclared(declared, bucket.worst);
    }
    const style = attrs.get("style");
    if (style) mergeDeclared(declared, parseDeclarations(style, INLINE_RANK));
    return declared;
  };

  const createElement = (tag: string, attrs: Attributes): OpenElement => {
    const parent = stack.at(-1);
    const previous = parent?.lastChild;
    const id = attrs.get("id");
    const classes = new Set((attrs.get("class") ?? "").split(/\s+/).filter(Boolean));
    const el: OpenElement = { tag, id, classes, attrs, keys: [tag], declared: {}, style: PAGE_STYLE, firstChild: !previous, shownBefore: shownChars, flow: newFlow(), start: 0 };
    if (sheet.usesSiblings) el.previous = previous;
    if (parent && (previous || parent.tag !== "body" || !METADATA.has(tag))) parent.lastChild = el;
    for (const [key, tags] of GROUPS) if (tags.has(tag)) el.keys.push(key);
    const names = id ? ["#" + id] : [];
    for (const cls of classes) names.push("." + cls);
    for (const name of attrs.keys()) names.push("[" + name);
    for (const name of names) if (sheet.ancestorKeys.has(name)) el.keys.push(name);
    el.declared = declaredFor(el, ["*", tag, ...names]);
    el.style = computeStyle(parent?.style ?? PAGE_STYLE, tag, el.declared);
    if (tag === "svg" || tag === "object") el.style.silent = true;
    return el;
  };

  const push = (el: OpenElement) => {
    for (const key of el.keys) {
      const depths = openAt.get(key);
      if (depths) depths.push(stack.length);
      else openAt.set(key, [stack.length]);
    }
    el.open = true;
    if (el.tag === "table" && /^(?:left|right)$/i.test(el.attrs.get("align")?.trim() ?? "")) el.style = { ...el.style, contains: true, roomy: false, padding: 0 };
    const flow = stack.at(-1)?.flow ?? newFlow();
    const above = el.style.anchored ? 0 : flow.above;
    const misplaced = (TABLE_PARTS.has(el.tag) && el.tag !== "table") || CELL_ELEMENTS.has(el.tag) || el.tag === "caption" ? last("@tableRoot") < 0 : el.tag === "form" && last("form") >= 0;
    // Cells that span rows need not make any of them higher.
    if (misplaced || outsideCells(el.tag) || (CELL_ELEMENTS.has(el.tag) && (el.attrs.get("rowspan") ?? "1").trim() !== "1")) countsRoom = false;
    endLine(el, flow);
    el.flow = el.style.contains ? { ...flow, above, base: above, lineCounted: false } : flow;
    if (countsRoom) el.flow.above += el.style.padding;
    el.start = el.flow.above;
    stack.push(el);
  };

  // Until the markup is such that a client may put it together in another way.
  let countsRoom = true;
  /** Whether a client moves this out of the table it is in. */
  const outsideCells = (tag: string) => TABLE_PARTS.has(stack.at(-1)?.tag ?? "") && !TABLE_PARTS.has(tag) && !CELL_ELEMENTS.has(tag) && !/^(?:caption|colgroup|col|style|script|template)$/.test(tag);
  const endLine = ({ tag, style }: OpenElement, flow: Flow) => {
    if (BLOCK_ELEMENTS.has(tag) && style.roomy) flow.lineCounted = false;
  };

  const leave = (el: OpenElement, { flow, start }: OpenElement) => {
    flow.pull += el.style.pull;
    flow.lift += el.style.lift;
    endLine(el, flow);
    if (el.flow === flow) return;
    // Only the highest of the cells side by side counts.
    const room = el.flow.above - el.flow.base;
    flow.above = CELL_ELEMENTS.has(el.tag) ? Math.max(flow.above, start + room) : flow.above + room;
  };

  const truncate = (depth: number): OpenElement[] => {
    const removed = stack.splice(depth);
    // From the inside out, so that each has all that it holds.
    for (const [i, el] of [...removed.entries()].reverse()) {
      el.open = false;
      const parent = removed[i - 1] ?? stack.at(-1);
      if (parent) leave(el, parent);
      for (const key of el.keys) openAt.get(key)!.pop();
    }
    for (let i = removed.length - 1; i >= 0; i--) if (removed[i].marksFormatting) while (formatting.length && formatting.pop());
    return removed;
  };

  const endLink = (el: OpenElement) => {
    const { link } = el;
    if (!link || textWrites === link.textMark) return;
    el.link = undefined;
    const limit = link.href.length + 2000;
    let label = "";
    for (let i = link.mark; i < out.length && i < link.mark + 50 && label.length < limit; i++) label += out[i].slice(0, limit);
    if (!label.includes(link.href)) out.push(" (" + link.href + ")");
  };

  let closedStyle = PAGE_STYLE;
  const close = (depth: number) => {
    closedStyle = stack[depth].style;
    truncate(depth).reverse().forEach(endLink);
  };

  // Formatting elements without an end tag so far. When something else closes
  // one, it opens again around what follows. Null marks where a cell begins.
  const formatting: Array<OpenElement | null> = [];
  const signatures = new Map<string, number>();

  /** False when elements stay closed that should have opened again. */
  const reopenFormatting = (): boolean => {
    let i = formatting.length;
    while (i > 0 && formatting[i - 1] && !formatting[i - 1]!.open && budget > 0) {
      i--;
      budget--;
    }
    for (; i < formatting.length; i++) {
      if (budget <= 0) return false;
      const closed = formatting[i]!;
      budget -= 8 + closed.keys.length;
      const parent = stack[stack.length - 1];
      const el: OpenElement = { ...closed, lastChild: undefined, style: computeStyle(parent.style, closed.tag, closed.declared) };
      if (closed.link) el.link = { href: closed.link.href, mark: out.length, textMark: textWrites };
      parent.lastChild = el;
      formatting[i] = el;
      push(el);
    }
    return formatting.at(-1)?.open !== false;
  };

  const addFormatting = (el: OpenElement) => {
    const signature = el.tag + JSON.stringify([...el.attrs]);
    if (!signatures.has(signature)) signatures.set(signature, signatures.size);
    el.signature = signatures.get(signature);
    // Whether these open again after an unfinished <svg> or <select> differs between clients.
    if (["svg", "math", "select"].some((outer) => last(outer) >= 0) && Object.keys(el.declared).length) el.declared = { ...el.declared, doubtful: { value: true, rank: 0 } };
    // Browsers keep only the last three that are the same.
    let same = 0;
    for (let i = formatting.length - 1; i >= 0 && formatting[i] && budget > 0; i--) {
      budget--;
      if (formatting[i]!.signature === el.signature && ++same === 3) {
        formatting.splice(i, 1);
        break;
      }
    }
    formatting.push(el);
  };

  const formattingIndex = (tag: string): number => {
    for (let i = formatting.length - 1; i >= 0 && formatting[i] && budget > 0; i--) {
      budget--;
      if (formatting[i]!.tag === tag) return i;
    }
    return -1;
  };

  const closeFormatting = (tag: string) => {
    const index = formattingIndex(tag);
    if (index >= 0 && !formatting[index]!.open) {
      formatting.splice(index, 1);
      return;
    }
    const depth = last(tag);
    if (depth < 0 || depth < last("@scope")) return;
    const blocks = openAt.get("@special")!;
    const contained = blocks[blocks.length - 1] < depth;
    // Browsers give up after moving eight blocks out of the element.
    if (!contained && (budget <= 0 || (blocks.length > 8 && blocks[blocks.length - 9] > depth))) return;
    if (formatting[index] === stack[depth]) formatting.splice(index, 1);
    if (contained) return close(depth);
    countsRoom = false;
    const [target, ...inside] = truncate(depth);
    closedStyle = target.style;
    endLink(target);
    // Browsers move the element into the block, where it overrules what the block declares.
    const block = inside.find((el) => SPECIAL.has(el.tag))!;
    const moved = computeStyle(block.style, target.tag, target.declared);
    if (textHidden(moved) || mayBeHidden(moved)) doubtfulChars += shownChars - block.shownBefore;
    // What comes after the last block is closed, and opens again if it is a formatting element.
    const kept = inside.map((el) => SPECIAL.has(el.tag)).lastIndexOf(true) + 1;
    inside.splice(kept).reverse().forEach(endLink);
    for (const el of inside) {
      budget -= 8 + el.keys.length;
      el.style = computeStyle(stack[stack.length - 1].style, el.tag, el.declared);
      push(el);
    }
  };

  const closeIfOpen = (key: string, barrier: string) => {
    const depth = last(key);
    if (depth >= 0 && depth >= last(barrier)) close(depth);
  };

  const clearToTable = (depth: number) => {
    if (depth + 1 < stack.length) close(depth + 1);
  };

  const endTag = (tag: string) => {
    if (tag === "html" || tag === "body" || tag === "head") return;
    if (tag === "br") startTag("br", new Map());
    else if (FORMATTING.has(tag)) closeFormatting(tag);
    else if (HEADINGS.has(tag)) closeIfOpen("@heading", "@scope");
    else if (tag === "p") closeIfOpen("p", "@button");
    else if (tag === "li") closeIfOpen("li", "@list");
    else if (tag === "table" || tag === "template") closeIfOpen(tag, "template");
    else if (TABLE_PARTS.has(tag) || CELL_ELEMENTS.has(tag) || tag === "caption") closeIfOpen(tag, "@tableRoot");
    else closeIfOpen(tag, SPECIAL.has(tag) ? "@scope" : "@special");
  };

  // Closes what a start tag ends implicitly, such as an open <p> before a <div>.
  const beforeStart = (tag: string) => {
    const table = last("@tableRoot");
    if (tag === "tr") {
      if (table < 0) return closeIfOpen("tr", "tr");
      clearToTable(last("@sectionRoot"));
      if (stack[stack.length - 1].tag === "table") push(createElement("tbody", new Map()));
    } else if (CELL_ELEMENTS.has(tag)) {
      if (table < 0) return closeIfOpen("@cell", "tr");
      clearToTable(last("@rowRoot"));
      if (stack[stack.length - 1].tag !== "tr") {
        beforeStart("tr");
        push(createElement("tr", new Map()));
      }
    } else if (/^(?:tbody|thead|tfoot|caption|colgroup)$/.test(tag)) {
      if (table >= 0) clearToTable(table);
    } else if (tag === "a") {
      if (last("a") > last("@marker") || formattingIndex("a") >= 0) closeFormatting("a");
    } else if (BLOCK_ELEMENTS.has(tag)) {
      // These end an unclosed <svg>, which would otherwise swallow the message.
      if (last("svg") > last("desc") && /^(?:br|center|div|h\d|p|table)$/.test(tag)) close(last("svg"));
      if (tag === "table" && last("table") > last("@cellOrCaption")) close(last("table"));
      if (tag === "li") closeIfOpen("li", "@listStop");
      if (tag === "dd" || tag === "dt") closeIfOpen("@term", "@listStop");
      if (tag !== "br") closeIfOpen("p", "@button");
      if (HEADINGS.has(tag) && HEADINGS.has(stack[stack.length - 1].tag)) close(stack.length - 1);
    }
  };

  const emitText = (raw: string) => {
    const complete = (TABLE_PARTS.has(stack[stack.length - 1].tag) && !/[^ \t\n\r\f]/.test(raw)) || reopenFormatting();
    const { style, tag, attrs, flow } = stack[stack.length - 1];
    if (textHidden(style)) {
      if (!style.silent) hiddenChars += visibleLength(raw);
      return;
    }
    if (!complete || mayBeHidden(style, flow) || (tag === "details" && !attrs.has("open"))) doubtfulChars += visibleLength(raw);
    // Each line counts once, whatever its size.
    else if (outsideCells("") && /[^ \t\n\r\f]/.test(raw)) countsRoom = false;
    else if (countsRoom && style.roomy && !flow.lineCounted && /[^ \t\n\r\f]/.test(decodeEntities(raw))) {
      flow.above += Math.min(16, style.fontSize);
      flow.lineCounted = true;
    }
    const before = out.length;
    (style.preserve ? writePreserved : writeCollapsed)(decodeEntities(raw));
    if (out.length > before) textWrites++;
    shownChars += visibleLength(raw);
  };

  const emitImage = ({ attrs, declared, style }: OpenElement) => {
    const parent = stack[stack.length - 1];
    const alt = collapse(attrs.get("alt") ?? "").trim();
    if (!alt) return;
    const tiny = (["width", "height"] as const).some((side) => {
      const size = declared[side]?.value ?? parseLength((attrs.get(side) ?? "").trim());
      return !!size && toPx(size, 16, 16, 600) * Math.min(1, style.scale) <= 1;
    });
    const varies = (["width", "height", "maxWidth", "maxHeight"] as const).some((side) => {
      const size = declared[side]?.value;
      return !!size?.calc && extremes(size, style.fontSize, style.rootFontSize).least <= 1;
    });
    if (tiny) {
      hiddenChars += alt.length;
      return;
    }
    if (style.doubtful || varies || aboveThePage(style, parent.flow) || parent.flow.pull + Math.min(style.shiftX, style.shiftY) <= MAYBE_OFF_SCREEN) doubtfulChars += alt.length;
    write("[image: " + alt + "]");
  };

  const startTag = (tag: string, attrs: Attributes) => {
    beforeStart(tag);
    if (tag === "html" || tag === "head" || tag === "body") return;
    if (!OUTSIDE_FORMATTING.has(tag)) reopenFormatting();
    const el = createElement(tag, attrs);
    if (!boxHidden(el.style)) {
      if (tag === "br") lineBreak(breaks + 1);
      else if (BLOCK_ELEMENTS.has(tag)) lineBreak(Math.max(breaks, 1));
      else if (CELL_ELEMENTS.has(tag) && !breaks) gap = "  ";
      else if (tag === "img") emitImage(el);
      else if (tag === "a") {
        const href = (attrs.get("href") ?? "").replace(/[\t\n\r]/g, "").trim();
        if (/^(https?:|mailto:)/i.test(href)) el.link = { href, mark: out.length, textMark: textWrites };
      }
    }
    if (VOID_ELEMENTS.has(tag)) {
      leave(el, stack[stack.length - 1]);
      return;
    }
    push(el);
    if (FORMATTING.has(tag)) addFormatting(el);
    el.marksFormatting = MARKERS.has(tag);
    if (el.marksFormatting) formatting.push(null);
  };

  push(createElement("html", roots.html));
  push(createElement("body", roots.body));
  let startsPre = false;
  for (const token of tokenize(html)) {
    const first = startsPre;
    startsPre = token.kind === "open" && token.tag === "pre";
    if (token.kind === "text") {
      emitText(first ? token.text.replace(/^\r?\n/, "") : token.text);
    } else if (token.kind === "comment") {
      hiddenChars += commentLength(token.text);
    } else if (token.kind === "open") {
      startTag(token.tag, token.attrs);
    } else if (token.kind === "raw") {
      if (LITERAL_TEXT.has(token.tag)) {
        startTag(token.tag, token.attrs);
        emitText(token.text);
      } else {
        createElement(token.tag, token.attrs);
        if (COUNTED_WHEN_DROPPED.has(token.tag)) hiddenChars += visibleLength(token.text.replace(/<[^<>]*>/g, " "));
      }
    } else if (token.kind === "close") {
      closedStyle = stack[stack.length - 1].style;
      endTag(token.tag);
      if (boxHidden(closedStyle)) continue;
      if (BLOCK_ELEMENTS.has(token.tag)) lineBreak(Math.max(breaks, 1));
      else if (CELL_ELEMENTS.has(token.tag) && !breaks) gap = "  ";
    }
  }
  truncate(0).reverse().forEach(endLink);

  return { text: out.join("").trimEnd(), hiddenChars, doubtfulChars };
}
