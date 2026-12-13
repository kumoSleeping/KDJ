import type { AudioVisualizerScene, VisualizerFeatureFrame, VisualizerFeatureTimeline, VisualizerImageTransform } from "../types/audioVisualizer";

export function defaultVisualizerTransform(): VisualizerImageTransform {
  return { image: 0, focus_x: 0.5, focus_y: 0.5, zoom: 1, rotation_deg: 0, mirror_x: false, mirror_y: false, blur: 0 };
}
export function createAudioVisualizerScene(image?: string): AudioVisualizerScene {
  return {
    version: 1, canvas: { width: 1920, height: 1080, fps: 30 }, images: image ? [image] : [],
    left: defaultVisualizerTransform(), right: defaultVisualizerTransform(),
    arc: { position: 0.60, bend: 0.14 },
    disc: { mode: "cover", image: 0, x: 0.27, y: 0.52, size: 0.60, rpm: 6, direction: 1 },
    spectrum: { bands: 48, length: 0.075, sensitivity: 1, smoothing: 0.72, color: [129, 209, 246, 220] },
  };
}
const between = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;
export function validateVisualizerScene(scene: AudioVisualizerScene): void {
  const c = scene.canvas;
  if (scene.version !== 1 || !Number.isInteger(c.width) || !Number.isInteger(c.height) || c.width % 2 || c.height % 2 || !between(c.width, 320, 2560) || !between(c.height, 180, 1440) || c.fps !== 30) throw new Error("可视化画布参数无效");
  if (scene.images.length < 1 || scene.images.length > 3 || scene.images.some((s) => !s.trim())) throw new Error("需要一至三张图片");
  const imageIndex = (i: number) => Number.isInteger(i) && i >= 0 && i < scene.images.length;
  for (const t of [scene.left, scene.right]) {
    if (!imageIndex(t.image) || !between(t.focus_x, 0, 1) || !between(t.focus_y, 0, 1) || !between(t.zoom, 1, 4) || !between(t.rotation_deg, -180, 180) || !between(t.blur, 0, 20)) throw new Error("图片变换参数无效");
  }
  if (!between(scene.arc.position, 0.25, 0.75) || !between(scene.arc.bend, -0.2, 0.2)) throw new Error("弧线参数无效");
  const d = scene.disc;
  if (!imageIndex(d.image) || !["hidden", "disc", "cover"].includes(d.mode) || !between(d.x, 0, 1) || !between(d.y, 0, 1) || !between(d.size, 0.1, 0.85) || !between(d.rpm, 0, 60) || ![-1, 1].includes(d.direction)) throw new Error("唱片参数无效");
  const s = scene.spectrum;
  if (!Number.isInteger(s.bands) || !between(s.bands, 16, 96) || !between(s.length, 0.005, 0.15) || !between(s.sensitivity, 0.1, 4) || !between(s.smoothing, 0, 0.98) || s.color.length !== 4 || s.color.some((v) => !Number.isInteger(v) || !between(v, 0, 255))) throw new Error("频谱参数无效");
}
export function visualizerArcX(scene: AudioVisualizerScene, y: number): number {
  const u = y / scene.canvas.height;
  return scene.canvas.width * (scene.arc.position + scene.arc.bend * (4 * (u - 0.5) ** 2 - 1));
}
export function visualizerArcNormal(scene: AudioVisualizerScene, y: number): [number, number] {
  const slope = scene.canvas.width / scene.canvas.height * scene.arc.bend * 8 * (y / scene.canvas.height - 0.5);
  const norm = Math.sqrt(1 + slope * slope);
  return [1 / norm, -slope / norm];
}
export function visualizerSpectrumRect(scene: AudioVisualizerScene): [number, number, number, number] {
  const w = scene.canvas.width, a = scene.arc.position * w, b = (scene.arc.position - scene.arc.bend) * w;
  const margin = scene.spectrum.length * w + 4;
  const x = Math.max(0, Math.floor(Math.min(a, b) - margin));
  const end = Math.min(w, Math.ceil(Math.max(a, b) + margin));
  return [x, 0, end - x, scene.canvas.height];
}
export function visualizerDiscAngle(scene: AudioVisualizerScene, seconds: number): number {
  return seconds * Math.PI * 2 * scene.disc.rpm / 60 * scene.disc.direction;
}
export function visualizerCropExtent(width: number, height: number, degrees: number): [number, number] {
  const angle = degrees * Math.PI / 180, sin = Math.abs(Math.sin(angle)), cos = Math.abs(Math.cos(angle));
  const even = (v: number) => Math.max(2, Math.ceil(v / 2) * 2);
  return [even(width * cos + height * sin), even(width * sin + height * cos)];
}
export function visualizerFrameIndex(timeline: VisualizerFeatureTimeline, seconds: number): number {
  const count = featureFrameCount(timeline);
  if (!count) return -1;
  const time = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return Math.min(count - 1, Math.floor(time * timeline.fps + 1e-8));
}

