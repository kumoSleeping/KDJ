import type { VisualizerFeatureTimeline, VisualizerFeatureFrame } from "../types/audioVisualizer";
import { defaultVisualizerTransform, featureFrameCount, featureValue } from "./audioVisualizerScene";
import { fitVisualizerImage, visualizerCanvas, type VisualizerImage } from "./audioVisualizerImage";
import { beatLevel, beatPulseIndex, GLOW_REST, PULSES_PER_CYCLE, songBeat, type SongBeat } from "./songColorBeat";
import { inkOnGround, inkTone, lightColours, parseHex, relativeLuminance, songColorPalette, toneOf } from "./songColorPalette";
import { extractStudioPalette, type StudioPalette } from "./visualizerStudioPalette";
import { clamp, lyricIndex, parseVisualizerLyrics, prepareStudioMotion, sampleStudioFeatures, sampleStudioMotion, studioBeatGrid, studioClock, studioDuration, studioFeatureTrack, studioPercentile, STUDIO_CREDITS, STUDIO_CREDIT_LABELS, STUDIO_FONTS, validateVisualizerProject, type LyricLine, type StudioMotion, type VisualizerProject } from "./visualizerStudio";

const LYRIC_ACTIVE_SCALE = 1.2;
const LYRIC_PREVIEW_SCALE = .88;
const PREVIEW_SHADOW_STEPS = [[2, .046], [1, .17], [.5, .34]] as const;
const CANVAS_COLOR = "#ecf1eb";
/** Analysis bands are log magnitudes (-60..0 dB). This is how steeply a bar's height falls
 * below the loudest band: at 5.5 a band 30 dB down stood at 6 % and only the few loudest
 * bars rose from the rail; at 3.2 it stands at 17 % and the body of the spectrum is seen. */
const SPECTRUM_CONTRAST = 3.2;
/** Music has less energy the higher the band; the top of the range is lifted by this much. */
const SPECTRUM_TILT = .2;
/** How much of a bar's length the kick carries: bars stand at 90 % and reach 120 % on a hit. */
const SPECTRUM_KICK = .3;
/** A title stays on one line down to this share of its size, then takes a second line. */
const TITLE_ONE_LINE = .72;
/** A bracketed tail or a "feat." under its title, as a share of the title's size. */
const TITLE_TAIL = .55;
const TITLE_TAIL_AT = /\s*[(\uff08\[\u3010]|\s+(?=(?:feat|ft)\.?\s)/iu;
/** From one line of a title to the next, and to a tail under it, as shares of the lower line's size. */
const TITLE_LEADING = 1.22;
const TITLE_TAIL_LEADING = 1.45;
/** The steps of ink between the light one and the deep one along the arc. */
const ARC_INK_STEPS = 12;
/** The luminance of the picture under a bar at which its ink starts to leave white, and at
 * which it has become the cover's colour. White is kept up to about 0.4, the middle of the two. */
const ARC_INK_FROM = .3;
const ARC_INK_TO = .52;
/** The arc is of one ink. It is the cover's colour when this share of its bars stand on a part
 * of the picture too pale for white, and white otherwise. */
const ARC_INK_PALE = .4;
const ARC_INK_PALE_SHARE = .3;
/** How far along the way to the other ink a bar may go for the place it stands on: a white
 * arc takes on a light tint of the colour over a pale patch, a coloured arc goes lighter over
 * a dark one. Never the whole way: an arc that is white here and the full colour there is cut
 * in two. */
const ARC_INK_TINT = .45;
const ARC_INK_LIFT = .4;

interface RollingLyric extends LyricLine { start: number; end: number }
interface LyricCard { canvas: HTMLCanvasElement }
interface DiscLayers { back: HTMLCanvasElement; front: HTMLCanvasElement; x: number; y: number }
interface ClockLayer { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D; key: string; top: number }
interface LyricViewport {
  canvas: HTMLCanvasElement; context: CanvasRenderingContext2D; mask: CanvasGradient;
  top: number; padding: number; leadY: number; gap: number; size: number; cardHeight: number; fullHeight: number;
  settledKey?: string;
}
/** What a mark is drawn in on the picture under it, and the edge that sets it off: light ink
 * with a dark edge, or on a pale picture dark ink with a light one. `edge` is "r,g,b". */
interface StudioInk { color: string; edge: string; light: boolean }
/** One step of the arc's ink, the strength of its edge, and the bars that take it. */
interface ArcInk { color: string; edge: string; strength: number; bars: number[] }
interface TitleRow { text: string; size: number; weight: string }
/** A title laid out: its rows, and its height from the top of the first to the last baseline. */
interface TitleBlock { rows: TitleRow[]; height: number }
/** The lights of one half of the picture. They are laid on as colour, never added as light: a
 * colour laid on a picture makes it no lighter than the colour is, where an added light turned
 * every bright patch it fell on white. Only the mist, which does not pulse, is still light on
 * a picture dark enough to show it. */
interface StudioGlow { lights: HTMLCanvasElement[]; mist: HTMLCanvasElement; wash: HTMLCanvasElement; tint: string; mistBlend: GlobalCompositeOperation }
/** A picture is pale from this mean luminance up. */
const PALE_GROUND = .4;
/** The song's pulse in one frame. `hit` 0..1 is how far it is out, already scaled by how loud
 * the song is there and by the project's 律动; `lead` is the light it falls on, -1 for all of
 * them; `kick` 0..1 is the low end's own movement, for the bars. */
interface StudioRhythm { hit: number; lead: number; kick: number }
export interface PreparedStudio {
  project: VisualizerProject; timeline: VisualizerFeatureTimeline; motion: StudioMotion[]; lyrics: LyricLine[];
  left: HTMLCanvasElement; reflection: HTMLCanvasElement; leftWidth: number;
  right: HTMLCanvasElement; rightX: number; disc: HTMLCanvasElement; cover: HTMLCanvasElement;
  rightGlow: StudioGlow; leftGlow: StudioGlow; beat: SongBeat;
  arcInks: ArcInk[]; leftInk: StudioInk; energyTrace: Float32Array; spectrumScale: number;
  palette: StudioPalette; leftShade: StudioPalette["shade"]; rail: HTMLCanvasElement; railX: number; information: HTMLCanvasElement;
  arcBars: { point: [number, number, number, number]; frequency: number; envelope: number }[];
  arcBarWidth: number; arcLengths: Float64Array; discLayers: DiscLayers | null; clockLayer: ClockLayer | null;
  lyricCards: Map<number, LyricCard>; lyricFlow: RollingLyric[]; lyricViewport: LyricViewport | null;
  contentScale: number; watermark: HTMLCanvasElement | null;
  features: VisualizerFeatureFrame; smallValues: Float64Array; smallSmooth: Float64Array;
  preview: boolean;
}
const imageLayers = new WeakMap<VisualizerImage, Map<string, HTMLCanvasElement>>();
function cachedLayer(image: VisualizerImage, key: unknown[], render: () => HTMLCanvasElement): HTMLCanvasElement {
  let layers = imageLayers.get(image);
  if (!layers) { layers = new Map(); imageLayers.set(image, layers); }
  const id = JSON.stringify(key), cached = layers.get(id);
  if (cached) { layers.delete(id); layers.set(id, cached); return cached; }
  const layer = render(); layers.set(id, layer);
  // Bound retained textures even while dragging, resizing or changing presets.
  // One complete scene uses twelve layers, including the two small disc caches and the two
  // small renderings the waveform's ink is read from.
  if (layers.size > 12) layers.delete(layers.keys().next().value!);
  return layer;
}
const timelineData = new WeakMap<VisualizerFeatureTimeline, { motion: StudioMotion[]; energyTrace: Float32Array; spectrumScale: number }>();
function prepareTimeline(timeline: VisualizerFeatureTimeline) {
  const cached = timelineData.get(timeline); if (cached) return cached;
  const count = featureFrameCount(timeline), rms = studioFeatureTrack(timeline, timeline.bands + 1);
  const rmsReference = Math.max(.025, studioPercentile(rms.slice(), .95));
  const loudest = Float32Array.from({ length: count }, (_, i) => { let m = 0; for (let b = 0; b < timeline.bands; b++) m = Math.max(m, featureValue(timeline, i, b)); return m; });
  const peak = studioPercentile(loudest, .95);
  const spectrumScale = .85 / Math.max(.25, Math.expm1(peak * SPECTRUM_CONTRAST) / Math.expm1(SPECTRUM_CONTRAST));
  const follow = 1 - Math.exp(-6 / timeline.fps); let baseline = 0;
  // AC energy, not fabricated PCM or a clipped, filled volume meter.
  const energyTrace = rms.map(value => {
    baseline += (value - baseline) * follow;
    return Math.tanh((value - baseline) / rmsReference * 6.5);
  });
  const result = { motion: prepareStudioMotion(timeline), energyTrace, spectrumScale };
  timelineData.set(timeline, result); return result;
}
const lightSprites = new Map<string, HTMLCanvasElement>();
/** One sprite per colour and kind; a song's and the last song's are all that is kept. */
function lightSprite(color: string, mist: boolean, heart: number): HTMLCanvasElement {
  const key = `${mist ? "mist" : "light"}:${color}:${heart}`, cached = lightSprites.get(key);
  if (cached) { lightSprites.delete(key); lightSprites.set(key, cached); return cached; }
  const sprite = lightTexture(mist, color, heart); lightSprites.set(key, sprite);
  if (lightSprites.size > 28) lightSprites.delete(lightSprites.keys().next().value!);
  return sprite;
}
/** One half's lights from the cover's colours as 歌曲色彩 reads them (songColorPalette.ts): a
 * light for each of the field's four masses, the mist and the wash in its glow. */
function studioGlow(field: ReturnType<typeof songColorPalette>, pale: boolean): StudioGlow {
  // A tone light enough to glow on a dark picture, and on a pale one a pastel: a deeper tone
  // there reads as a stain.
  const glow = toneOf(field.glow, pale ? .84 : .74, .17, 1.6);
  return {
    lights: lightColours(field, pale ? .83 : .74, pale ? .15 : .19).map(color => lightSprite(color, false, 0)),
    mist: lightSprite(toneOf(field.glow, .86, .1), true, pale ? 0 : .6),
    wash: lightSprite(glow, false, 0),
    tint: glow,
    mistBlend: pale ? "source-over" : "screen",
  };
}
interface Ground { luminance: Float32Array; width: number; height: number }
const grounds = new WeakMap<HTMLCanvasElement, Ground>();
/** The relative luminance of every pixel of a small baked layer, over the canvas colour where
 * the layer is clear: what a mark drawn on it lies on. Read once per layer. */
function groundOf(layer: HTMLCanvasElement): Ground {
  const known = grounds.get(layer); if (known) return known;
  const { width, height } = layer, probe = visualizerCanvas(width, height), c = probe.getContext("2d", { willReadFrequently: true })!;
  c.fillStyle = CANVAS_COLOR; c.fillRect(0, 0, width, height); c.drawImage(layer, 0, 0);
  const pixels = c.getImageData(0, 0, width, height).data, luminance = new Float32Array(width * height);
  for (let i = 0; i < luminance.length; i++) luminance[i] = relativeLuminance([pixels[i * 4], pixels[i * 4 + 1], pixels[i * 4 + 2]]);
  const ground = { luminance, width, height }; grounds.set(layer, ground); return ground;
}
/** Its mean over a box, as much of the box as lies on the layer. */
function groundLuminance(ground: Ground, x: number, y: number, width: number, height: number): number {
  const left = clamp(Math.floor(x), 0, ground.width - 1), top = clamp(Math.floor(y), 0, ground.height - 1);
  const right = clamp(Math.ceil(x + width), left + 1, ground.width), bottom = clamp(Math.ceil(y + height), top + 1, ground.height);
  let sum = 0;
  for (let row = top; row < bottom; row++) for (let column = left; column < right; column++) sum += ground.luminance[row * ground.width + column];
  return sum / ((right - left) * (bottom - top));
}
function studioInk(accent: string, ground: number): StudioInk {
  const ink = inkOnGround(accent, ground);
  return { ...ink, edge: ink.light ? "6,26,40" : "255,255,255" };
}
export async function loadStudioImages(blobs: Blob[]): Promise<HTMLImageElement[]> {
  if (blobs.length < 1 || blobs.length > 3) throw new Error("需要一至三张图片");
  return Promise.all(blobs.map(blob => new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(blob), image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); if (!image.naturalWidth || image.naturalWidth * image.naturalHeight > 32_000_000) reject(new Error("图片超过 3200 万像素")); else resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error("图片无法解码，请使用 PNG / JPEG / WebP / BMP")); };
    image.src = url;
  })));
}
function fitStudioPicture(image: VisualizerImage, transform: Parameters<typeof fitVisualizerImage>[1], width: number, height: number, fit = "cover"): HTMLCanvasElement {
  const iw = "naturalWidth" in image ? image.naturalWidth : image.width;
  const ih = "naturalHeight" in image ? image.naturalHeight : image.height;
  if (fit === "cover" || (fit === "auto" && iw / ih >= .85)) return fitVisualizerImage(image, transform, width, height);
  const canvas = visualizerCanvas(width, height);
  const c = canvas.getContext("2d")!;
  const angle = transform.rotation_deg * Math.PI / 180, co = Math.abs(Math.cos(angle)), si = Math.abs(Math.sin(angle));
  // A little safe margin keeps a complete portrait inside the independently
  // moving panel. The user can still zoom and move it intentionally.
  const scale = .94 * Math.min(width / (iw * co + ih * si), height / (iw * si + ih * co)) * transform.zoom;
  c.imageSmoothingEnabled = true; c.imageSmoothingQuality = "high";
  c.save(); c.translate(width / 2 + (.5 - transform.focus_x) * width * .5, height / 2 + (.5 - transform.focus_y) * height * .5);
  c.rotate(angle); c.scale(transform.mirror_x ? -1 : 1, transform.mirror_y ? -1 : 1);
  if (transform.blur) c.filter = `blur(${transform.blur}px)`;
  c.drawImage(image, -iw * scale / 2, -ih * scale / 2, iw * scale, ih * scale);
  c.restore();
  return canvas;
}

/** Small baked sprites keep diffusion soft without full-resolution per-frame filters.
 * A light is `color` in its halo and, by `heart`, white toward its middle. */
function lightTexture(mist: boolean, color: string, heart: number): HTMLCanvasElement {
  const canvas = visualizerCanvas(384, 384);
  const c = canvas.getContext("2d")!, rgb = parseHex(color) ?? [255, 255, 255];
  const toward = (white: number) => rgb.map(channel => Math.round(channel + (255 - channel) * white)).join(",");
  const lobes = mist ? [[.37, .48, .34, .34], [.60, .42, .29, .30], [.51, .63, .30, .26], [.66, .59, .22, .20], [.29, .38, .21, .18]] : [[.5, .5, .49, 1]];
  for (const [x, y, radius, alpha] of lobes) {
    const g = c.createRadialGradient(x * 384, y * 384, 0, x * 384, y * 384, radius * 384);
    g.addColorStop(0, `rgba(${toward(.94 * heart)},${alpha})`);
    g.addColorStop(.22, `rgba(${toward(.78 * heart)},${alpha * .86})`);
    g.addColorStop(.50, `rgba(${toward(.3 * heart)},${alpha * .40})`);
    g.addColorStop(.82, `rgba(${toward(0)},${alpha * .08})`);
    g.addColorStop(1, `rgba(${toward(0)},0)`);
    c.fillStyle = g; c.fillRect(0, 0, 384, 384);
  }
  return canvas;
}

/** Preview may use a smaller backing store; export always omits previewWidth.
 * Geometry/time/color stay shared. Expensive immutable layers survive text/color edits. */