/** Values after a frame's bands: bass, rms and onset. */
const FEATURE_EXTRAS = 3, FEATURE_UNIT = 1 / 65535;
export function featureFrameCount(timeline: VisualizerFeatureTimeline): number {
  return Math.floor(timeline.values.length / (timeline.bands + FEATURE_EXTRAS));
}
/** Value `k` of frame `index` (its bands, then `bands` = bass, `bands + 1` = rms, `bands + 2` = onset). */
export function featureValue(timeline: VisualizerFeatureTimeline, index: number, k: number): number {
  return timeline.values[index * (timeline.bands + FEATURE_EXTRAS) + k] * FEATURE_UNIT;
}
/** Frame `index` as fractions, written into `output` when one is given. */
export function featureFrame(timeline: VisualizerFeatureTimeline, index: number, output?: VisualizerFeatureFrame): VisualizerFeatureFrame {
  const result = output ?? { bands: [], bass: 0, rms: 0, onset: 0 }, n = timeline.bands, base = index * (n + FEATURE_EXTRAS), v = timeline.values;
  result.bands.length = n;
  for (let i = 0; i < n; i++) result.bands[i] = v[base + i] * FEATURE_UNIT;
  result.bass = v[base + n] * FEATURE_UNIT; result.rms = v[base + n + 1] * FEATURE_UNIT; result.onset = v[base + n + 2] * FEATURE_UNIT;
  return result;
}
/** A timeline from fractions; tests and stand-ins build theirs with it. */
export function featureTimeline(frames: VisualizerFeatureFrame[], head: { sample_rate: number; sample_count: number; fps: number; bands?: number }): VisualizerFeatureTimeline {
  const bands = head.bands ?? frames[0]?.bands.length ?? 0, stride = bands + FEATURE_EXTRAS, values = new Uint16Array(frames.length * stride);
  const unit = (x: number) => Math.round(Math.min(1, Math.max(0, x || 0)) * 65535);
  frames.forEach((f, i) => {
    for (let b = 0; b < bands; b++) values[i * stride + b] = unit(f.bands[b]);
    values[i * stride + bands] = unit(f.bass); values[i * stride + bands + 1] = unit(f.rms); values[i * stride + bands + 2] = unit(f.onset);
  });
  return { version: 2, sample_rate: head.sample_rate, sample_count: head.sample_count, fps: head.fps, bands, values };
}

/** The server's analysis (`analysis_body`, studio.rs): `KDJF`, the head's length (u32 LE), the head
 * as JSON, zeros to a multiple of 4, then the values as u16 LE. */
export function decodeStudioAnalysis(buffer: ArrayBuffer): { timeline: VisualizerFeatureTimeline; signature: string; missing_tail?: number } {
  const bytes = new Uint8Array(buffer), view = new DataView(buffer);
  if (bytes.length < 8 || String.fromCharCode(...bytes.subarray(0, 4)) !== "KDJF") throw new Error("可视化分析结果无法识别");
  const length = view.getUint32(4, true), start = Math.ceil((8 + length) / 4) * 4;
  if (start > bytes.length || (bytes.length - start) % 2) throw new Error("可视化分析结果不完整");
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length))) as { version: 2; sample_rate: number; sample_count: number; fps: number; bands: number; signature: string; missing_tail?: number };
  const count = (bytes.length - start) / 2, values = new Uint16Array(count);
  // Little-endian on the wire whatever the machine: read through the view, not a cast of the buffer.
  for (let i = 0; i < count; i++) values[i] = view.getUint16(start + i * 2, true);
  if (values.length % (head.bands + FEATURE_EXTRAS)) throw new Error("可视化分析结果不完整");
  const { signature, missing_tail, ...rest } = head;
  return { timeline: { ...rest, values }, signature, ...(missing_tail === undefined ? {} : { missing_tail }) };
}