export function prepareStudio(project: VisualizerProject, images: VisualizerImage[], timeline: VisualizerFeatureTimeline, previewWidth?: number): PreparedStudio {
  validateVisualizerProject(project);
  if (images.length !== project.scene.images.length || !featureFrameCount(timeline)) throw new Error("图片或音频尚未准备完成");
  const p = structuredClone(project), scale = previewWidth ? Math.min(1, previewWidth / p.scene.canvas.width) : 1;
  p.scene.canvas.width = Math.max(2, Math.round(p.scene.canvas.width * scale));
  p.scene.canvas.height = Math.max(2, Math.round(p.scene.canvas.height * scale));
  p.scene.left.blur *= scale; p.scene.right.blur *= scale;
  const { width: w, height: h } = p.scene.canvas;
  const source = images[p.scene.right.image], palette = extractStudioPalette(source);
  if ((p.look.accentMode ?? "image") === "image") p.look.accent = palette.accent;
  const arc = studioArc(p), rightX = Math.floor(arc.cx - arc.radius), leftWidth = Math.ceil(p.scene.arc.position * w);
  const backingSize = Math.ceil(Math.hypot(leftWidth, h) * 1.04), leftSource = images[p.scene.left.image];
  const leftShade = extractStudioPalette(leftSource).shade;
  const left = cachedLayer(leftSource, ["left", p.scene.left, backingSize, p.look.leftFit], () => fitStudioPicture(leftSource, p.scene.left, backingSize, backingSize, p.look.leftFit || "cover"));
  const reflection = cachedLayer(leftSource, ["reflection", p.scene.left, leftWidth, h, p.look.leftFit, scale], () => {
    const layer = fitStudioPicture(leftSource, { ...p.scene.left, rotation_deg: p.scene.left.rotation_deg - 180, mirror_x: !p.scene.left.mirror_x, blur: Math.max(4 * scale, p.scene.left.blur * 1.6) }, leftWidth, h, p.look.leftFit || "cover");
    const rc = layer.getContext("2d")!, mask = rc.createLinearGradient(0, 0, 0, h);
    mask.addColorStop(0, "rgba(0,0,0,.08)"); mask.addColorStop(.45, "rgba(0,0,0,.55)"); mask.addColorStop(1, "rgba(0,0,0,.9)");
    rc.globalCompositeOperation = "destination-in"; rc.fillStyle = mask; rc.fillRect(0, 0, leftWidth, h); rc.globalCompositeOperation = "source-over";
    return layer;
  });
  const right = cachedLayer(source, ["right", p.scene.right, w - rightX, h, p.look.rightFit], () => fitStudioPicture(source, p.scene.right, w - rightX, h, p.look.rightFit || "auto"));
  const contentScale = clamp(rightX / w / .51, .2, 1.35);
  const size = Math.max(2, Math.round(Math.min(w, h) * p.scene.disc.size * Math.min(1, contentScale))), discSource = images[p.scene.disc.image];
  // Anchor the entire sleeve/disc group to the album's left gutter, not a
  // separately remembered disc center. Size/aspect changes must not push the
  // sleeve off the left edge. Rotation below remains local to the disc center.
  p.scene.disc.x = (w * .035 * contentScale + size * (p.scene.disc.mode === "cover" ? .86 : .51)) / w;
  if (!p.text.showAlbum || !p.text.visible) p.scene.disc.y = Math.max(size / (2 * h) + .02, p.scene.disc.y - .03);
  const disc = cachedLayer(discSource, ["disc", size], () => {
    const layer = fitVisualizerImage(discSource, defaultVisualizerTransform(), size, size), c = layer.getContext("2d")!;
    c.globalCompositeOperation = "destination-in"; c.beginPath(); c.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2); c.fill(); c.globalCompositeOperation = "source-over";
    return layer;
  });
  const cover = cachedLayer(discSource, ["cover", size], () => {
    const layer = fitStudioPicture(discSource, defaultVisualizerTransform(), size, size, "auto"), c = layer.getContext("2d")!;
    c.globalCompositeOperation = "destination-over"; c.fillStyle = "#eff4ef"; c.fillRect(0, 0, size, size); c.globalCompositeOperation = "source-over";
    return layer;
  });
  // The waveform takes its ink from the picture it lies on. The bars of the arc reach into
  // the right-hand picture; the small spectrum lies on the left one, under its veil. Both are
  // read from a rendering of the picture at one fixed small size, so that the preview and the
  // export, which bake their layers at different sizes, come to the same ink.
  const probe = 240 / w, probeHeight = Math.round(h * probe), probeWidth = Math.max(2, Math.round((w - (arc.cx - arc.radius)) * probe));
  const rightGround = cachedLayer(source, ["ground-right", p.scene.right, probe, probeWidth, probeHeight, p.look.rightFit], () => fitStudioPicture(source, { ...p.scene.right, blur: p.scene.right.blur * probe }, probeWidth, probeHeight, p.look.rightFit || "auto"));
  const leftGround = cachedLayer(leftSource, ["ground-left", p.scene.left, probe, p.look.leftFit], () => fitStudioPicture(leftSource, { ...p.scene.left, blur: p.scene.left.blur * probe }, 96, 96, p.look.leftFit || "cover"));
  const rightLuminance = groundOf(rightGround);
  const veil = clamp(p.look.leftVeil * leftShade.alphaScale), shade = relativeLuminance(parseHex(leftShade.color) ?? [98, 98, 98]);
  const leftLuminance = groundLuminance(groundOf(leftGround), 0, 0, 96, 96) * (1 - veil) + shade * veil;
  const leftInk = studioInk(p.look.accent, leftLuminance);
  // Extra off-canvas bars continue the radial tips through both image edges.
  const arcBars = Array.from({ length: 100 }, (_, i) => {
    const u = (i + .5) / 100 * 1.24 - .12, distance = Math.abs(u - .5);
    return { point: arcPoint(p, u, 0), frequency: .08 + distance * (u < .5 ? 1.65 : 1.84), envelope: .16 + .84 * Math.cos(clamp(distance * 2) * Math.PI / 2) ** .65 };
  });
  // What each bar stands on: the middle of its usual length, read over a small box of the
  // picture and evened out over a long run of bars. The arc as a whole takes one ink, white
  // or the cover's colour, by how much of it stands on pale ground; a bar then only leans
  // from that ink toward the other for its own place, so the arc shades within one colour
  // and is never a white stretch beside a coloured one.
  const stood = arcBars.map(({ point: [x, y, nx, ny] }) => {
    const out = w * p.scene.spectrum.length * .5, box = probeHeight * .05;
    return groundLuminance(rightLuminance, (x + nx * out - (arc.cx - arc.radius)) * probe - box / 2, (y + ny * out) * probe - box / 2, box, box);
  });
  const arcInks: ArcInk[] = Array.from({ length: ARC_INK_STEPS + 1 }, (_, step) => {
    const tone = step / ARC_INK_STEPS;
    // The edge is of the other polarity: dark and at full strength round the white and its
    // tints, which have only that to stand on over a pale patch.
    return { color: inkTone(p.look.accent, tone), edge: tone < .5 ? "6,26,40" : "255,255,255", strength: tone < .5 ? .72 : .42 + .3 * (tone * 2 - 1), bars: [] };
  });
  const even = arcBars.map((_, i) => {
    let sum = 0, weight = 0;
    for (let n = Math.max(0, i - 8); n <= Math.min(arcBars.length - 1, i + 8); n++) { const share = 9 - Math.abs(n - i); sum += stood[n] * share; weight += share; }
    return sum / weight;
  });
  const seen = even.filter((_, i) => arcBars[i].point[1] >= 0 && arcBars[i].point[1] <= h);
  const coloured = seen.filter(luminance => luminance > ARC_INK_PALE).length >= Math.max(1, seen.length * ARC_INK_PALE_SHARE);
  const arcSteps = even.map((luminance, i) => {
    const k = clamp((luminance - ARC_INK_FROM) / (ARC_INK_TO - ARC_INK_FROM)), pale = k * k * (3 - 2 * k);
    const step = Math.round((coloured ? 1 - ARC_INK_LIFT * (1 - pale) : ARC_INK_TINT * pale) * ARC_INK_STEPS);
    arcInks[step].bars.push(i); return step;
  });
  const railX = Math.floor(rightX - h * .06);
  const rail = cachedLayer(source, ["rail", w, h, p.scene.arc, p.look.accent, arcSteps.join(".")], () => {
    const layer = visualizerCanvas(Math.ceil(leftWidth - railX + h * .06), h);
    // The rail is shaded as the bars along it are.
    const stops = arcBars.flatMap((bar, i) => bar.point[1] >= 0 && bar.point[1] <= h ? [{ at: bar.point[1] / h, color: arcInks[arcSteps[i]].color }] : []);
    const c = layer.getContext("2d")!; c.translate(-railX, 0); paintArcRail(c, p, stops); return layer;
  });
  const lyrics = parseVisualizerLyrics(p.lyrics.lrc, p.lyrics.translation, p.lyrics.showTranslation !== false);
  const lyricFlow: RollingLyric[] = [];
  for (const [index, cue] of lyrics.entries()) {
    if (!cue.lines.length) continue;
    // Blank source cues end the old sentence, but never become empty display rows.
    // Promote the upcoming sentence at that boundary, dimmed until its actual start.
    lyricFlow.push({ ...cue, time: lyricFlow.at(-1)?.end ?? 0, start: cue.time, end: lyrics[index + 1]?.time ?? studioDuration(timeline) });
  }
  const lyricViewport = lyricFlow.length ? prepareLyricViewport(p, contentScale, lyricFlow) : null;
  const lyricLayout = p.lyrics.mode !== "off" && lyrics.length > 0;
  const information = cachedLayer(source, ["text", w, h, p.text, p.look.accent, lyricLayout, contentScale, p.scene.disc.mode, p.scene.disc.size, p.scene.disc.y], () => {
    const layer = visualizerCanvas(Math.ceil(w * .51 * contentScale), Math.ceil(h * .75));
    paintInformation(layer.getContext("2d")!, p, lyricLayout, contentScale); return layer;
  });
  const watermark = p.output.watermark === false ? null : cachedLayer(source, ["watermark", "@KDJ", w, h], () => {
    const layer = visualizerCanvas(Math.ceil(h * .14), Math.ceil(h * .046));
    const c = layer.getContext("2d")!; c.textAlign = "right"; c.shadowColor = "rgba(9,24,30,.8)"; c.shadowBlur = h * .003;
    // Fade the entire mark, including its outline, rather than just the fill.
    c.globalAlpha = .55;
    paintText(c, "@KDJ", layer.width - h * .004, h * .034, h * .026, layer.width - h * .008, STUDIO_FONTS.sans, "500");
    return layer;
  });
  const field = songColorPalette(palette.colors);
  const rightGlow = studioGlow(field, groundLuminance(rightLuminance, 0, 0, probeWidth, probeHeight) > PALE_GROUND), leftGlow = studioGlow(field, leftLuminance > PALE_GROUND);
  const beat = songBeat(studioBeatGrid(p.track));
  const arcBarWidth = arc.radius * arc.angle * 2 * 1.24 / arcBars.length;
  const discLayers = p.scene.disc.mode === "hidden" ? null : prepareDiscLayers(p, discSource, cover, size);
  const smallCount = Math.max(20, Math.round(48 * Math.min(1, contentScale)));
  return { project: p, timeline, ...prepareTimeline(timeline), lyrics, lyricCards: new Map(), lyricFlow, lyricViewport, contentScale, left, reflection, leftWidth, right, rightX, disc, cover, rightGlow, leftGlow, beat, arcInks, leftInk, palette, leftShade, rail, railX, information, arcBars, arcBarWidth, arcLengths: new Float64Array(arcBars.length), discLayers, clockLayer: null, watermark,
    features: { bands: [], bass: 0, rms: 0, onset: 0 }, smallValues: new Float64Array(smallCount), smallSmooth: new Float64Array(smallCount),
    preview: previewWidth !== undefined };
}

/** Circular segment of the large right-hand disc; all rails and bars share it.
 * Older drafts may have a negative bend: retain their depth, but face the left
 * half of the circle rather than reverting to an S-curve or a parabola. */
function studioArc(p: VisualizerProject) {
  const { width: w, height: h } = p.scene.canvas;
  const sag = Math.min(h * .48, w * Math.max(.015, Math.abs(p.scene.arc.bend)));
  const radius = (h * h / 4 + sag * sag) / (2 * sag);
  return { cx: p.scene.arc.position * w - sag + radius, cy: h / 2, radius, angle: Math.asin(h / (2 * radius)) };
}
/** Hit-test the same circular boundary used by the preview and export. */
export function studioPictureSideAt(p: VisualizerProject, x: number, y: number): "left" | "right" {
  const arc = studioArc(p), dy = y - arc.cy;
  const edge = arc.cx - Math.sqrt(Math.max(0, arc.radius * arc.radius - dy * dy));
  return x < edge ? "left" : "right";
}
function arcPoint(p: VisualizerProject, u: number, shift: number, offset = 0): [number, number, number, number] {
  const a = studioArc(p), angle = (u * 2 - 1) * a.angle;
  const nx = Math.cos(angle), ny = -Math.sin(angle);
  return [a.cx + shift - (a.radius - offset) * nx, a.cy - (a.radius - offset) * ny, nx, ny];
}
function arcPath(c: CanvasRenderingContext2D, p: VisualizerProject, shift: number, side?: "left" | "right", offset = 0): void {
  const { width: w, height: h } = p.scene.canvas, a = studioArc(p);
  const angle = side ? a.angle : Math.asin(Math.min(1, (h / 2 + h * .06) / (a.radius - offset)));
  c.beginPath(); c.arc(a.cx + shift, a.cy, a.radius - offset, Math.PI + angle, Math.PI - angle, true);
  if (side) { const x = side === "right" ? w + 4 : -4; c.lineTo(x, h); c.lineTo(x, 0); c.closePath(); }
}
function paintLeftLayers(c: CanvasRenderingContext2D, s: PreparedStudio, t: number, m: StudioMotion): void {
  const { project: p, left, reflection, leftWidth } = s, h = p.scene.canvas.height, power = p.look.motion;
  c.save(); c.translate(leftWidth / 2, h / 2);
  c.rotate(t * Math.PI * 2 / 60 * (p.look.leftRotationRpm ?? .35) * power);
  c.drawImage(left, -left.width / 2, -left.height / 2); c.restore();
  c.save(); c.globalAlpha = p.look.leftReflection ?? .42;
  c.translate(leftWidth / 2 - Math.sin(m.phase) * power * h * .003, h / 2 + Math.cos(m.phase * .7) * power * h * .003);
  c.scale(1.045, 1.045); c.drawImage(reflection, -leftWidth / 2, -h / 2); c.restore();
  // Only the background receives this album-derived shade; content is drawn later.
  c.save(); c.globalAlpha = p.look.leftVeil * s.leftShade.alphaScale;
  c.fillStyle = s.leftShade.color; c.fillRect(0, 0, p.scene.canvas.width, h); c.restore();
}
function paintRightImage(c: CanvasRenderingContext2D, s: PreparedStudio, m: StudioMotion): void {
  const { width: w, height: h } = s.right, power = s.project.look.motion;
  const dx = power * h * (Math.sin(m.phase) * .040 + Math.sin(m.phase * .63) * .012);
  const dy = power * h * Math.sin(m.phase * .79) * .030;
  c.save(); c.translate(s.rightX + w / 2 + dx, h / 2 + dy);
  // Constant overscan: changing it with displacement was the unwanted zoom pulse.
  // No beat impulses, rotation or per-frame expansion, just a slow continuous path.
  const scale = 1.015 + power * h * .108 / Math.min(w, h);
  c.scale(scale, scale); c.drawImage(s.right, -w / 2, -h / 2); c.restore();
}
/** One line of text at `y`, or the lines the listener broke it into going down from there, all
 *  at one size that fits the widest of them into `width`. */
function paintText(c: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, width: number, font: string, weight = "400", color = "#ffffff", outline = true): void {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim());
  if (!lines.some(Boolean)) return;
  c.save(); c.textBaseline = "alphabetic"; c.font = `${weight} ${size}px ${font}`;
  const measure = Math.max(...lines.map(line => c.measureText(line).width));
  const fitted = measure > width ? Math.max(4, size * width / measure) : size;
  c.font = `${weight} ${fitted}px ${font}`;
  for (const [i, line] of lines.entries()) {
    const at = y + i * fitted * TITLE_LEADING;
    if (outline) { c.strokeStyle = "rgba(9,24,30,.72)"; c.lineWidth = Math.max(.5, fitted * .035); c.lineJoin = "round"; c.strokeText(line, x, at); }
    c.fillStyle = color; c.fillText(line, x, at);
  }
  c.restore();
}
/**
 * A title or a name, laid out in `room` of height. On one line at its size when that fits.
 * When it does not: a bracketed tail or a "feat." goes under it in a smaller, lighter face, so
 * the name itself keeps its size; a title without one stays on its line down to 72 % and is
 * then broken at a word into two even lines, and a third when two would be small. Nothing is
 * cut off and nothing moves: only a title too long for three lines goes on getting smaller.
 */
function titleBlock(c: CanvasRenderingContext2D, text: string, size: number, width: number, room: number, font: string, weight: string): TitleBlock {
  const title = text.trim(); if (!title) return { rows: [], height: 0 };
  // Widths per px of size; canvas text scales evenly with it.
  const unit = (value: string, face: string) => { c.font = `${face} 100px ${font}`; return Math.max(.001, c.measureText(value).width / 100); };
  // Lines the listener broke it into (Enter in the field) are kept as they are, one row each at
  // one size that fits the widest of them and all of them into the room.
  const broken = title.split(/\r?\n/).map(line => line.trim());
  if (broken.length > 1) {
    const at = Math.min(size, width / Math.max(...broken.map(line => unit(line, weight))), room / (.8 + (broken.length - 1) * TITLE_LEADING));
    const rows = broken.map(line => ({ text: line, size: at, weight }));
    return { rows, height: rows.reduce((sum, row, i) => sum + (i ? titleAdvance(row, weight) : row.size * .8), 0) };
  }
  const whole = unit(title, weight), line = Math.min(size, width / whole);
  let rows: TitleRow[] = [{ text: title, size: line, weight }];
  if (line < size) {
    const cut = title.search(TITLE_TAIL_AT), head = cut > 0 ? title.slice(0, cut).trimEnd() : "", tail = cut > 0 ? title.slice(cut).trimStart() : "";
    const lead = head && tail ? Math.min(size, width / unit(head, weight), room / (.8 + TITLE_TAIL * TITLE_TAIL_LEADING)) : 0;
    const under = lead ? Math.min(lead * TITLE_TAIL, width / unit(tail, "400")) : 0;
    if (lead > line * 1.05 && lead >= size * .6 && under >= lead * .36) rows = [{ text: head, size: lead, weight }, { text: tail, size: under, weight: "400" }];
    else if (line < size * TITLE_ONE_LINE) {
      const points = lyricWrapPoints(title);
      const wrapAt = (at: number, limit: number) => { c.font = `${weight} ${at}px ${font}`; return wrapRows(c, points, limit); };
      // The largest size at which the title takes no more than `lines` rows of the block's room.
      const wrapped = (lines: number) => {
        let lo = 0, hi = Math.min(size, room / (.8 + (lines - 1) * TITLE_LEADING)), found = [title];
        for (let attempt = 0; attempt < 14; attempt++) {
          const at = attempt ? (lo + hi) / 2 : hi, fit = wrapAt(at, width);
          if (fit.fits && fit.rows.length <= lines) { lo = at; found = fit.rows; if (!attempt) break; } else hi = at;
        }
        return { size: lo, rows: found };
      };
      const two = wrapped(2), three = two.size >= size * .5 ? two : wrapped(3), block = three.size > two.size ? three : two;
      if (block.size > line) {
        // Even lines: the narrowest measure that still gives this many rows.
        let narrow = width / block.rows.length, wide = width, even = block.rows;
        for (let attempt = 0; attempt < 10 && block.rows.length > 1; attempt++) {
          const measure = (narrow + wide) / 2, fit = wrapAt(block.size, measure);
          if (fit.fits && fit.rows.length <= block.rows.length) { wide = measure; even = fit.rows; } else narrow = measure;
        }
        rows = even.map(row => ({ text: row, size: block.size, weight }));
      }
      // Otherwise a single line fitted to the measure is the larger, as it always was.
    }
  }
  return { rows, height: rows.reduce((sum, row, i) => sum + (i ? titleAdvance(row, weight) : row.size * .8), 0) };
}
/** From the baseline above a row to its own: a tail sits further under its title than a line under a line. */
const titleAdvance = (row: TitleRow, weight: string) => row.size * (row.weight === weight ? TITLE_LEADING : TITLE_TAIL_LEADING);
/** Draws a laid-out title with the top of its first row at `top`; returns its last baseline. */
function paintTitleBlock(c: CanvasRenderingContext2D, block: TitleBlock, x: number, top: number, font: string): number {
  let y = top;
  c.save(); c.textBaseline = "alphabetic";
  for (const [i, row] of block.rows.entries()) {
    y += i ? titleAdvance(row, block.rows[0].weight) : row.size * .8;
    c.font = `${row.weight} ${row.size}px ${font}`;
    c.strokeStyle = "rgba(9,24,30,.72)"; c.lineWidth = Math.max(.5, row.size * .035); c.lineJoin = "round"; c.strokeText(row.text, x, y);
    c.fillStyle = "#ffffff"; c.fillText(row.text, x, y);
  }
  c.restore(); return y;
}
function label(c: CanvasRenderingContext2D, text: string, x: number, y: number, h: number, font: string, accent: string): void {
  c.save(); c.shadowColor = "transparent"; c.shadowBlur = 0;
  const textX = x, baseline = y, size = h * .038;
  // Small labels need near-white luminance; retain only a hint of album color.
  const channels = [1, 3, 5].map(at => Math.round(parseInt(accent.slice(at, at + 2), 16) * .14 + 255 * .86));
  const tint = `rgb(${channels.join(",")})`;
  /* Temporarily hide the half-diamond label outline for visual comparison.
  c.font = `600 ${size}px ${font}`;
  const measuredWidth = c.measureText(text).width;
  const fitted = measuredWidth > h * .6 ? Math.max(4, size * h * .6 / measuredWidth) : size;
  c.font = `600 ${fitted}px ${font}`;
  const metrics = c.measureText(text);
  // Anchor the lower-left tip to the body text below; keep the label close
  // to the angled edge. The right/top-right stay deliberately open.
  const left = x, slant = h * .006;
  const top = baseline - (metrics.actualBoundingBoxAscent || fitted * .8) - h * .010;
  const bottom = baseline + (metrics.actualBoundingBoxDescent || fitted * .2) + h * .008;
  const right = textX + metrics.width + h * .006;
  const upperEnd = textX + Math.min(metrics.width * .18, h * .050);
  c.strokeStyle = tint; c.lineWidth = Math.max(1.25, h * .004); c.lineJoin = "miter"; c.lineCap = "butt";
  c.beginPath(); c.moveTo(upperEnd, top);
  c.lineTo(left + slant, top);
  c.lineTo(left, bottom);
  c.lineTo(right, bottom);
  c.stroke();
  // Extend both open ends into slender points, joined at the stroke's full
  // width rather than adding an arrowhead or a blunt rectangular cap.
  const halfStroke = c.lineWidth / 2;
  c.fillStyle = tint;
  c.beginPath();
  c.moveTo(upperEnd, top - halfStroke);
  c.lineTo(upperEnd + h * .035, top);
  c.lineTo(upperEnd, top + halfStroke);
  c.closePath();
  c.moveTo(right, bottom - halfStroke);
  c.lineTo(right + h * .045, bottom);
  c.lineTo(right, bottom + halfStroke);
  c.closePath(); c.fill();
  */
  c.shadowColor = "rgba(9,24,30,.3)"; c.shadowBlur = h * .002;
  paintText(c, text, textX, baseline, size, h * .6, font, "600", tint, false); c.restore();
}
function prepareDiscLayers(p: VisualizerProject, image: VisualizerImage, cover: HTMLCanvasElement, size: number): DiscLayers {
  const d = p.scene.disc, { width: w, height: h } = p.scene.canvas, cx = d.x * w, cy = d.y * h;
  // Integer world-space origins preserve the original static raster alignment.
  // Padding includes the sleeve's offset and the full soft-shadow footprint.
  const pad = Math.ceil(Math.max(h * .014, size * .065) * 4 + h * .005 + size * .043);
  const x = Math.floor(cx - size * (d.mode === "cover" ? .86 : .51) - pad), y = Math.floor(cy - size * .51 - pad);
  const width = Math.ceil(cx + size * .51 + pad) - x, height = Math.ceil(cy + size * .51 + pad) - y;
  const layer = (front: boolean) => cachedLayer(image, ["disc-static", front, w, h, d, size], () => {
    const canvas = visualizerCanvas(width, height);
    const c = canvas.getContext("2d")!; c.translate(cx - x, cy - y);
    if (front) paintDiscFront(c, p, cover, size); else paintDiscBack(c, h, size);
    return canvas;
  });
  return { back: layer(false), front: layer(true), x, y };
}
function paintDiscBack(c: CanvasRenderingContext2D, h: number, size: number): void {
  c.shadowColor = "rgba(15,35,38,.5)"; c.shadowBlur = h * .014; c.shadowOffsetY = h * .005;
  const rim = c.createLinearGradient(-size / 2, -size / 2, size / 2, size / 2);
  rim.addColorStop(0, "#faffeb"); rim.addColorStop(.35, "#788f8d"); rim.addColorStop(.66, "#eef5df"); rim.addColorStop(1, "#5c7375");
  c.fillStyle = rim; c.beginPath(); c.arc(0, 0, size * .51, 0, Math.PI * 2); c.fill(); c.shadowBlur = 0; c.shadowOffsetY = 0;
}
function paintDiscFront(c: CanvasRenderingContext2D, p: VisualizerProject, cover: HTMLCanvasElement, size: number): void {
  c.strokeStyle = "rgba(235,247,230,.4)"; c.lineWidth = size * .003;
  for (const r of [.44, .46, .48]) { c.beginPath(); c.arc(0, 0, size * r, 0, Math.PI * 2); c.stroke(); }
  c.fillStyle = "rgba(239,247,234,.9)"; c.beginPath(); c.arc(0, 0, size * .08, 0, Math.PI * 2); c.fill();
  c.fillStyle = "rgba(44,62,61,.65)"; c.beginPath(); c.arc(0, 0, size * .025, 0, Math.PI * 2); c.fill();
  if (p.scene.disc.mode === "cover") {
    // Equal-height sleeve/disc; only the rightmost 36% of the disc is exposed.
    const x = -size * .86, y = -size / 2;
    c.shadowColor = "rgba(10,24,27,.65)"; c.shadowBlur = size * .065; c.shadowOffsetX = size * .018; c.shadowOffsetY = size * .025;
    c.drawImage(cover, x, y); c.shadowBlur = 0; c.shadowOffsetX = 0; c.shadowOffsetY = 0;
    const lip = c.createLinearGradient(0, y + size * .84, 0, y + size);
    lip.addColorStop(0, "rgba(209,226,216,.08)"); lip.addColorStop(.12, "rgba(86,117,110,.38)"); lip.addColorStop(1, "rgba(33,62,58,.60)");
    c.fillStyle = lip; c.fillRect(x, y + size * .84, size, size * .16);
    c.strokeStyle = "rgba(242,255,241,.45)"; c.lineWidth = Math.max(.5, size * .004); c.strokeRect(x, y, size, size);
  }
}
function paintDisc(c: CanvasRenderingContext2D, s: PreparedStudio, t: number): void {
  const layers = s.discLayers; if (!layers) return;
  const p = s.project, d = p.scene.disc, { width: w, height: h } = p.scene.canvas, size = s.disc.width;
  c.drawImage(layers.back, layers.x, layers.y);
  c.save(); c.translate(d.x * w, d.y * h); c.rotate(t * Math.PI * 2 * d.rpm / 60 * d.direction);
  c.drawImage(s.disc, -size / 2, -size / 2); c.restore();
  c.drawImage(layers.front, layers.x, layers.y);
}
function spectrumValue(f: VisualizerFeatureFrame, at: number, gain: number): number {
  const place = clamp(at, 0, 1), n = place * (f.bands.length - 1), i = Math.floor(n), k = n - i;
  const level = clamp(((f.bands[i] || 0) * (1 - k) + (f.bands[Math.min(i + 1, f.bands.length - 1)] || 0) * k) * (1 + SPECTRUM_TILT * place));
  // Analysis bands are log magnitudes (-60..0 dB), not linear bar heights.
  // Recover contrast before visual gain so a dense master is not a uniform comb.
  return clamp(Math.expm1(level * SPECTRUM_CONTRAST) / Math.expm1(SPECTRUM_CONTRAST) * gain);
}
/** The pulse of one frame, from its time alone: the song's beat grid as 歌曲色彩 keeps it
 * (songColorBeat.ts) where the song has one, and the analysed onsets where it has none. How
 * far it goes follows how loud the song is there, as the field's glow does. Lights and colour
 * only: the pictures keep their slow continuous path. */
function studioRhythm(s: PreparedStudio, t: number, m: StudioMotion): StudioRhythm {
  const depth = clamp(s.project.look.motion * 1.5), strength = .35 + .65 * m.energy;
  const level = s.beat.synced ? beatLevel(t, s.beat) : m.pulse * .85;
  const lead = s.beat.synced ? (beatPulseIndex(t, s.beat) % PULSES_PER_CYCLE + PULSES_PER_CYCLE) % PULSES_PER_CYCLE : -1;
  return { hit: level * strength * depth, lead, kick: clamp(Math.max(m.bass, m.pulse * .7)) };
}
function paintArcRail(c: CanvasRenderingContext2D, p: VisualizerProject, stops: { at: number; color: string }[]): void {
  const { height: h } = p.scene.canvas, shift = 0;
  const ink = c.createLinearGradient(0, 0, 0, h);
  for (const stop of stops) ink.addColorStop(clamp(stop.at), stop.color);
  if (!stops.length) ink.addColorStop(0, "#ffffff");
  c.save();
  c.shadowColor = "rgba(14,39,42,.45)"; c.shadowBlur = h * .011;
  c.globalAlpha = .9; arcPath(c, p, shift, undefined, -h * .007); c.strokeStyle = ink; c.lineWidth = h * .006; c.stroke(); c.shadowBlur = 0;
  c.globalAlpha = .8; arcPath(c, p, shift, undefined, -h * .017); c.lineWidth = h * .0024; c.setLineDash([h * .01, h * .005]); c.stroke(); c.setLineDash([]);
  c.globalAlpha = 1;
  arcPath(c, p, shift, undefined, h * .004); c.strokeStyle = p.look.accent; c.lineWidth = h * .0025; c.stroke();
  const dots = 56;
  for (let i = 0; i <= dots; i++) {
    const [x, y] = arcPoint(p, i / dots, shift, -h * .007);
    c.fillStyle = p.look.accent;
    c.beginPath(); c.arc(x, y, h * .0038, 0, Math.PI * 2); c.fill();
  }
  c.restore();
}
/** Three faint expanded strokes approximate the soft preview shadow without a
 * per-frame blur surface. Export retains the original native shadow raster. */
function paintPreviewSpectrumShadow(c: CanvasRenderingContext2D, path: Path2D, width: number, blur: number, rgb: string, opacity: number): void {
  c.save(); c.shadowColor = "transparent"; c.lineCap = c.lineJoin = "round";
  // Native shadow blur is in device pixels, even when content is scaled.
  const transform = c.getTransform(), zoom = Math.hypot(transform.a, transform.b) || 1;
  for (const [spread, alpha] of PREVIEW_SHADOW_STEPS) {
    c.strokeStyle = `rgba(${rgb},${alpha * opacity})`; c.lineWidth = width + blur * spread / zoom; c.stroke(path);
  }
  c.restore();
}
function paintArc(c: CanvasRenderingContext2D, s: PreparedStudio, f: VisualizerFeatureFrame, rhythm: StudioRhythm): void {
  const p = s.project, { width: w, height: h } = p.scene.canvas;
  if (rhythm.hit > 0 && p.look.glow > 0) {
    // The rail glows in the cover's colour on the beat: wide faint strokes under a narrow one.
    c.save(); c.strokeStyle = s.rightGlow.tint;
    for (const [width, alpha] of [[.075, .14], [.038, .24], [.016, .45]]) { c.globalAlpha = alpha * rhythm.hit; c.lineWidth = h * width; arcPath(c, p, 0, undefined, h * .002); c.stroke(); }
    c.restore();
  }
  c.drawImage(s.rail, s.railX, 0); c.save();
  if (p.look.mainSpectrum) {
    // Each song is scaled to its own loud passages; there is no gain to set by hand.
    const count = s.arcBars.length, gain = s.spectrumScale, kick = 1 - SPECTRUM_KICK / 3 + SPECTRUM_KICK * rhythm.kick;
    c.lineCap = "butt";
    for (let i = 0; i < count; i++) {
      const bar = s.arcBars[i];
      s.arcLengths[i] = h * .007 + spectrumValue(f, bar.frequency, gain) * bar.envelope * kick * w * p.scene.spectrum.length * 1.2;
    }
    // Low/mid bands occupy the middle of the arc, with treble toward both ends.
    // Gentle edge attenuation balances the composition without inventing beats.
    // The bars of each step of ink, then the accent's core over them all.
    const trace = (path: Path2D, i: number, core: boolean) => {
      const [x, y, nx, ny] = s.arcBars[i].point, length = s.arcLengths[i];
      // The bars stand taller than they did; their echo into the left half keeps its reach,
      // so it comes no further into the lyrics.
      if (!core) { path.moveTo(x - nx * h * .026, y - ny * h * .026); path.lineTo(x - nx * (h * .026 + length * .26), y - ny * (h * .026 + length * .26)); }
      path.moveTo(x + nx * h * .012, y + ny * h * .012);
      path.lineTo(x + nx * (length * (core ? .68 : 1) + h * .012), y + ny * (length * (core ? .68 : 1) + h * .012));
    };
    c.lineWidth = Math.max(1, s.arcBarWidth * .76);
    for (const ink of s.arcInks) {
      if (!ink.bars.length) continue;
      const path = new Path2D();
      for (const i of ink.bars) trace(path, i, false);
      if (s.preview) paintPreviewSpectrumShadow(c, path, c.lineWidth, h * .005, ink.edge, ink.strength);
      c.strokeStyle = ink.color; c.shadowColor = s.preview ? "transparent" : `rgba(${ink.edge},${ink.strength})`; c.shadowBlur = s.preview ? 0 : h * .005;
      c.stroke(path);
    }
    const core = new Path2D();
    for (let i = 0; i < count; i++) trace(core, i, true);
    c.strokeStyle = p.look.accent; c.lineWidth = Math.max(1, s.arcBarWidth * .36); c.shadowColor = "transparent"; c.shadowBlur = 0;
    c.stroke(core);
  }
  c.restore();
}
function paintSmallSpectrum(c: CanvasRenderingContext2D, s: PreparedStudio, f: VisualizerFeatureFrame, t: number, rhythm: StudioRhythm): void {
  const p = s.project, mode = p.look.smallSpectrum, ink = s.leftInk; if (mode === "off") return;
  const gain = s.spectrumScale * (1 - SPECTRUM_KICK / 3 + SPECTRUM_KICK * rhythm.kick);
  const lyricLayout = p.lyrics.mode !== "off" && s.lyricFlow.length > 0;
  const { width: w, height: h } = p.scene.canvas, x = w * .066 * s.contentScale, width = w * .376 * s.contentScale, base = h * (lyricLayout ? .935 : .925), amp = h * (lyricLayout ? .105 : .145), count = Math.max(20, Math.round(48 * Math.min(1, s.contentScale)));
  const values = s.smallValues;
  for (let i = 0; i < count; i++) values[i] = spectrumValue(f, i / (count - 1), gain);
  c.save(); c.lineJoin = "round"; c.lineCap = "round";
  // A thin, unfilled history with a diffused echo, never a filled volume meter.
  if (p.look.energyLine) {
    const points = 96, center = h * (lyricLayout ? .894 : .858), traceHeight = h * (lyricLayout ? .06 : .087), window = 2.4 / (p.look.traceSpeed ?? 7);
    c.beginPath();
    for (let i = 0; i <= points; i++) {
      const time = t - window + i / points * window;
      const at = clamp(time * s.timeline.fps, 0, s.energyTrace.length - 1), index = Math.floor(at), k = at - index;
      const a = s.energyTrace[index], b = s.energyTrace[Math.min(index + 1, s.energyTrace.length - 1)];
      const value = time < 0 ? 0 : a + (b - a) * k;
      const y = center - value * traceHeight, px = x + i / points * width;
      if (i === 0) c.moveTo(px, y); else c.lineTo(px, y);
    }
    c.strokeStyle = `rgba(${ink.edge},.78)`; c.lineWidth = Math.max(2.6, h * .0085); c.stroke();
    c.strokeStyle = ink.color; c.lineWidth = Math.max(1.5, h * .005); c.stroke();
  }
  if (mode !== "line") {
    const path = new Path2D();
    for (let i = 0; i < count; i++) {
      const height = Math.max(h * .002, values[i] * amp);
      path.rect(x + i * width / count, base - height, width / count * .74, height);
    }
    if (s.preview) {
      c.save(); const transform = c.getTransform(), zoom = Math.hypot(transform.a, transform.b) || 1;
      c.translate(0, h * .002 / zoom); paintPreviewSpectrumShadow(c, path, 0, h * .0026, ink.edge, .78); c.restore();
    }
    // Full-resolution sharp bars, with native shadows retained for export.
    c.fillStyle = ink.color; c.shadowColor = s.preview ? "transparent" : `rgba(${ink.edge},.78)`; c.shadowBlur = s.preview ? 0 : h * .0026; c.shadowOffsetY = s.preview ? 0 : h * .002; c.fill(path);
    c.shadowBlur = 0; c.shadowOffsetY = 0;
  }
  if (mode !== "bars") {
    const smooth = s.smallSmooth;
    for (let i = 0; i < count; i++) {
      let sum = 0;
      for (let n = -2; n <= 2; n++) sum += values[clamp(i + n, 0, count - 1)] * (3 - Math.abs(n));
      smooth[i] = base - amp * sum / 9 * .72 - h * .001;
    }
    c.beginPath(); c.moveTo(x, smooth[0]);
    for (let i = 1; i < count; i++) {
      const px = x + (i - 1) / (count - 1) * width, next = x + i / (count - 1) * width;
      c.quadraticCurveTo(px, smooth[i - 1], (px + next) / 2, (smooth[i - 1] + smooth[i]) / 2);
    }
    c.lineTo(x + width, smooth[count - 1]);
    c.strokeStyle = p.look.accent; c.lineWidth = h * .003; c.stroke();
  }
  c.restore();
}
function paintLights(c: CanvasRenderingContext2D, s: PreparedStudio, t: number, m: StudioMotion, shift: number, rhythm: StudioRhythm): void {
  const p = s.project, { width: w, height: h } = p.scene.canvas;
  c.save();
  const glow = s.rightGlow;
  if (p.look.glow > 0 && rhythm.hit > 0) {
    // Both halves breathe with the pulse: a wide wash of the glow from behind the arc into the
    // picture on the right, and a faint one behind the content on the left. The right leads.
    // The left is where the words are read: it answers only the strong beats, and those at
    // well under half of what the right shows, so nothing flashes behind the text.
    const radius = h * .7, reach = h * .85;
    c.save(); arcPath(c, p, shift, "left"); c.clip();
    c.globalAlpha = Math.min(1, p.look.glow * .4 * rhythm.hit * rhythm.hit);
    c.drawImage(s.leftGlow.wash, w * .25 * s.contentScale - radius, h * .56 - radius, radius * 2, radius * 2); c.restore();
    c.save(); arcPath(c, p, shift, "right"); c.clip();
    c.globalAlpha = Math.min(1, p.look.glow * .9 * rhythm.hit);
    c.drawImage(glow.wash, s.rightX + h * .04 - reach, h / 2 - reach, reach * 2, reach * 2); c.restore();
  }
  c.save(); arcPath(c, p, shift, "right"); c.clip();
  const anchors = [[.65, .20], [.80, .31], [.86, .49], [.63, .84]];
  for (const [i, [ax, ay]] of anchors.entries()) {
    const drift = t * .25 + i * 2.3;
    const x = w * (ax + Math.sin(drift) * .018), y = h * (ay + Math.cos(drift * .73) * .035);
    const breathe = ((1 + Math.sin(t * (.68 + i * .07) + i * 2.1)) / 2) ** 2;
    // The pulse falls on each light in turn, so the colour moves round the picture with the
    // bar; the other three answer it at half strength.
    const hit = rhythm.hit * (rhythm.lead < 0 || rhythm.lead === i ? 1 : .5);
    if ((p.look.mist ?? .38) > 0) {
      c.save(); c.translate(x + Math.sin(drift * .81) * h * .035, y); c.rotate(Math.sin(drift) * .35);
      c.globalCompositeOperation = glow.mistBlend;
      c.globalAlpha = (p.look.mist ?? .38) * (.10 + breathe * .30 + m.drift * .08);
      const width = h * (.46 + i % 2 * .1), height = h * (.24 + m.drift * .035);
      c.drawImage(glow.mist, -width / 2, -height / 2, width, height); c.restore();
    }
    if (p.look.glow > 0) {
      // Between beats a light rests at the share of its peak the field's glow rests at.
      const radius = h * (.065 + i % 2 * .015) * (.8 + breathe * .35) * (1 + .8 * hit);
      c.globalAlpha = Math.min(1, p.look.glow * 1.3 * (GLOW_REST + (1 - GLOW_REST) * hit) * (.5 + .5 * breathe + m.drift * .15));
      c.drawImage(glow.lights[i % glow.lights.length], x - radius, y - radius, radius * 2, radius * 2);
    }
  }
  c.restore();
  const random = (seed: number) => { const v = Math.sin(seed * 127.1 + 31.7) * 43758.5453; return v - Math.floor(v); };
  for (let i = 0; i < Math.round(p.look.particles * 55); i++) {
    const x = ((random(i + 1) + t * .002 * (i % 2 ? 1 : -1)) % 1 + 1) % 1 * w;
    const y = ((random(i + 99) - t * .004) % 1 + 1) % 1 * h;
    const size = h * (.0013 + random(i + 44) * .004) * (1 + m.pulse * .3);
    c.globalAlpha = (.1 + .3 * Math.sin(t * 1.1 + i) ** 2) * p.look.particles;
    c.fillStyle = i % 3 ? "#f7ffff" : p.look.accent; c.beginPath(); c.moveTo(x, y - size); c.quadraticCurveTo(x, y, x + size, y); c.quadraticCurveTo(x, y, x, y + size); c.quadraticCurveTo(x, y, x - size, y); c.quadraticCurveTo(x, y, x, y - size); c.fill();
  }
  c.restore();
}

function prepareLyricViewport(p: VisualizerProject, contentScale: number, flow: RollingLyric[]): LyricViewport {
  const { width: w, height: h } = p.scene.canvas;
  // Keep the resting layout unchanged; extend only the exit area above it so
  // the old cue can pass through a soft mask instead of hitting a hard crop.
  const originalOnly = flow.every(cue => cue.lines.length === 1);
  const restingTop = h * (p.text.subtitle ? .555 : .505), exitBand = h * .035;
  const top = restingTop - exitBand;
  const canvas = visualizerCanvas(Math.ceil(w * .47 * contentScale), Math.ceil(h * .82 - top));
  const context = canvas.getContext("2d")!, padding = h * .009, gap = h * (originalOnly ? .024 : .014);
  const leadY = exitBand + padding;
  const extraLines = flow.reduce((max, cue) => Math.max(max, cue.lines.length - 1), 0);
  const slots = Math.min(2, flow.length);
  const scaleBudget = LYRIC_ACTIVE_SCALE + (slots > 1 ? LYRIC_PREVIEW_SCALE : 0);
  const cardHeight = Math.floor((Math.ceil(h * .82 - restingTop) - padding * 2 - gap * (slots - 1)) / scaleBudget);
  // The line being sung may take the whole viewport when it needs it; the next one then
  // waits out of sight (paintRollingLyrics).
  const fullHeight = Math.floor((Math.ceil(h * .82 - restingTop) - padding * 2) / LYRIC_ACTIVE_SCALE);
  const rowBudget = 1.3 + Math.min(1, extraLines) * .84 * 1.30;
  // Reserve complete original/translation blocks for both current and next cues: the size
  // is set by the usual cue, an original with its translation. One cue with more lines
  // than that is fitted on its own and does not make every other cue small.
  const size = Math.min(h * .060 * p.lyrics.size * p.text.scale * Math.min(1, contentScale), cardHeight / rowBudget);
  const mask = context.createLinearGradient(0, 0, 0, canvas.height);
  // Fully opaque at the lead slot; feather the entire upper exit band, while
  // retaining only a narrow lower edge so the preview stays readable.
  mask.addColorStop(0, "rgba(0,0,0,0)"); mask.addColorStop(leadY / canvas.height, "#000");
  mask.addColorStop(1 - padding / canvas.height, "#000"); mask.addColorStop(1, "rgba(0,0,0,0)");
  return { canvas, context, mask, top, padding, leadY, gap, size, cardHeight, fullHeight };
}
/** Rows of `text` no wider than `width` in the context's font. A row ends at a word's end
 * while one fits, and inside a word only when the word alone is wider than the row. `fits` is
 * false when not even one glyph does. */
function wrapRows(c: CanvasRenderingContext2D, { chars, breaks }: ReturnType<typeof lyricWrapPoints>, width: number): { rows: string[]; fits: boolean } {
  const rows: string[] = []; let fits = true;
  for (let offset = 0; offset < chars.length;) {
    while (offset < chars.length && /^\s+$/u.test(chars[offset])) offset++;
    if (offset === chars.length) break;
    let lo = 0, hi = chars.length - offset;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (c.measureText(chars.slice(offset, offset + mid).join("")).width <= width) lo = mid; else hi = mid - 1;
    }
    if (!lo) fits = false;
    let end = offset + Math.max(1, lo);
    if (end < chars.length) {
      // Prefer the last complete word that fits. Split at a grapheme only
      // when the first word itself is wider than the entire line.
      for (let boundary = end; boundary > offset; boundary--) {
        if (breaks.has(boundary)) { end = boundary; break; }
      }
    }
    rows.push(chars.slice(offset, end).join("").trimEnd()); offset = end;
  }
  return { rows, fits };
}
const lyricWords = new Intl.Segmenter("en", { granularity: "word" });
const lyricGraphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
function lyricWrapPoints(text: string) {
  const normalized = text.normalize("NFC");
  const graphemes = [...lyricGraphemes.segment(normalized)];
  const chars = graphemes.map(part => part.segment);
  const wordEnds = new Set([...lyricWords.segment(normalized)].map(part => part.index + part.segment.length));
  const breaks = new Set<number>();
  for (let i = 1; i < chars.length; i++) {
    if (!wordEnds.has(graphemes[i].index)) continue;
    // Keep closing punctuation with the preceding word and opening brackets
    // with the following word. Segmenter also keeps contractions intact.
    if (/^[、。，．！？：；,.!?;:%…）】》」』〕〉\)\]\}’”]/u.test(chars[i])) continue;
    if (/[（【《「『〔〈\(\[\{‘“]$/u.test(chars[i - 1])) continue;
    breaks.add(i);
  }
  return { chars, breaks };
}
function lyricCard(s: PreparedStudio, index: number): LyricCard | null {
  const line = s.lyricFlow[index], viewport = s.lyricViewport; if (!line?.lines.length || !viewport) return null;
  const cached = s.lyricCards.get(index); if (cached) return cached;
  const p = s.project, { width: w, height: h } = p.scene.canvas;
  const card = visualizerCanvas(Math.ceil(w * .47 * s.contentScale / LYRIC_ACTIVE_SCALE));
  const c = card.getContext("2d")!, font = STUDIO_FONTS[p.text.font];
  // Wrap at the enlarged active width so promotion never clips the right edge.
  const width = w * .455 * s.contentScale / LYRIC_ACTIVE_SCALE, texts = line.lines.map(lyricWrapPoints);
  // A long line wraps at its size and is given the room: up to the whole viewport, the next
  // cue waiting out of sight. It is made smaller only when even that is not enough.
  const available = viewport.fullHeight;
  const layout = (size: number) => {
    const rows: { text: string; size: number; y: number; translated: boolean }[] = [];
    let y = size, fitsWidth = true;
    for (const [i, text] of texts.entries()) {
      const fontSize = size * (i ? .84 : 1);
      if (i) y += fontSize * 1.30;
      c.font = `${i ? 600 : 700} ${fontSize}px ${font}`;
      const wrapped = wrapRows(c, text, width);
      if (!wrapped.fits) fitsWidth = false;
      for (const [row, line] of wrapped.rows.entries()) {
        if (row) y += fontSize * 1.18;
        rows.push({ text: line, size: fontSize, y, translated: i > 0 });
      }
    }
    return { size, rows, fitsWidth, height: Math.ceil(Math.max(size * 1.3, y + size * .28)) };
  };
  // Word-aware wrapping is shared by originals and translations. Only an
  // overflowing block shrinks; preview and export reuse the same card layout.
  let fitted = layout(viewport.size);
  if (fitted.height > available || !fitted.fitsWidth) {
    let lo = 0, hi = viewport.size;
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = layout((lo + hi) / 2);
      if (candidate.height <= available && candidate.fitsWidth) { lo = candidate.size; fitted = candidate; } else hi = candidate.size;
    }
  }
  const { rows } = fitted;
  card.height = fitted.height;
  c.shadowColor = "rgba(0,0,0,.85)"; c.shadowBlur = h * .002;
  for (const row of rows) {
    c.font = `${row.translated ? 600 : 700} ${row.size}px ${font}`;
    c.strokeStyle = "rgba(0,0,0,.72)"; c.lineWidth = Math.max(.65, row.size * .035); c.lineJoin = "round";
    c.strokeText(row.text, h * .003, row.y);
    c.fillStyle = "#ffffff";
    c.fillText(row.text, h * .003, row.y);
  }
  const result = { canvas: card };
  s.lyricCards.set(index, result);
  if (s.lyricCards.size > 8) s.lyricCards.delete(s.lyricCards.keys().next().value!);
  return result;
}
function paintRollingLyrics(c: CanvasRenderingContext2D, s: PreparedStudio, time: number): void {
  const viewport = s.lyricViewport; if (!viewport) return;
  const { width: w } = s.project.scene.canvas, flow = s.lyricFlow;
  const index = Math.max(0, lyricIndex(flow, time)), cue = flow[index];
  const current = lyricCard(s, index), previous = lyricCard(s, index - 1), next = lyricCard(s, index + 1);
  if (!current) return;
  const smooth = (value: number) => { const k = clamp(value); return k * k * k * (k * (k * 6 - 15) + 10); };
  const interval = flow[index + 1] ? flow[index + 1].time - cue.time : Infinity;
  const duration = Math.min(.32, Math.max(.001, interval * .45), index > 0 ? Math.max(.001, (cue.time - flow[index - 1].time) * .45) : .32);
  const progress = index > 0 ? clamp((time - cue.time) / duration) : 1;
  // One uninterrupted roll: incoming and outgoing cues share the same travel
  // and scale progress. The old cue is fully transparent when the new one lands.
  const enter = 1 - (1 - progress) ** 3, leave = 1 - enter;
  const outgoingScale = LYRIC_ACTIVE_SCALE + (LYRIC_PREVIEW_SCALE - LYRIC_ACTIVE_SCALE) * enter;
  const previewAlpha = .78;
  const currentScale = LYRIC_PREVIEW_SCALE + (LYRIC_ACTIVE_SCALE - LYRIC_PREVIEW_SCALE) * enter;
  const lastFade = next ? 0 : smooth((time - Math.max(cue.start, Math.min(cue.end, studioDuration(s.timeline) - .65))) / .65);
  // The viewport is immutable between cue transitions. Reuse its masked bitmap,
  // including the dimmed pre-cue state, but invalidate on seeks and final fade.
  const settledKey = progress === 1 && (lastFade === 0 || lastFade === 1) ? `${index}:${time >= cue.start}:${lastFade}` : undefined;
  if (settledKey !== undefined && viewport.settledKey === settledKey) {
    c.drawImage(viewport.canvas, w * .04 * s.contentScale, viewport.top); return;
  }
  viewport.settledKey = settledKey;
  const layer = viewport.context, x = Math.round(w * .004 * s.contentScale), y = viewport.leadY;
  const oldStep = (previous?.canvas.height ?? current.canvas.height) * LYRIC_ACTIVE_SCALE + viewport.gap;
  const step = current.canvas.height * currentScale + viewport.gap;
  // A cue is shown ahead of its turn only where it has room under the one being sung, at
  // rest. One that waited out of sight comes in with the roll instead of appearing whole.
  const bottom = viewport.canvas.height - viewport.padding + 1;
  const ahead = (lead: LyricCard, follower: LyricCard) => y + lead.canvas.height * LYRIC_ACTIVE_SCALE + viewport.gap + follower.canvas.height * LYRIC_PREVIEW_SCALE <= bottom;
  const waited = previous && !ahead(previous, current) ? enter : 1;
  layer.clearRect(0, 0, viewport.canvas.width, viewport.canvas.height);
  const draw = (item: LyricCard, top: number, alpha: number, scale = 1) => {
    if (alpha <= 0) return;
    // Original, wrapped rows and translation move as one complete block.
    // Only the viewport boundary feathers; no per-line crop or delayed detail.
    layer.save();
    layer.translate(x, top); layer.scale(scale, scale);
    layer.globalAlpha = alpha;
    layer.drawImage(item.canvas, 0, 0);
    layer.restore();
  };
  // Both cues rise together; the outgoing block shrinks through the upper mask.
  const travel = oldStep * enter;
  if (previous && leave > 0) draw(previous, y - travel, leave, outgoingScale);
  const currentY = y + oldStep - travel;
  const currentAlpha = time >= cue.start ? 1 : previewAlpha;
  const visibleScale = currentScale + (LYRIC_PREVIEW_SCALE - currentScale) * lastFade;
  const visibleY = currentY - (current.canvas.height * LYRIC_ACTIVE_SCALE + viewport.gap) * lastFade;
  draw(current, visibleY, currentAlpha * (1 - lastFade) * waited, visibleScale);
  // Scale from the shared left origin so both cues stay left-aligned.
  if (next && ahead(current, next)) draw(next, currentY + step, previewAlpha * enter, LYRIC_PREVIEW_SCALE);
  layer.globalAlpha = 1; layer.globalCompositeOperation = "destination-in"; layer.fillStyle = viewport.mask;
  layer.fillRect(0, 0, viewport.canvas.width, viewport.canvas.height); layer.globalCompositeOperation = "source-over";
  c.drawImage(viewport.canvas, w * .04 * s.contentScale, viewport.top);
}
function paintLyrics(c: CanvasRenderingContext2D, s: PreparedStudio, t: number): void {
  // Legacy subtitle/ring projects also use the single left-side layout.
  if (s.project.lyrics.mode !== "off") paintRollingLyrics(c, s, t + s.project.lyrics.offset);
}

/** 作词、作曲、编曲 (shown only when switched on) and any credit typed by hand, on one line where
 * they fit at `size`; otherwise the first two on a line and the rest on the next, rather than all
 * of them set smaller. */
function creditRows(c: CanvasRenderingContext2D, p: VisualizerProject, size: number, width: number, font: string): string[] {
  const parts = !p.text.showCredits ? [] : STUDIO_CREDITS.flatMap(key => { const name = p.text[key]?.trim(); return name ? [`${STUDIO_CREDIT_LABELS[key]} ${name}`] : []; });
  const typed = p.text.credit.trim(); if (typed) parts.push(typed);
  const line = parts.join("\u3000"); if (parts.length < 2) return parts;
  c.save(); c.font = `400 ${size}px ${font}`; const fits = c.measureText(line).width <= width; c.restore();
  return fits ? [line] : [parts.slice(0, 2).join("\u3000"), parts.slice(2).join("\u3000")].filter(Boolean);
}
function paintInformation(c: CanvasRenderingContext2D, p: VisualizerProject, lyricLayout: boolean, contentScale: number): void {
  const { width: w, height: h } = p.scene.canvas;
  c.save(); c.shadowColor = `${p.look.accent}a6`; c.shadowBlur = h * .012;
  const textX = w * .044 * contentScale, max = w * .435 * contentScale, font = STUDIO_FONTS[p.text.font], scale = p.text.scale * Math.min(1, contentScale), labelSize = h * scale;
  // Keep labels just above their body line as the overall text scale changes.
  const above = (baseline: number, size: number) => h * (baseline - (size * .85 + .013) * scale);
  const disc = p.scene.disc, sleeve = disc.mode === "hidden" ? 0 : disc.y * h + Math.min(w, h) * disc.size * Math.min(1, contentScale) / 2 + h * .028;
  const ceiling = Math.max(sleeve, h * .14);
  if (p.text.showAlbum && (p.text.album || p.text.title).trim()) {
    label(c, "Artwork/Album", w * .035 * contentScale, above(.108, .035), labelSize, font, p.look.accent);
    paintText(c, p.text.album || p.text.title, w * .035 * contentScale, h * .108, h * .035 * scale, max, font);
  }
  paintText(c, p.text.collaboration, w * .186 * contentScale, h * .285, h * .080 * scale, w * .285 * contentScale, STUDIO_FONTS.serif, "400");
  if (lyricLayout) {
    // Over the lyrics the title keeps its place above them and takes a second line upward,
    // into the gap under the sleeve; with nothing under it, it comes a little lower first.
    const creditSize = h * .022 * scale, credits = creditRows(c, p, creditSize, w * .285 * contentScale, font);
    const size = h * .078 * scale, top = Math.max(ceiling + h * .012, credits.length ? h * .362 : 0);
    const one = h * .435, lower = p.text.subtitle.trim() ? one : h * .452;
    const block = titleBlock(c, p.text.title, size, max, Math.max(size * .8, lower - top), font, "700");
    paintTitleBlock(c, block, textX, (block.rows.length > 1 ? lower : one) - block.height, font);
    paintText(c, p.text.subtitle, textX, h * .495, h * .026 * scale, max, font);
    // A second line of credits goes up into the gap beside the sleeve, not down onto the title.
    for (const [i, row] of credits.entries()) paintText(c, row, w * .186 * contentScale, h * .35 - (credits.length - 1 - i) * creditSize * 1.45, creditSize, w * .285 * contentScale, font);
    c.restore(); return;
  }
  // Without lyrics the title and the artist are one column between the sleeve and the
  // waveform, each under its label. The column is set in the room there is: its blocks keep an
  // even gap that opens up when there is room to spare, and when a long title or name needs
  // more lines everything is made a little smaller together, never one line squeezed against
  // the next. The artist is never set larger than the title.
  const labelHeight = h * .03 * scale, labelGap = (size: number) => h * (size * .08 + .018) * scale;
  const regionTop = ceiling + h * .012, subtitle = p.text.subtitle.trim(), creditSize = h * .025 * scale;
  const credits = creditRows(c, p, creditSize, max, font);
  const region = h * (credits.length ? .68 : .715) - regionTop - Math.max(0, credits.length - 1) * creditSize * 1.45;
  const head = (block: TitleBlock, size: number) => block.rows.length ? labelHeight + labelGap(size) + block.height : 0;
  const title = titleBlock(c, p.text.title, h * .082 * scale, max, h * .175 * scale, font, "700");
  const artist = titleBlock(c, p.text.artist, Math.min(h * .083 * scale, title.rows[0]?.size ?? Infinity), max, h * .16 * scale, font, "600");
  const both = title.rows.length > 0 && artist.rows.length > 0, least = both ? h * .04 * scale : 0;
  // Both are laid out at their sizes first and then brought down by one factor, so the two
  // keep their proportions and the shape they were given: a title does not lose its second
  // line, or go smaller than the artist, because the artist needed room.
  const set = title.height + artist.height, kept = head(title, .082) + head(artist, .083) - set + (subtitle ? h * .047 * scale : 0) + least;
  const fit = set > 0 ? clamp((region - kept) / set, .4, 1) : 1;
  for (const block of [title, artist]) { for (const row of block.rows) row.size *= fit; block.height *= fit; }
  const total = kept - least + set * fit;
  const gap = both ? clamp((region - total) * .6, least, h * .085) : 0;
  let y = regionTop + Math.max(0, region - total - gap) * .45;
  if (title.rows.length) {
    label(c, "Track Name", textX, y + labelHeight, labelSize, font, p.look.accent);
    y = paintTitleBlock(c, title, textX, y + labelHeight + labelGap(.082), font);
  }
  if (subtitle) { y += h * .047 * scale; paintText(c, p.text.subtitle, textX, y, h * .026 * scale, max, font); }
  if (artist.rows.length) {
    y += gap;
    label(c, "Artist Name", textX, y + labelHeight, labelSize, font, p.look.accent);
    y = paintTitleBlock(c, artist, textX, y + labelHeight + labelGap(.083), font);
  }
  for (const [i, row] of credits.entries()) paintText(c, row, textX, y + h * .051 * scale + i * creditSize * 1.45, creditSize, max, font);
  c.restore();
}

function paintClocks(c: CanvasRenderingContext2D, s: PreparedStudio, t: number): void {
  const { width: w, height: h } = s.project.scene.canvas;
  const left = studioClock(t), right = studioClock(studioDuration(s.timeline) - t), key = `${left}|${right}`;
  let layer = s.clockLayer;
  if (!layer) {
    const canvas = visualizerCanvas(w, Math.ceil(h * .12));
    layer = s.clockLayer = { canvas, context: canvas.getContext("2d")!, key: "", top: Math.floor(h * .9) };
  }
  if (layer.key !== key) {
    const lc = layer.context; lc.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
    lc.shadowColor = s.project.look.accent; lc.shadowBlur = h * .008;
    const y = h * .968 - layer.top, width = w * .04 * s.contentScale;
    paintText(lc, left, w * .023 * s.contentScale, y, h * .026, width, STUDIO_FONTS.sans);
    paintText(lc, right, w * .454 * s.contentScale, y, h * .026, width, STUDIO_FONTS.sans);
    layer.key = key;
  }
  c.drawImage(layer.canvas, 0, layer.top);
}

/** Single visual source of truth for editor, deterministic seeks and offline RGBA export. */
export function drawStudioFrame(c: CanvasRenderingContext2D, s: PreparedStudio, seconds: number): void {
  const p = s.project, { width: w, height: h } = p.scene.canvas;
  const t = clamp(Number.isFinite(seconds) ? seconds : 0, 0, studioDuration(s.timeline));
  const m = sampleStudioMotion(s.motion, t, s.timeline.fps), f = sampleStudioFeatures(s.timeline, t, s.features);
  const shift = 0, rhythm = studioRhythm(s, t, m), ink = s.leftInk;
  c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1; c.globalCompositeOperation = "source-over"; c.shadowBlur = 0;
  c.fillStyle = CANVAS_COLOR; c.fillRect(0, 0, w, h);
  c.save(); arcPath(c, p, shift, "left"); c.clip(); paintLeftLayers(c, s, t, m); c.restore();
  c.save(); arcPath(c, p, shift, "right"); c.clip(); paintRightImage(c, s, m); c.restore();
  paintLights(c, s, t, m, shift, rhythm); paintArc(c, s, f, rhythm);
  if (s.watermark) c.drawImage(s.watermark, w * .984 - s.watermark.width, h * .984 - s.watermark.height);
  // Move the content as one block, independently of backgrounds and the arc.
  // Normalized offsets keep preview, seeks and full-resolution export identical.
  const layout = p.leftContent ?? { x: 0, y: 0, scale: 1 }, anchorX = w * .25 * s.contentScale, anchorY = h * .5;
  c.save(); c.translate(anchorX + layout.x * w, anchorY + layout.y * h);
  c.scale(layout.scale, layout.scale); c.translate(-anchorX, -anchorY);
  paintDisc(c, s, t);
  if (p.text.visible) c.drawImage(s.information, 0, 0);
  paintSmallSpectrum(c, s, f, t, rhythm);
  if (p.text.progress) {
    const x = w * .066 * s.contentScale, width = w * .376 * s.contentScale, y = h * .960, duration = studioDuration(s.timeline), ratio = clamp(t / Math.max(.001, duration));
    c.save(); c.lineWidth = Math.max(1, h * .0018); c.strokeStyle = ink.color; c.globalAlpha = .65; c.beginPath(); c.moveTo(x, y); c.lineTo(x + width, y); c.stroke();
    c.globalAlpha = 1; c.fillStyle = ink.color; c.shadowColor = p.look.accent; c.shadowBlur = h * .008; c.beginPath(); c.arc(x + width * ratio, y, h * .006, 0, Math.PI * 2); c.fill();
    c.restore(); paintClocks(c, s, t);
  }
  paintLyrics(c, s, t); c.restore(); c.restore();
}

export function studioCanvas(s: PreparedStudio, willReadFrequently = true): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = visualizerCanvas(s.project.scene.canvas.width, s.project.scene.canvas.height);
  // The exporter measures both hints, then keeps one context for the whole job.
  // This is a browser hint, not a guarantee of a CPU/GPU implementation.
  const context = canvas.getContext("2d", { alpha: false, willReadFrequently });
  if (!context) throw new Error("Canvas 2D 不可用");
  return [canvas, context];
}
