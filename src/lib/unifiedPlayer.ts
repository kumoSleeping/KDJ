import { invoke } from "@tauri-apps/api/core";
import { isEditorWindow } from "./windowRole";
import { requestKvjTransport } from "./kvjWindow";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  addStateListener,
  dispose,
  getState,
  initialize,
  pause,
  play,
  seekTo,
  setQueue as setNativeQueue,
  setRate,
  setSource,
  setVolume,
  type NativeAudioState,
} from "tauri-plugin-native-audio-api";
import type { FilterResonance, Track } from "../types";
import { clampPerformanceDeckPosition } from "./deckPosition";
import { clampPlatterVelocity, type UnifiedPlatterEvent } from "./platter";
import { LoopToggleParity } from "./loopToggleLane";
import { MIDI_JOG_NUDGE_HOLD_MS } from "./midiJog";
import { djEngine } from "./djMix";
import { getDeckOutputGain, normalizeMasterVolume } from "./masterVolume";
import { EQ_GRAPH_BAND_COUNT } from "./eqGraph";
import { usesRemotePlaybackSource } from "./playbackTrackSource";
import {
  SYNC_PHASE_TOLERANCE_SEC,
  syncFollowerSeekPositionWithLead,
} from "./beatGridSync";

export type UnifiedPlayerStatus = "idle" | "loading" | "paused" | "playing" | "ended" | "error";
export type UnifiedPlayerKind = "desktop-native" | "mobile-native" | "browser-preview";
export type { UnifiedPlatterEvent } from "./platter";

export interface UnifiedPlayerState {
  trackId: number | null;
  preparedTrackId: number | null;
  status: UnifiedPlayerStatus;
  currentTime: number;
  duration: number;
  playing: boolean;
  buffering: boolean;
  transitioning: boolean;
  rate: number;
  error: string;
  sync: UnifiedSyncState;
  decks: [UnifiedDeckState, UnifiedDeckState];
}

export type UnifiedSyncPhase =
  | "disabled"
  | "acquiring"
  | "locked"
  | "correcting"
  | "suspended"
  | "degraded";

export interface UnifiedSyncState {
  enabled: boolean;
  leader: 0 | 1;
  follower: 0 | 1;
  phase: UnifiedSyncPhase;
  phaseErrorSeconds: number;
  correctionRate: number;
  targetBpm: number;
  multiple: number;
}

export interface UnifiedDeckState {
  trackId: number | null;
  currentTime: number;
  duration: number;
  playing: boolean;
  desiredPlaying: boolean;
  buffering: boolean;
  /** True only after a STEM callback source has actually been installed on this Deck. */
  stemEnabled: boolean;
  outputBufferMs: number;
  minimumOutputBufferMs: number;
  outputUnderruns: number;
  scratchCacheRequests: number;
  scratchCacheMisses: number;
  scratchCacheLoads: number;
  scratchCacheFailures: number;
  /** Post-EQ peak in linear full scale; values >= 1 indicate clipping. */
  peakLevel: number;
  rate: number;
  /** Persistent musical-key transpose, in equal-tempered semitones. */
  pitchSemitones: number;
  /** Worker-adopted Rubber Band rate; this can lead the PCM already queued for the callback. */
  appliedRate: number;
  /** Rate tagged on PCM that has reached the callback-facing output ring. */
  audibleRate: number;
  targetRateRevision: number;
  appliedRateRevision: number;
  audibleRateRevision: number;
  discontinuityRevision: number;
  scratchHeld: boolean;
  /** 引擎级无缝循环窗口（曲目秒）；null 表示线性播放。 */
  loopStart: number | null;
  loopLength: number | null;
  effectiveLoopGeneration: number;
  effectiveLoopStart: number | null;
  effectiveLoopLength: number | null;
  loopWrapCount: number;
  loopStallFrames: number;
}

export interface UnifiedDeckMixer {
  channelGain: number;
  trimDb: number;
  lowDb: number;
  midDb: number;
  highDb: number;
  filter: number;
}

export type UnifiedFxKind =
  | "echo"
  | "reverb"
  | "flanger"
  | "phaser"
  | "bitCrusher"
  | "gate"
  | "alarm"
  | "hydrant"
  | "rocket";

export interface UnifiedFxSlot {
  kind: UnifiedFxKind;
  enabled: boolean;
  /** Crossfade from the dry input to this slot's wet output. */
  mix: number;
  /** Effect-specific control such as LFO rate, delay time, decay, or macro progress. */
  parameter: number;
}

export interface UnifiedDeckFx {
  slots: [UnifiedFxSlot, UnifiedFxSlot, UnifiedFxSlot];
  pad: number;
  beatSeconds: number;
}

export interface UnifiedDeckSyncRequest {
  follower: 0 | 1;
  master: 0 | 1;
  rate: number;
  followerBpm: number;
  followerFirstBeat: number;
  masterBpm: number;
  masterFirstBeat: number;
  beatsPerBar?: number;
}

export interface UnifiedTransitionPlan {
  eq: boolean;
  filter: boolean;
  vocalCut: boolean;
  echo: boolean;
  alarm: boolean;
  hydrant: boolean;
  beatSeconds: number;
}

export interface UnifiedPlayerSource {
  src: string;
  track: Track;
  /** Monotonic manager replacement intent. Rust uses it in addition to track identity. */
  intentId?: number;
  artworkUrl?: string;
  position?: number;
  rate?: number;
  autoplay?: boolean;
  stemEnabled?: boolean;
  stemCachePath?: string;
  stemMask?: number;
  stemGains?: [number, number, number, number];
}

export interface UnifiedBeatGrid {
  bpm: number;
  beatOrigin: number;
  downbeatOrigin: number | null;
  beatsPerBar: number;
  confidence: number;
  beats: number[];
  downbeats: number[];
  revision: string;
}

export interface UnifiedPlayer {
  readonly kind: UnifiedPlayerKind;
  readonly supportsRealtimeDj: boolean;
  initialize(): Promise<UnifiedPlayerState>;
  load(source: UnifiedPlayerSource): Promise<UnifiedPlayerState>;
  loadDeck(deck: 0 | 1, source: UnifiedPlayerSource): Promise<UnifiedPlayerState>;
  prepare(source: UnifiedPlayerSource): Promise<UnifiedPlayerState>;
  handoff(
    trackId: number,
    position: number,
    seconds: number,
    plan?: UnifiedTransitionPlan,
  ): Promise<UnifiedPlayerState>;
  setQueue(sources: UnifiedPlayerSource[]): Promise<UnifiedPlayerState>;
  /** Update musical metadata for the accepted source without reopening media. */
  updateBeatGrid?(track: Track, intentId: number): Promise<UnifiedPlayerState>;
  play(): Promise<UnifiedPlayerState>;
  pause(): Promise<UnifiedPlayerState>;
  /** Explicit source replacement fence: silence current output without waiting behind UI commandTail. */
  interruptPause(): Promise<UnifiedPlayerState>;
  /** Stop and physically remove the installed source before resolving an unrelated online track. */
  interruptClear(): Promise<UnifiedPlayerState>;
  playDeck(deck: 0 | 1): Promise<UnifiedPlayerState>;
  pauseDeck(deck: 0 | 1): Promise<UnifiedPlayerState>;
  setDeckPfl(deck: 0 | 1, enabled: boolean): Promise<UnifiedPlayerState>;
  /** One normalized pointer/touch/MIDI platter state machine. Velocity is in signed 1x units. */
  controlDeckPlatter(deck: 0 | 1, event: UnifiedPlatterEvent): Promise<UnifiedPlayerState>;
  seekDeck(deck: 0 | 1, seconds: number): Promise<UnifiedPlayerState>;
  /** Seek a paused physical Deck and resume only after its replacement stream is ready. */
  seekDeckAndPlay(deck: 0 | 1, seconds: number): Promise<UnifiedPlayerState>;
  /** Transient jog-wheel pitch bend; does not mutate the Deck's persistent TEMPO. */
  nudgeDeck(deck: 0 | 1, amount: number): Promise<UnifiedPlayerState>;
  setDeckRate(deck: 0 | 1, rate: number): Promise<UnifiedPlayerState>;
  setDeckPitch(deck: 0 | 1, semitones: number): Promise<UnifiedPlayerState>;
  /** Linked SYNC tempo update applied to both callback clocks at one boundary. */
  setDeckRates(rates: [number, number]): Promise<UnifiedPlayerState>;
  /** Native-clock BPM + downbeat alignment for one follower Deck. */
  syncDeck(request: UnifiedDeckSyncRequest): Promise<UnifiedPlayerState>;
  clearSync(): Promise<UnifiedPlayerState>;
  setDeckMixer(deck: 0 | 1, mixer: UnifiedDeckMixer): Promise<UnifiedPlayerState>;
  setDeckFx(deck: 0 | 1, fx: UnifiedDeckFx): Promise<UnifiedPlayerState>;
  setFilterResonance(resonance: FilterResonance): Promise<UnifiedPlayerState>;
  setDeckStems(
    trackId: number,
    enabled: boolean,
    cachePath: string,
    mask: number,
    gains?: [number, number, number, number],
  ): Promise<UnifiedPlayerState>;
  /** Toggle Auto Loop; Rust captures loop-in from the native callback clock. */
  toggleDeckLoop(deck: 0 | 1, length: number, quantize?: boolean): Promise<UnifiedPlayerState>;
  /** Resize the active loop while preserving its native loop-in frame. */
  resizeDeckLoop(deck: 0 | 1, length: number): Promise<UnifiedPlayerState>;
  seek(seconds: number): Promise<UnifiedPlayerState>;
  setRate(rate: number): Promise<UnifiedPlayerState>;
  setVolume(volume: number): Promise<UnifiedPlayerState>;
  setEq(lowDb: number, highDb: number): Promise<UnifiedPlayerState>;
  setTransportFade(enabled: boolean): Promise<UnifiedPlayerState>;
  /** 单曲循环：当前歌放完由播放内核从头重播，不报 ended。 */
  setRepeatTrack(enabled: boolean): Promise<UnifiedPlayerState>;
  state(): UnifiedPlayerState;
  refresh(): Promise<UnifiedPlayerState>;
  subscribe(listener: (state: UnifiedPlayerState, previous: UnifiedPlayerState) => void): () => void;
  dispose(): Promise<void>;
}

const INITIAL_STATE: UnifiedPlayerState = {
  trackId: null,
  preparedTrackId: null,
  status: "idle",
  currentTime: 0,
  duration: 0,
  playing: false,
  buffering: false,
  transitioning: false,
  rate: 1,
  error: "",
  sync: {
    enabled: false,
    leader: 0,
    follower: 1,
    phase: "disabled",
    phaseErrorSeconds: 0,
    correctionRate: 1,
    targetBpm: 0,
    multiple: 1,
  },
  decks: [0, 1].map(() => ({
    trackId: null,
    currentTime: 0,
    duration: 0,
    playing: false,
    desiredPlaying: false,
    buffering: false,
    stemEnabled: false,
    outputBufferMs: 0,
    minimumOutputBufferMs: 0,
    outputUnderruns: 0,
    scratchCacheRequests: 0,
    scratchCacheMisses: 0,
    scratchCacheLoads: 0,
    scratchCacheFailures: 0,
    peakLevel: 0,
    rate: 1,
    pitchSemitones: 0,
    appliedRate: 1,
    audibleRate: 1,
    targetRateRevision: 0,
    appliedRateRevision: 0,
    audibleRateRevision: 0,
    discontinuityRevision: 0,
    scratchHeld: false,
    loopStart: null,
    loopLength: null,
    effectiveLoopGeneration: 0,
    effectiveLoopStart: null,
    effectiveLoopLength: null,
    loopWrapCount: 0,
    loopStallFrames: 0,
  })) as [UnifiedDeckState, UnifiedDeckState],
};

abstract class PlayerStateOwner {
  protected snapshot: UnifiedPlayerState = INITIAL_STATE;
  protected listeners = new Set<
    (state: UnifiedPlayerState, previous: UnifiedPlayerState) => void
  >();

  protected publish(next: UnifiedPlayerState): UnifiedPlayerState {
    const previous = this.snapshot;
    if (
      next.trackId === previous.trackId &&
      next.preparedTrackId === previous.preparedTrackId &&
      next.status === previous.status &&
      next.currentTime === previous.currentTime &&
      next.duration === previous.duration &&
      next.playing === previous.playing &&
      next.buffering === previous.buffering &&
      next.transitioning === previous.transitioning &&
      next.rate === previous.rate &&
      next.error === previous.error &&
      next.decks === previous.decks
    ) {
      return previous;
    }
    this.snapshot = next;
    for (const listener of this.listeners) listener(next, previous);
    return next;
  }

  state(): UnifiedPlayerState {
    return this.snapshot;
  }

  subscribe(
    listener: (state: UnifiedPlayerState, previous: UnifiedPlayerState) => void,
  ): () => void {
    this.listeners.add(listener);
    listener(this.snapshot, this.snapshot);
    return () => this.listeners.delete(listener);
  }
}

function normalizedMobile(raw: NativeAudioState): UnifiedPlayerState {
  return {
    trackId: typeof raw.id === "number" ? raw.id : null,
    preparedTrackId: null,
    status: raw.status === "playing" ? "playing" : raw.status === "ended" ? "ended" : raw.status === "error" ? "error" : raw.status === "loading" ? "loading" : raw.id == null ? "idle" : "paused",
    currentTime: Number.isFinite(raw.currentTime) ? Math.max(0, raw.currentTime) : 0,
    duration: Number.isFinite(raw.duration) ? Math.max(0, raw.duration) : 0,
    playing: raw.isPlaying,
    buffering: raw.buffering,
    transitioning: false,
    rate: Number.isFinite(raw.rate) && raw.rate > 0 ? raw.rate : 1,
    error: raw.error ?? "",
    sync: INITIAL_STATE.sync,
    decks: INITIAL_STATE.decks,
  };
}

class MobileNativePlayer extends PlayerStateOwner implements UnifiedPlayer {
  readonly kind = "mobile-native" as const;
  readonly supportsRealtimeDj = false;
  private initPromise: Promise<UnifiedPlayerState> | null = null;
  private removeNativeListener: (() => void) | null = null;
  /** React effects can request load and play in the same commit; serialize native mutations. */
  private operations: Promise<void> = Promise.resolve();

  initialize(): Promise<UnifiedPlayerState> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      this.removeNativeListener = await addStateListener((state) =>
        this.publish(normalizedMobile(state)),
      );
      return this.publish(normalizedMobile(await initialize()));
    })().catch((error) => {
      this.removeNativeListener?.();
      this.removeNativeListener = null;
      this.initPromise = null;
      throw error;
    });
    return this.initPromise;
  }

  private enqueue(operation: () => Promise<NativeAudioState>): Promise<UnifiedPlayerState> {
    const result = this.operations.then(async () => {
      await this.initialize();
      return this.publish(normalizedMobile(await operation()));
    });
    this.operations = result.then(() => undefined, () => undefined);
    return result;
  }

  load({ src, track, artworkUrl }: UnifiedPlayerSource): Promise<UnifiedPlayerState> {
    return this.enqueue(() =>
      setSource({
        src,
        id: track.id,
        title: track.title || track.filename,
        artist: track.artist || undefined,
        album: track.album || undefined,
        artworkUrl,
      }),
    );
  }

  loadDeck(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  prepare(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("移动连续播放模式不支持实时双 Deck prepare"));
  }

  handoff(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("移动连续播放模式不支持实时双 Deck handoff"));
  }

  setQueue(sources: UnifiedPlayerSource[]): Promise<UnifiedPlayerState> {
    return this.enqueue(() =>
      setNativeQueue(
        sources.map(({ src, track, artworkUrl }) => ({
          src,
          id: track.id,
          title: track.title || track.filename,
          artist: track.artist || undefined,
          album: track.album || undefined,
          artworkUrl,
        })),
      ),
    );
  }

  play(): Promise<UnifiedPlayerState> {
    return this.enqueue(play);
  }

  pause(): Promise<UnifiedPlayerState> {
    return this.enqueue(pause);
  }

  interruptPause(): Promise<UnifiedPlayerState> {
    return this.pause();
  }

  interruptClear(): Promise<UnifiedPlayerState> {
    return this.pause();
  }

  playDeck(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  pauseDeck(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  setDeckPfl(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  controlDeckPlatter(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  seekDeck(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  seekDeckAndPlay(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  nudgeDeck(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  setDeckRate(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  setDeckPitch(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持实时调性调整"));
  }

  setDeckRates(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  syncDeck(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("iOS 连续播放模式不支持双 Deck"));
  }

  clearSync(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setDeckMixer(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setDeckFx(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setFilterResonance(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setDeckStems(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("当前播放器不支持 STEM"));
  }

  toggleDeckLoop(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("当前播放器不支持 LOOP"));
  }

  resizeDeckLoop(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("当前播放器不支持 LOOP"));
  }

  seek(seconds: number): Promise<UnifiedPlayerState> {
    return this.enqueue(() => seekTo(Math.max(0, seconds)));
  }

  setRate(rate: number): Promise<UnifiedPlayerState> {
    return this.enqueue(() => setRate(rate));
  }

  setVolume(volume: number): Promise<UnifiedPlayerState> {
    return this.enqueue(() => setVolume(Math.min(1, Math.max(0, volume))));
  }

  setEq(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setTransportFade(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setRepeatTrack(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  async refresh(): Promise<UnifiedPlayerState> {
    await this.initialize();
    return this.publish(normalizedMobile(await getState()));
  }

  async dispose(): Promise<void> {
    this.removeNativeListener?.();
    this.removeNativeListener = null;
    this.initPromise = null;
    await dispose();
    this.publish(INITIAL_STATE);
  }
}

type DesktopPlaybackPhase =
  | "idle"
  | "loading"
  | "ready"
  | "playing"
  | "paused"
  | "seeking"
  | "transitioning"
  | "ended"
  | "error";

interface DesktopPlaybackSnapshotRaw {
  sequence: number;
  lastCommandId: number;
  phase: DesktopPlaybackPhase;
  trackId: number | null;
  preparedTrackId: number | null;
  title: string;
  artist: string;
  album: string;
  artworkUrl: string | null;
  currentTime: number;
  duration: number;
  desiredPlaying: boolean;
  isPlaying: boolean;
  buffering: boolean;
  transitioning: boolean;
  rate: number;
  volume: number;
  error: string;
  sync?: {
    enabled?: boolean;
    leader?: number;
    follower?: number;
    phase?: UnifiedSyncPhase;
    phaseErrorSeconds?: number;
    correctionRate?: number;
    targetBpm?: number;
    multiple?: number;
  };
  decks: [DesktopDeckSnapshotRaw, DesktopDeckSnapshotRaw];
}

interface DesktopDeckSnapshotRaw {
  trackId: number | null;
  currentTime: number;
  duration: number;
  desiredPlaying: boolean;
  isPlaying: boolean;
  rate: number;
  pitchSemitones?: number;
  appliedRate?: number;
  audibleRate?: number;
  targetRateRevision?: number;
  appliedRateRevision?: number;
  audibleRateRevision?: number;
  discontinuityRevision?: number;
  scratchHeld?: boolean;
  buffering: boolean;
  stemEnabled?: boolean;
  outputBufferMs?: number;
  minimumOutputBufferMs?: number;
  outputUnderruns?: number;
  scratchCacheRequests?: number;
  scratchCacheMisses?: number;
  scratchCacheLoads?: number;
  scratchCacheFailures?: number;
  peakLevel?: number;
  loopStart?: number | null;
  loopLength?: number | null;
  effectiveLoopGeneration?: number;
  effectiveLoopStart?: number | null;
  effectiveLoopLength?: number | null;
  loopWrapCount?: number;
  loopStallFrames?: number;
}

interface DesktopCommandAckRaw {
  commandId: number;
  acceptedSequence: number;
  snapshot: DesktopPlaybackSnapshotRaw;
}

interface DesktopControlAckRaw {
  acceptedSequence: number;
}

interface DesktopLevelsRaw {
  peaks: [number, number];
  bands: [number[], number[]];
}

interface DesktopPlaybackClockRaw {
  outputFrame: number;
  outputSampleRate: number;
  callbackTimeNs: number;
  presentationTimeNs: number;
  foregroundDeck: number;
  decks: [DesktopPlaybackDeckClockRaw, DesktopPlaybackDeckClockRaw];
}

interface DesktopPlaybackDeckClockRaw {
  trackId: number | null;
  sourceId: number;
  currentTime: number;
  targetRate: number;
  appliedRate: number;
  audibleRate: number;
  targetRevision: number;
  appliedRevision: number;
  audibleRevision: number;
  discontinuityRevision: number;
  playing: boolean;
  scratchHeld: boolean;
  loopGeneration: number;
  loopStart: number | null;
  loopLength: number | null;
  loopWrapCount: number;
  loopStallFrames: number;
}

export interface LiveDeckClock extends DesktopPlaybackDeckClockRaw {
  /** Same clock domain as performance.now(). */
  clientPresentationTimeMs: number;
}

interface TauriEvent<T> {
  payload: T;
}

const liveDeckLevels: [number, number] = [0, 0];
const liveDeckSpectrum: [number[], number[]] = [
  new Array<number>(EQ_GRAPH_BAND_COUNT).fill(0),
  new Array<number>(EQ_GRAPH_BAND_COUNT).fill(0),
];
let liveDeckLevelsActive = false;
let livePlaybackClock: [LiveDeckClock | null, LiveDeckClock | null] = [null, null];
let liveForegroundDeck: 0 | 1 = 0;
let liveClockOffsetMs: number | null = null;
let liveClockLastOutputFrame = 0;
const liveClockListeners = new Set<() => void>();
/** 高频电平（~30Hz 轻量事件，绕开 10Hz 全量快照）：电平表在 rAF 里直读，不走 React 状态。 */
export function getLiveDeckPeak(deck: 0 | 1): number | null {
  return liveDeckLevelsActive ? liveDeckLevels[deck] : null;
}

/** Fixed-width post-EQ levels are mutated by the Tauri event listener and read directly in rAF. */
export function getLiveDeckSpectrum(deck: 0 | 1): readonly number[] | null {
  return liveDeckLevelsActive ? liveDeckSpectrum[deck] : null;
}

export function getLiveDeckClock(deck: 0 | 1): LiveDeckClock | null {
  return livePlaybackClock[deck];
}

export function getLiveForegroundDeck(): 0 | 1 {
  return liveForegroundDeck;
}

export function subscribeLivePlaybackClock(listener: () => void): () => void {
  liveClockListeners.add(listener);
  return () => liveClockListeners.delete(listener);
}

function acceptPlaybackClock(raw: DesktopPlaybackClockRaw): void {
  const now = performance.now();
  const callbackMs = Math.max(0, raw.callbackTimeNs) / 1_000_000;
  const offsetSample = now - callbackMs;
  if (raw.outputFrame < liveClockLastOutputFrame || liveClockOffsetMs === null) {
    // Device reopen starts a new CPAL StreamInstant origin.
    liveClockOffsetMs = offsetSample;
  } else {
    // IPC/actor delay can only make this sample larger. Retaining the minimum maps the two
    // monotonic clocks without letting event jitter pull the waveform behind the speaker.
    liveClockOffsetMs = Math.min(liveClockOffsetMs, offsetSample);
  }
  liveClockLastOutputFrame = raw.outputFrame;
  liveForegroundDeck = raw.foregroundDeck === 1 ? 1 : 0;
  const clientPresentationTimeMs = Math.max(0, raw.presentationTimeNs) / 1_000_000
    + liveClockOffsetMs;
  livePlaybackClock = raw.decks.map((deck) => ({
    ...deck,
    clientPresentationTimeMs,
  })) as [LiveDeckClock, LiveDeckClock];
  liveClockListeners.forEach((listener) => listener());
}

function normalizedDesktop(raw: DesktopPlaybackSnapshotRaw): UnifiedPlayerState {
  const status: UnifiedPlayerStatus =
    raw.phase === "error"
      ? "error"
      : raw.phase === "ended"
        ? "ended"
        : raw.phase === "loading" || raw.phase === "seeking"
          ? "loading"
          : raw.phase === "playing" || raw.phase === "transitioning"
            ? "playing"
            : raw.trackId === null
              ? "idle"
              : "paused";
  return {
    trackId: raw.trackId,
    preparedTrackId: raw.preparedTrackId,
    status,
    currentTime: Number.isFinite(raw.currentTime) ? raw.currentTime : 0,
    duration: Number.isFinite(raw.duration) ? Math.max(0, raw.duration) : 0,
    // The button renders coordinator intent. `isPlaying` is hardware truth and remains available
    // in the raw contract, but using it here would reintroduce one-buffer play/pause flicker.
    playing: raw.desiredPlaying,
    buffering: raw.buffering,
    transitioning: raw.transitioning,
    rate: Number.isFinite(raw.rate) && raw.rate > 0 ? raw.rate : 1,
    error: raw.error ?? "",
    sync: {
      enabled: raw.sync?.enabled ?? false,
      leader: raw.sync?.leader === 1 ? 1 : 0,
      follower: raw.sync?.follower === 0 ? 0 : 1,
      phase: raw.sync?.phase ?? "disabled",
      phaseErrorSeconds: Number.isFinite(raw.sync?.phaseErrorSeconds)
        ? raw.sync?.phaseErrorSeconds as number
        : 0,
      correctionRate: Number.isFinite(raw.sync?.correctionRate)
        ? raw.sync?.correctionRate as number
        : 1,
      targetBpm: Number.isFinite(raw.sync?.targetBpm) ? raw.sync?.targetBpm as number : 0,
      multiple: raw.sync?.multiple === 0.5 || raw.sync?.multiple === 2
        ? raw.sync.multiple
        : 1,
    },
    decks: raw.decks.map((deck) => ({
      trackId: deck.trackId,
      currentTime: Number.isFinite(deck.currentTime) ? deck.currentTime : 0,
      duration: Number.isFinite(deck.duration) ? Math.max(0, deck.duration) : 0,
      playing: deck.isPlaying,
      desiredPlaying: deck.desiredPlaying ?? false,
      buffering: deck.buffering ?? false,
      stemEnabled: deck.stemEnabled ?? false,
      outputBufferMs: Math.max(0, deck.outputBufferMs ?? 0),
      minimumOutputBufferMs: Math.max(0, deck.minimumOutputBufferMs ?? 0),
      outputUnderruns: Math.max(0, deck.outputUnderruns ?? 0),
      scratchCacheRequests: Math.max(0, deck.scratchCacheRequests ?? 0),
      scratchCacheMisses: Math.max(0, deck.scratchCacheMisses ?? 0),
      scratchCacheLoads: Math.max(0, deck.scratchCacheLoads ?? 0),
      scratchCacheFailures: Math.max(0, deck.scratchCacheFailures ?? 0),
      peakLevel: Number.isFinite(deck.peakLevel) ? Math.max(0, deck.peakLevel ?? 0) : 0,
      rate: Number.isFinite(deck.rate) && deck.rate > 0 ? deck.rate : 1,
      pitchSemitones: Number.isFinite(deck.pitchSemitones)
        ? Math.max(-12, Math.min(12, deck.pitchSemitones as number))
        : 0,
      appliedRate: Number.isFinite(deck.appliedRate) && (deck.appliedRate ?? 0) > 0
        ? deck.appliedRate as number
        : Number.isFinite(deck.rate) && deck.rate > 0 ? deck.rate : 1,
      audibleRate: Number.isFinite(deck.audibleRate)
        ? deck.audibleRate as number
        : Number.isFinite(deck.rate) && deck.rate > 0 ? deck.rate : 1,
      targetRateRevision: Math.max(0, deck.targetRateRevision ?? 0),
      appliedRateRevision: Math.max(0, deck.appliedRateRevision ?? 0),
      audibleRateRevision: Math.max(0, deck.audibleRateRevision ?? 0),
      discontinuityRevision: Math.max(0, deck.discontinuityRevision ?? 0),
      scratchHeld: deck.scratchHeld ?? false,
      loopStart: typeof deck.loopStart === "number" ? deck.loopStart : null,
      loopLength: typeof deck.loopLength === "number" ? deck.loopLength : null,
      effectiveLoopGeneration: deck.effectiveLoopGeneration ?? 0,
      effectiveLoopStart:
        typeof deck.effectiveLoopStart === "number" ? deck.effectiveLoopStart : null,
      effectiveLoopLength:
        typeof deck.effectiveLoopLength === "number" ? deck.effectiveLoopLength : null,
      loopWrapCount: deck.loopWrapCount ?? 0,
      loopStallFrames: deck.loopStallFrames ?? 0,
    })) as [UnifiedDeckState, UnifiedDeckState],
  };
}

class DesktopNativePlayer extends PlayerStateOwner implements UnifiedPlayer {
  readonly kind = "desktop-native" as const;
  readonly supportsRealtimeDj = true;
  private initPromise: Promise<UnifiedPlayerState> | null = null;
  private initialized = false;
  private unlisten: UnlistenFn | null = null;
  private unlistenLevels: UnlistenFn | null = null;
  private unlistenClock: UnlistenFn | null = null;
  private eventsPaused = false;
  private eventsTail: Promise<void> = Promise.resolve();
  private sequence = 0;
  private nextCommandId = 1;
  /** Tauri invoke 可以并发越序到达；播放命令必须和 commandId 保持同一顺序。 */
  private commandTail: Promise<void> = Promise.resolve();
  /** Number of commands running or already reserved behind the serialized tail. */
  private commandDepth = 0;
  /** Manager source replacement bypasses background/transport work and keeps one latest waiter. */
  private loadTail: Promise<void> = Promise.resolve();
  private loadDepth = 0;
  /** 队列更新是可丢弃的后台意图；只合并尚未进入 IPC 的旧队列更新。 */
  private queueRevision = 0;
  /** 预测预热同样只保留最后一个尚未进入 IPC 的候选。 */
  private prepareRevision = 0;
  /** 播放/暂停是可合并意图；快速触摸只保留尚未进入 IPC 的最后状态。 */
  private transportRevision = 0;
  /** 主音量走独立控制通道：最多一个在途，排队的只留最新值。 */
  private volumeRevision = 0;
  private volumeTail: Promise<void> = Promise.resolve();
  private loadRevision = 0;
  /** Latest user intent, included atomically in every manager Load. */
  private intendedVolume = getDeckOutputGain();
  /** TEMPO 走独立控制通道，不占用 load/seek 的 commandId 队列。 */
  private rateTails: [Promise<void>, Promise<void>] = [Promise.resolve(), Promise.resolve()];
  /** Jog 边缘缓动同样走最新值控制通道；旧 tick 不得积压到下一次表演。 */
  private nudgeTails: [Promise<void>, Promise<void>] = [Promise.resolve(), Promise.resolve()];
  private mixerTails: [Promise<void>, Promise<void>] = [Promise.resolve(), Promise.resolve()];
  /** At most one platter velocity per Deck enters IPC; queued samples collapse to the latest. */
  private platterTails: [Promise<void>, Promise<void>] = [Promise.resolve(), Promise.resolve()];
  private platterRevisions: [number, number] = [0, 0];
  private platterSessions: [
    { id: number; sequence: number; velocity: number; validForMs: number } | null,
    { id: number; sequence: number; velocity: number; validForMs: number } | null,
  ] = [null, null];
  private nextScratchGestureId = 1;
  /** 高频 jog seek 只保留尚未进入 IPC 的最后一个位置。 */
  private seekTails: [Promise<void>, Promise<void>] = [Promise.resolve(), Promise.resolve()];
  /** TEMPO 与混音手势相同：每个物理 Deck 只保留尚未进入 IPC 的最新值。 */
  private deckRateRevisions: [number, number] = [0, 0];
  private deckPitchRevisions: [number, number] = [0, 0];
  private deckNudgeRevisions: [number, number] = [0, 0];
  private deckSeekRevisions: [number, number] = [0, 0];
  /** Resize keeps only the latest value; queued toggle edges retain their final parity. */
  private loopRevisions: [number, number] = [0, 0];
  /** Clicks queued behind one in-flight edge collapse by parity, preserving the final on/off. */
  private loopToggleParity = [new LoopToggleParity(), new LoopToggleParity()] as const;
  /** 每个物理 Deck 的高频旋钮手势只让最新值进入 IPC，旧值不能排队追赶。 */
  private deckMixerRevisions: [number, number] = [0, 0];
  private deckFxRevisions: [number, number] = [0, 0];

  private listenState(): Promise<UnlistenFn> {
    return listen<DesktopPlaybackSnapshotRaw>(
      "playback-state",
      (event: TauriEvent<DesktopPlaybackSnapshotRaw>) => this.accept(event.payload),
    );
  }

  private listenClock(): Promise<UnlistenFn> {
    return listen<DesktopPlaybackClockRaw>(
      "playback-clock",
      (event: TauriEvent<DesktopPlaybackClockRaw>) => acceptPlaybackClock(event.payload),
    );
  }

  /**
   * A hidden secondary window detaches its per-tick listeners; Tauri then stops delivering
   * those events to this WebView at all. Resuming reattaches them and resyncs from a fresh
   * snapshot, since paused playback emits no further state ticks.
   */
  setEventsPaused(paused: boolean): Promise<void> {
    this.eventsPaused = paused;
    const run = this.eventsTail.then(async () => {
      if (!this.initPromise) return;
      await this.initPromise.catch(() => undefined);
      if (!this.initialized) return;
      if (this.eventsPaused) {
        this.unlisten?.();
        this.unlisten = null;
        this.unlistenClock?.();
        this.unlistenClock = null;
        // A stale clock anchor must not be projected forward after resume.
        livePlaybackClock = [null, null];
        return;
      }
      if (this.unlisten && this.unlistenClock) return;
      if (!this.unlisten) this.unlisten = await this.listenState();
      if (!this.unlistenClock) this.unlistenClock = await this.listenClock();
      this.accept(await invoke<DesktopPlaybackSnapshotRaw>("playback_state"));
    });
    this.eventsTail = run.catch(() => undefined);
    return run;
  }

  initialize(): Promise<UnifiedPlayerState> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      this.unlisten = await this.listenState();
      // Window-scoped so the desktop's emit_to("main") skips other windows (e.g. the lyrics
      // overlay); a global listen() has target Any and would still receive every event.
      this.unlistenLevels = await getCurrentWebviewWindow().listen<DesktopLevelsRaw | [number, number]>(
        "playback-levels",
        (event: TauriEvent<DesktopLevelsRaw | [number, number]>) => {
          const payload = event.payload;
          // Array support keeps Vite HMR safe while an already-running pre-spectrum backend is
          // being restarted; production frontend/backend builds always use the object contract.
          if (Array.isArray(payload)) {
            liveDeckLevels[0] = Number.isFinite(payload[0]) ? Math.max(0, payload[0]) : 0;
            liveDeckLevels[1] = Number.isFinite(payload[1]) ? Math.max(0, payload[1]) : 0;
          } else {
            liveDeckLevels[0] = Number.isFinite(payload.peaks?.[0]) ? Math.max(0, payload.peaks[0]) : 0;
            liveDeckLevels[1] = Number.isFinite(payload.peaks?.[1]) ? Math.max(0, payload.peaks[1]) : 0;
            ([0, 1] as const).forEach((deck) => {
              for (let band = 0; band < EQ_GRAPH_BAND_COUNT; band += 1) {
                const value = payload.bands?.[deck]?.[band];
                liveDeckSpectrum[deck][band] = Number.isFinite(value) ? Math.max(0, value) : 0;
              }
            });
          }
          liveDeckLevelsActive = true;
        },
      );
      this.unlistenClock = await this.listenClock();
      const snapshot = await invoke<DesktopPlaybackSnapshotRaw>("playback_initialize");
      const accepted = this.accept(snapshot);
      this.initialized = true;
      return accepted;
    })().catch((error) => {
      this.unlisten?.();
      this.unlisten = null;
      this.unlistenLevels?.();
      this.unlistenLevels = null;
      this.unlistenClock?.();
      this.unlistenClock = null;
      this.initPromise = null;
      this.initialized = false;
      throw error;
    });
    return this.initPromise;
  }

  private accept(raw: DesktopPlaybackSnapshotRaw): UnifiedPlayerState {
    if (raw.sequence < this.sequence) return this.snapshot;
    this.sequence = raw.sequence;
    // A snapshot is output acknowledgement, not user intent. In particular an old
    // initialize/load ACK must never overwrite a newer mute or slider change.
    this.nextCommandId = Math.max(this.nextCommandId, raw.lastCommandId + 1);
    return this.publish(normalizedDesktop(raw));
  }

  private command(
    command: Record<string, unknown>,
    isCurrent: () => boolean = () => true,
    acceptAcknowledgement = true,
  ): Promise<UnifiedPlayerState> {
    // Reserve while still in the caller's stack. If a newer Load overtakes this queued command,
    // Rust can reject the older id instead of letting it acquire a new id after the replacement.
    const reservedCommandId = this.initialized ? this.nextCommandId++ : null;
    const run = async () => {
      // 只在真正进入 IPC 前检查；旧的后台预热因此不会占用 Rust actor 的命令槽。
      if (!isCurrent()) return this.snapshot;
      // Once initialization is complete, avoid an unconditional `await` here: calling invoke in
      // the original input stack lets a local Load cross the Tauri boundary before React commits
      // the selected row and detail canvases.
      if (!this.initialized) await this.initialize();
      if (!isCurrent()) return this.snapshot;
      const commandId = reservedCommandId ?? this.nextCommandId++;
      const ack = await invoke<DesktopCommandAckRaw>("playback_command", { commandId, command });
      // A TEMPO fader acknowledgement contains a full Deck snapshot. Applying dozens of those
      // per second re-renders every waveform despite the compositor having nothing new to draw.
      // The coordinator emits the authoritative latest rate on its normal 100ms state cadence;
      // continuous controls use that edge while ordinary transport commands still accept at once.
      return acceptAcknowledgement ? this.accept(ack.snapshot) : this.snapshot;
    };
    const startImmediately = this.initialized && this.commandDepth === 0 && this.loadDepth === 0;
    this.commandDepth += 1;
    const operation = startImmediately
      ? run()
      : this.commandTail.then(() => this.loadTail).then(run);
    // 失败不能堵死后续播放命令，但调用方仍会收到本次 operation 的原始错误。
    this.commandTail = operation.then(
      () => {
        this.commandDepth = Math.max(0, this.commandDepth - 1);
      },
      () => {
        this.commandDepth = Math.max(0, this.commandDepth - 1);
      },
    );
    return operation;
  }

  /** Independent latest-wins manager source lane. At most one Load is in IPC and one waits. */
  private latestLoad(
    command: Record<string, unknown>,
    isCurrent: () => boolean,
  ): Promise<UnifiedPlayerState> {
    const reservedCommandId = this.initialized ? this.nextCommandId++ : null;
    const run = async () => {
      if (!isCurrent()) return this.snapshot;
      if (!this.initialized) await this.initialize();
      if (!isCurrent()) return this.snapshot;
      const commandId = reservedCommandId ?? this.nextCommandId++;
      const ack = await invoke<DesktopCommandAckRaw>("playback_command", {
        commandId,
        // This lane can wait for decoding/initialization. Read the latest output
        // gain at dispatch, not the value captured when the preview was requested.
        command: { ...command, masterVolume: this.intendedVolume },
      });
      return isCurrent() ? this.accept(ack.snapshot) : this.snapshot;
    };
    const startImmediately = this.initialized && this.loadDepth === 0;
    this.loadDepth += 1;
    const operation = startImmediately ? run() : this.loadTail.then(run);
    this.loadTail = operation.then(
      () => {
        this.loadDepth = Math.max(0, this.loadDepth - 1);
      },
      () => {
        this.loadDepth = Math.max(0, this.loadDepth - 1);
      },
    );
    return operation;
  }

  /** Continuous TEMPO/mixer controls must not sit behind load/seek on `commandTail`. */
  private control(
    command: Record<string, unknown>,
    isCurrent: () => boolean = () => true,
  ): Promise<UnifiedPlayerState> {
    const operation = (async () => {
      if (!isCurrent()) return this.snapshot;
      await this.initialize();
      await invoke<DesktopControlAckRaw>("playback_control", { command });
      return this.snapshot;
    })();
    return operation;
  }

  private source(source: UnifiedPlayerSource): Record<string, unknown> {
    const remote = usesRemotePlaybackSource(source.track);
    const bpm = source.track.bpm;
    const firstBeat = source.track.first_beat;
    const beatPeriod = bpm && bpm > 0 ? 60 / bpm : null;
    const beatGrid: UnifiedBeatGrid | null = beatPeriod && firstBeat != null
      ? {
          bpm: bpm as number,
          beatOrigin: source.track.beat_origin
            ?? ((firstBeat % beatPeriod) + beatPeriod) % beatPeriod,
          downbeatOrigin: (source.track.downbeat_confidence ?? 0) >= 0.5
            ? source.track.downbeat_origin ?? source.track.downbeats?.[0] ?? firstBeat
            : null,
          beatsPerBar: 4,
          confidence: source.track.bpm_confidence ?? 0,
          beats: source.track.beat_times ?? [],
          downbeats: source.track.downbeats ?? [],
          revision: source.track.beat_grid_revision ?? "bpm-key-v2",
        }
      : null;
    return {
      trackId: source.track.id,
      intentId: source.intentId ?? 0,
      // Online previews stay behind the loopback proxy; Rust owns the final PCM/output path on
      // desktop and Android just as it does for local files.
      path: remote ? source.src : source.track.path,
      sourceKind: remote ? "remote" : "local",
      title: source.track.title || source.track.filename,
      artist: source.track.artist || "",
      album: source.track.album || "",
      artworkUrl: source.artworkUrl,
      position: source.position ?? 0,
      duration: source.track.duration,
      rate: source.rate ?? 1,
      beatGrid,
      autoplay: source.autoplay ?? false,
      stemEnabled: source.stemEnabled ?? false,
      stemCachePath: source.stemCachePath ?? "",
      stemMask: (source.stemMask ?? 0b1111) & 0b1111,
      stemGains: source.stemGains ?? [1, 1, 1, 1],
    };
  }

  load(source: UnifiedPlayerSource): Promise<UnifiedPlayerState> {
    this.prepareRevision += 1;
    this.transportRevision += 1;
    this.deckRateRevisions[0] += 1;
    this.deckRateRevisions[1] += 1;
    this.deckNudgeRevisions[0] += 1;
    this.deckNudgeRevisions[1] += 1;
    this.deckSeekRevisions[0] += 1;
    this.deckSeekRevisions[1] += 1;
    this.loopRevisions[0] += 1;
    this.loopRevisions[1] += 1;
    this.loopToggleParity.forEach((lane) => lane.clear());
    this.deckMixerRevisions[0] += 1;
    this.deckMixerRevisions[1] += 1;
    this.deckFxRevisions[0] += 1;
    this.deckFxRevisions[1] += 1;
    this.platterRevisions[0] += 1;
    this.platterRevisions[1] += 1;
    this.platterSessions = [null, null];
    const revision = ++this.loadRevision;
    return this.latestLoad(
      {
        type: "load",
        source: this.source(source),
        masterVolume: this.intendedVolume,
      },
      () => revision === this.loadRevision,
    );
  }

  updateBeatGrid(track: Track, intentId: number): Promise<UnifiedPlayerState> {
    const encoded = this.source({ src: "", track, intentId });
    return this.command({
      type: "updateBeatGrid",
      trackId: track.id,
      intentId,
      beatGrid: encoded.beatGrid ?? null,
    });
  }

  loadDeck(deck: 0 | 1, source: UnifiedPlayerSource): Promise<UnifiedPlayerState> {
    // Rate/mixer/FX belong to the physical Deck. Do not invalidate a hardware or software move
    // racing this source replacement: whichever reaches the actor first is retained by LoadDeck,
    // and whichever arrives second applies to the replacement. Only source-position gestures are
    // fenced at the song boundary.
    this.deckNudgeRevisions[deck] += 1;
    this.deckSeekRevisions[deck] += 1;
    this.loopRevisions[deck] += 1;
    this.loopToggleParity[deck].clear();
    this.platterRevisions[deck] += 1;
    this.platterSessions[deck] = null;
    return this.command({ type: "loadDeck", deck, source: this.source(source) });
  }

  prepare(source: UnifiedPlayerSource): Promise<UnifiedPlayerState> {
    const revision = ++this.prepareRevision;
    return this.command(
      { type: "prepare", source: this.source(source) },
      () => revision === this.prepareRevision,
    );
  }

  handoff(
    trackId: number,
    position: number,
    seconds: number,
    plan?: UnifiedTransitionPlan,
  ): Promise<UnifiedPlayerState> {
    this.prepareRevision += 1;
    this.transportRevision += 1;
    this.loadRevision += 1;
    return this.command({
      type: "handoff",
      trackId,
      position: Math.max(0, position),
      seconds: Math.max(0, seconds),
      plan: plan ?? {
        eq: false,
        filter: false,
        vocalCut: false,
        echo: false,
        alarm: false,
        hydrant: false,
        beatSeconds: 0.5,
      },
    });
  }

  setQueue(sources: UnifiedPlayerSource[]): Promise<UnifiedPlayerState> {
    const revision = ++this.queueRevision;
    return this.command(
      { type: "setQueue", sources: sources.map((source) => this.source(source)) },
      () => revision === this.queueRevision,
    );
  }

  play(): Promise<UnifiedPlayerState> {
    if (isEditorWindow) return requestKvjTransport("play", this.snapshot.trackId);
    const revision = ++this.transportRevision;
    return this.command({ type: "play" }, () => revision === this.transportRevision);
  }

  pause(): Promise<UnifiedPlayerState> {
    if (isEditorWindow) return requestKvjTransport("pause", this.snapshot.trackId);
    const revision = ++this.transportRevision;
    return this.command({ type: "pause" }, () => revision === this.transportRevision);
  }

  interruptPause(): Promise<UnifiedPlayerState> {
    // A new unresolved source must silence the installed Deck even when a stale load/queue command
    // still occupies the serialized intent lane. Control commands share the Rust actor but bypass
    // commandTail and cannot be invalidated by a later transport revision before submission.
    this.transportRevision += 1;
    return this.control({ type: "pause" });
  }

  interruptClear(): Promise<UnifiedPlayerState> {
    this.transportRevision += 1;
    this.loadRevision += 1;
    this.prepareRevision += 1;
    this.queueRevision += 1;
    return this.control({ type: "clear" });
  }

  playDeck(deck: 0 | 1): Promise<UnifiedPlayerState> {
    return this.command({ type: "playDeck", deck });
  }

  pauseDeck(deck: 0 | 1): Promise<UnifiedPlayerState> {
    return this.command({ type: "pauseDeck", deck });
  }

  setDeckPfl(deck: 0 | 1, enabled: boolean): Promise<UnifiedPlayerState> {
    return this.control({ type: "setDeckPfl", deck, enabled });
  }

  controlDeckPlatter(
    deck: 0 | 1,
    event: UnifiedPlatterEvent,
  ): Promise<UnifiedPlayerState> {
    if (event.phase === "start") {
      // A touch supersedes edge seek/nudge and owns one physical source generation.
      this.deckSeekRevisions[deck] += 1;
      this.deckNudgeRevisions[deck] += 1;
      this.platterRevisions[deck] += 1;
      const session = {
        id: this.nextScratchGestureId++,
        sequence: 0,
        velocity: 0,
        validForMs: 100,
      };
      this.platterSessions[deck] = session;
      const command = {
        type: "controlDeckPlatter",
        deck,
        phase: "start",
        gestureId: session.id,
        sequence: 0,
        velocity: 0,
        expectedTrackId: this.snapshot.decks[deck].trackId,
      };
      // Touch is a realtime boundary, not a transport command. Keeping it off commandTail lets a
      // prepared/paused Deck grab immediately even while unrelated state work is acknowledged.
      const operation = this.control(command).catch((error: unknown) => {
        if (this.platterSessions[deck]?.id !== session.id) throw error;
        return this.control(command);
      });
      this.platterTails[deck] = operation.then(() => undefined, () => undefined);
      return operation;
    }

    const session = this.platterSessions[deck];
    if (!session) return Promise.resolve(this.snapshot);
    session.velocity = clampPlatterVelocity(event.velocity);
    if (event.phase === "move" && Number.isFinite(event.validForMs)) {
      session.validForMs = Math.max(24, Math.min(250, event.validForMs as number));
    }
    session.sequence += 1;

    if (event.phase === "end") {
      // Invalidate every queued move. The final measured velocity travels atomically with
      // note-off, so a slow IPC acknowledgement can never turn a real throw into zero.
      const revision = ++this.platterRevisions[deck];
      this.platterSessions[deck] = null;
      const command = {
        type: "controlDeckPlatter",
        deck,
        phase: "end",
        gestureId: session.id,
        sequence: session.sequence,
        velocity: session.velocity,
      };
      const isCurrent = () => this.platterRevisions[deck] === revision;
      // Preserve Start → latest Move → End ordering within this Deck without joining the global
      // load/seek command lane. End already carries the final velocity atomically.
      const operation = this.platterTails[deck].then(() => this.control(command, isCurrent));
      this.platterTails[deck] = operation.then(() => undefined, () => undefined);
      return operation.catch((error: unknown) => {
        // A full realtime ring drains at the next audio callback. Retry this non-idempotent
        // boundary once; silently losing note-off is worse than delaying it one callback.
        if (!isCurrent()) throw error;
        return this.control(command, isCurrent);
      });
    }

    const revision = ++this.platterRevisions[deck];
    const sequence = session.sequence;
    const velocity = session.velocity;
    const gestureId = session.id;
    const operation = this.platterTails[deck].then(() => this.control({
      type: "controlDeckPlatter",
      deck,
      phase: "move",
      gestureId,
      sequence,
      velocity,
      validForMs: session.validForMs,
    }, () => this.platterRevisions[deck] === revision
      && this.platterSessions[deck]?.id === gestureId));
    this.platterTails[deck] = operation.then(() => undefined, () => undefined);
    return operation;
  }

  seekDeck(deck: 0 | 1, seconds: number): Promise<UnifiedPlayerState> {
    return this.seekDeckIntent(deck, seconds, false);
  }

  seekDeckAndPlay(deck: 0 | 1, seconds: number): Promise<UnifiedPlayerState> {
    return this.seekDeckIntent(deck, seconds, true);
  }

  private seekDeckIntent(
    deck: 0 | 1,
    seconds: number,
    playWhenReady: boolean,
  ): Promise<UnifiedPlayerState> {
    const revision = this.deckSeekRevisions[deck] + 1;
    this.deckSeekRevisions[deck] = revision;
    const operation = this.seekTails[deck].then(() =>
      this.command(
        {
          type: "seekDeck",
          deck,
          position: clampPerformanceDeckPosition(seconds, this.snapshot.decks[deck].duration),
          playWhenReady,
        },
        () => this.deckSeekRevisions[deck] === revision,
      ),
    );
    this.seekTails[deck] = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  nudgeDeck(deck: 0 | 1, amount: number): Promise<UnifiedPlayerState> {
    const bounded = Number.isFinite(amount) ? Math.max(-1, Math.min(1, amount)) : 0;
    if (bounded === 0) return Promise.resolve(this.snapshot);
    const revision = this.deckNudgeRevisions[deck] + 1;
    this.deckNudgeRevisions[deck] = revision;
    const operation = this.nudgeTails[deck].then(() =>
      this.control(
        { type: "nudgeDeck", deck, amount: bounded },
        () => this.deckNudgeRevisions[deck] === revision,
      ),
    );
    this.nudgeTails[deck] = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  setDeckRate(deck: 0 | 1, rate: number): Promise<UnifiedPlayerState> {
    const revision = this.deckRateRevisions[deck] + 1;
    this.deckRateRevisions[deck] = revision;
    const operation = this.rateTails[deck].then(() =>
      this.control(
        { type: "setDeckRate", deck, rate },
        () => this.deckRateRevisions[deck] === revision,
      ),
    );
    this.rateTails[deck] = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  setDeckPitch(deck: 0 | 1, semitones: number): Promise<UnifiedPlayerState> {
    const bounded = Number.isFinite(semitones) ? Math.max(-12, Math.min(12, semitones)) : 0;
    const revision = this.deckPitchRevisions[deck] + 1;
    this.deckPitchRevisions[deck] = revision;
    return this.control(
      { type: "setDeckPitch", deck, semitones: bounded },
      () => this.deckPitchRevisions[deck] === revision,
    );
  }

  setDeckRates(rates: [number, number]): Promise<UnifiedPlayerState> {
    const revisions: [number, number] = [
      this.deckRateRevisions[0] + 1,
      this.deckRateRevisions[1] + 1,
    ];
    this.deckRateRevisions = revisions;
    const operation = Promise.all(this.rateTails).then(() =>
      this.control(
        { type: "setDeckRates", rates },
        () => this.deckRateRevisions[0] === revisions[0]
          && this.deckRateRevisions[1] === revisions[1],
      ),
    );
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    this.rateTails = [tail, tail];
    return operation;
  }

  syncDeck(request: UnifiedDeckSyncRequest): Promise<UnifiedPlayerState> {
    const follower = request.follower;
    const rateRevision = this.deckRateRevisions[follower] + 1;
    const seekRevision = this.deckSeekRevisions[follower] + 1;
    this.deckRateRevisions[follower] = rateRevision;
    this.deckSeekRevisions[follower] = seekRevision;
    const operation = Promise.all([this.rateTails[follower], this.seekTails[follower]]).then(() =>
      this.command(
        {
          type: "syncDeck",
          ...request,
          beatsPerBar: request.beatsPerBar ?? 4,
        },
        () => this.deckRateRevisions[follower] === rateRevision
          && this.deckSeekRevisions[follower] === seekRevision,
      ),
    );
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    this.rateTails[follower] = tail;
    this.seekTails[follower] = tail;
    return operation;
  }

  clearSync(): Promise<UnifiedPlayerState> {
    return this.control({ type: "clearSync" });
  }

  setDeckMixer(deck: 0 | 1, mixer: UnifiedDeckMixer): Promise<UnifiedPlayerState> {
    const revision = this.deckMixerRevisions[deck] + 1;
    this.deckMixerRevisions[deck] = revision;
    // A knob is a continuous control like TEMPO: behind a load or a preparing next song on
    // `commandTail` its moves were heard seconds late on Android. One move in flight per Deck;
    // the ones it overtook are dropped, and the coordinator gives a loading Deck the latest strip.
    const operation = this.mixerTails[deck].then(() =>
      this.control(
        { type: "setDeckMixer", deck, ...mixer },
        () => this.deckMixerRevisions[deck] === revision,
      ),
    );
    this.mixerTails[deck] = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  setDeckFx(deck: 0 | 1, fx: UnifiedDeckFx): Promise<UnifiedPlayerState> {
    const revision = this.deckFxRevisions[deck] + 1;
    this.deckFxRevisions[deck] = revision;
    return this.control(
      { type: "setDeckFx", deck, ...fx },
      () => this.deckFxRevisions[deck] === revision,
    );
  }

  setFilterResonance(resonance: FilterResonance): Promise<UnifiedPlayerState> {
    return this.command({ type: "setFilterResonance", resonance });
  }

  setDeckStems(
    trackId: number,
    enabled: boolean,
    cachePath: string,
    mask: number,
    gains: [number, number, number, number] = [1, 1, 1, 1],
  ): Promise<UnifiedPlayerState> {
    // Gain/mute rides the realtime actor path. Parking it on commandTail made STEM EQ wait
    // behind seek/load, so the knobs looked dead until a pad click drained that queue.
    return this.control({
      type: "setDeckStems",
      trackId,
      enabled,
      cachePath,
      mask: mask & 0b1111,
      gains,
    });
  }

  toggleDeckLoop(
    deck: 0 | 1,
    length: number,
    quantize = false,
  ): Promise<UnifiedPlayerState> {
    this.loopToggleParity[deck].push();
    const revision = ++this.loopRevisions[deck];
    return this.command(
      { type: "toggleDeckLoop", deck, length, quantize },
      () => {
        if (this.loopRevisions[deck] !== revision) return false;
        return this.loopToggleParity[deck].consume();
      },
    );
  }

  resizeDeckLoop(deck: 0 | 1, length: number): Promise<UnifiedPlayerState> {
    this.loopToggleParity[deck].clear();
    const revision = ++this.loopRevisions[deck];
    return this.command(
      { type: "resizeDeckLoop", deck, length },
      () => this.loopRevisions[deck] === revision,
    );
  }

  seek(seconds: number): Promise<UnifiedPlayerState> {
    if (isEditorWindow) return requestKvjTransport("seek", this.snapshot.trackId, seconds);
    // A seek names its song and Rust ignores it once another song is current, so it needs no
    // command id to be kept off a newer Load. On the ordered lane it waited for every queue,
    // prewarm and beat-grid acknowledgement issued by the track change before it; the progress
    // bar sat on the clicked position for that long. It still follows a Load that is on its way.
    const trackId = this.snapshot.trackId;
    if (trackId === null) return Promise.reject(new Error("当前没有可跳转曲目"));
    return this.loadTail.then(() =>
      this.control({ type: "seekTrack", trackId, position: Math.max(0, seconds) }),
    );
  }

  setRate(rate: number): Promise<UnifiedPlayerState> {
    if (Math.abs(rate - this.snapshot.rate) < 0.0001) return Promise.resolve(this.snapshot);
    if (this.snapshot.trackId === null) return Promise.resolve(this.snapshot);
    const side = this.snapshot.decks.findIndex(
      (deck) => deck.trackId === this.snapshot.trackId && (deck.playing || deck.desiredPlaying),
    );
    const fallback = this.snapshot.decks.findIndex((deck) => deck.trackId === this.snapshot.trackId);
    const deck = side >= 0 ? side : fallback;
    return deck === 0 || deck === 1
      ? this.setDeckRate(deck, rate)
      : Promise.resolve(this.snapshot);
  }

  setVolume(volume: number): Promise<UnifiedPlayerState> {
    const bounded = normalizeMasterVolume(volume);
    this.intendedVolume = bounded;
    const revision = ++this.volumeRevision;
    // Master gain is a continuous control like TEMPO and STEM gains. On `commandTail` it waited
    // for every load, seek and prewarm acknowledgement queued ahead of it, so the slider looked
    // dead right after a track change. A Load still carries `intendedVolume` atomically.
    const operation = this.volumeTail.then(() =>
      this.control(
        { type: "setVolume", volume: bounded },
        () => revision === this.volumeRevision,
      ),
    );
    this.volumeTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  setEq(lowDb: number, highDb: number): Promise<UnifiedPlayerState> {
    return this.command({ type: "setEq", lowDb, highDb });
  }

  setTransportFade(enabled: boolean): Promise<UnifiedPlayerState> {
    return this.command({ type: "setTransportFade", enabled });
  }

  setRepeatTrack(enabled: boolean): Promise<UnifiedPlayerState> {
    return this.command({ type: "setRepeatTrack", enabled });
  }

  async refresh(): Promise<UnifiedPlayerState> {
    await this.initialize();
    const snapshot = await invoke<DesktopPlaybackSnapshotRaw>("playback_state");
    return this.accept(snapshot);
  }

  async dispose(): Promise<void> {
    this.queueRevision += 1;
    this.prepareRevision += 1;
    this.transportRevision += 1;
    this.volumeRevision += 1;
    this.loadRevision += 1;
    this.deckRateRevisions[0] += 1;
    this.deckRateRevisions[1] += 1;
    this.deckNudgeRevisions[0] += 1;
    this.deckNudgeRevisions[1] += 1;
    this.deckSeekRevisions[0] += 1;
    this.deckSeekRevisions[1] += 1;
    this.loopRevisions[0] += 1;
    this.loopRevisions[1] += 1;
    this.loopToggleParity.forEach((lane) => lane.clear());
    this.deckMixerRevisions[0] += 1;
    this.deckMixerRevisions[1] += 1;
    this.deckFxRevisions[0] += 1;
    this.deckFxRevisions[1] += 1;
    this.platterRevisions[0] += 1;
    this.platterRevisions[1] += 1;
    this.platterSessions = [null, null];
    if (this.initPromise) await this.command({ type: "dispose" }).catch(() => undefined);
    this.unlisten?.();
    this.unlisten = null;
    this.unlistenLevels?.();
    this.unlistenLevels = null;
    this.unlistenClock?.();
    this.unlistenClock = null;
    liveDeckLevelsActive = false;
    liveDeckLevels[0] = 0;
    liveDeckLevels[1] = 0;
    liveDeckSpectrum[0].fill(0);
    liveDeckSpectrum[1].fill(0);
    livePlaybackClock = [null, null];
    liveClockOffsetMs = null;
    liveClockLastOutputFrame = 0;
    this.initPromise = null;
    this.initialized = false;
    this.sequence = 0;
    this.commandDepth = 0;
    this.commandTail = Promise.resolve();
    this.loadDepth = 0;
    this.loadTail = Promise.resolve();
    this.publish(INITIAL_STATE);
  }
}

class BrowserPreviewPlayer extends PlayerStateOwner implements UnifiedPlayer {
  readonly kind = "browser-preview" as const;
  readonly supportsRealtimeDj = true;
  private deckBaseRates: [number, number] = [1, 1];
  private deckScratchHeld: [boolean, boolean] = [false, false];
  private deckPlatterVelocity: [number, number] = [0, 0];
  private deckPlatterTimers: [number | null, number | null] = [null, null];
  private nudgeTimers: [number | null, number | null] = [null, null];

  private clearNudge(deck: 0 | 1): void {
    const timer = this.nudgeTimers[deck];
    if (timer !== null) window.clearTimeout(timer);
    this.nudgeTimers[deck] = null;
  }

  private clearPlatter(deck: 0 | 1): void {
    const timer = this.deckPlatterTimers[deck];
    if (timer !== null) window.clearInterval(timer);
    this.deckPlatterTimers[deck] = null;
    this.deckPlatterVelocity[deck] = 0;
    this.deckScratchHeld[deck] = false;
  }

  initialize(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  async load(source: UnifiedPlayerSource): Promise<UnifiedPlayerState> {
    djEngine.releaseDecodedPlayback();
    djEngine.cancel();
    // Browser preview has no native coordinator to enforce the manager boundary. Mirror `Load`
    // locally so a later return to DJ cannot revive either Deck's old TEMPO/source ownership.
    ([0, 1] as const).forEach((deck) => this.clearNudge(deck));
    ([0, 1] as const).forEach((deck) => this.clearPlatter(deck));
    this.deckBaseRates = [1, 1];
    const audio = djEngine.frontElement();
    audio.src = source.src;
    audio.playbackRate = 1;
    audio.load();
    if ((source.position ?? 0) > 0) {
      const seek = () => {
        audio.currentTime = Math.max(0, source.position ?? 0);
      };
      if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) seek();
      else audio.addEventListener("loadedmetadata", seek, { once: true });
    }
    djEngine.prepareSeek(source.src);
    djEngine.prepareDecodedSeek(source.track, source.src);
    this.publish({
      ...this.snapshot,
      trackId: source.track.id,
      status: source.autoplay ? "playing" : "paused",
      currentTime: source.position ?? 0,
      duration: source.track.duration ?? 0,
      playing: source.autoplay ?? false,
      // Browser preview mirrors native Manager ownership: a new song is always neutral even if a
      // stale transition caller supplied a Deck rate in an older payload.
      rate: 1,
      error: "",
      decks: INITIAL_STATE.decks,
    });
    if (source.autoplay) await djEngine.hardPlay(audio);
    return this.refresh();
  }

  async loadDeck(deck: 0 | 1, source: UnifiedPlayerSource): Promise<UnifiedPlayerState> {
    djEngine.releaseDecodedPlayback();
    this.clearNudge(deck);
    this.clearPlatter(deck);
    // Mirror the native actor: a loaded browser-preview Deck owns its TEMPO across songs.
    // The source rate is only the initializer for an empty physical side.
    if (this.snapshot.decks[deck].trackId === null) {
      this.deckBaseRates[deck] = source.rate ?? 1;
    }
    const audio = djEngine.deckElement(deck);
    audio.src = source.src;
    audio.playbackRate = this.deckBaseRates[deck];
    audio.load();
    const position = Math.max(0, source.position ?? 0);
    const seek = () => {
      audio.currentTime = position;
    };
    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) seek();
    else audio.addEventListener("loadedmetadata", seek, { once: true });
    const decks = [...this.snapshot.decks] as [UnifiedDeckState, UnifiedDeckState];
    decks[deck] = {
      trackId: source.track.id,
      currentTime: position,
      duration: source.track.duration ?? 0,
      playing: false,
      desiredPlaying: source.autoplay ?? false,
      buffering: false,
      stemEnabled: false,
      outputBufferMs: 0,
      minimumOutputBufferMs: 0,
      outputUnderruns: 0,
      scratchCacheRequests: 0,
      scratchCacheMisses: 0,
      scratchCacheLoads: 0,
      scratchCacheFailures: 0,
      peakLevel: 0,
      rate: this.deckBaseRates[deck],
      pitchSemitones: 0,
      appliedRate: this.deckBaseRates[deck],
      audibleRate: this.deckBaseRates[deck],
      targetRateRevision: 0,
      appliedRateRevision: 0,
      audibleRateRevision: 0,
      discontinuityRevision: 0,
      scratchHeld: false,
      loopStart: null,
      loopLength: null,
      effectiveLoopGeneration: 0,
      effectiveLoopStart: null,
      effectiveLoopLength: null,
      loopWrapCount: 0,
      loopStallFrames: 0,
    };
    this.publish({ ...this.snapshot, decks });
    if (source.autoplay) await djEngine.hardPlay(audio);
    return this.refresh();
  }

  prepare(source: UnifiedPlayerSource): Promise<UnifiedPlayerState> {
    djEngine.prepareSeek(source.src);
    djEngine.prepareDecodedSeek(source.track, source.src);
    return Promise.resolve(this.snapshot);
  }

  handoff(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("浏览器 DJ handoff 由 Web Audio transition adapter 管理"));
  }

  setQueue(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  async play(): Promise<UnifiedPlayerState> {
    await djEngine.hardPlay(djEngine.frontElement());
    return this.publish({ ...this.snapshot, status: "playing", playing: true });
  }

  pause(): Promise<UnifiedPlayerState> {
    djEngine.cancel();
    djEngine.hardPause(djEngine.frontElement());
    return Promise.resolve(this.publish({ ...this.snapshot, status: "paused", playing: false }));
  }

  interruptPause(): Promise<UnifiedPlayerState> {
    return this.pause();
  }

  interruptClear(): Promise<UnifiedPlayerState> {
    this.pause();
    const audio = djEngine.frontElement();
    audio.removeAttribute("src");
    audio.load();
    return Promise.resolve(this.publish(INITIAL_STATE));
  }

  async playDeck(deck: 0 | 1): Promise<UnifiedPlayerState> {
    if (this.snapshot.decks[deck].trackId === null) throw new Error("目标 Deck 尚未装入曲目");
    this.clearPlatter(deck);
    const audio = djEngine.deckElement(deck);
    audio.playbackRate = this.deckBaseRates[deck];
    await djEngine.hardPlay(audio);
    return this.refresh();
  }

  pauseDeck(deck: 0 | 1): Promise<UnifiedPlayerState> {
    if (this.snapshot.decks[deck].trackId === null) {
      return Promise.reject(new Error("目标 Deck 尚未装入曲目"));
    }
    this.clearPlatter(deck);
    djEngine.hardPause(djEngine.deckElement(deck));
    return this.refresh();
  }

  setDeckPfl(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  controlDeckPlatter(
    deck: 0 | 1,
    event: UnifiedPlatterEvent,
  ): Promise<UnifiedPlayerState> {
    if (this.snapshot.decks[deck].trackId === null) {
      return Promise.reject(new Error("目标 Deck 尚未装入曲目"));
    }
    this.clearNudge(deck);
    const audio = djEngine.deckElement(deck);
    if (event.phase === "start") {
      this.clearPlatter(deck);
      this.deckScratchHeld[deck] = true;
      // HTMLMediaElement cannot play in reverse. A small fallback timer still mirrors the same
      // normalized velocity API for standalone Web development; Tauri uses the native engine.
      audio.playbackRate = 0.0001;
      this.deckPlatterTimers[deck] = window.setInterval(() => {
        if (!this.deckScratchHeld[deck]) return;
        audio.currentTime = Math.max(0, audio.currentTime + this.deckPlatterVelocity[deck] * 0.016);
      }, 16);
    } else if (event.phase === "move") {
      this.deckPlatterVelocity[deck] = clampPlatterVelocity(event.velocity);
    } else {
      this.clearPlatter(deck);
      audio.playbackRate = this.deckBaseRates[deck];
    }
    return this.refresh();
  }

  seekDeck(deck: 0 | 1, seconds: number): Promise<UnifiedPlayerState> {
    if (this.snapshot.decks[deck].trackId === null) {
      return Promise.reject(new Error("目标 Deck 尚未装入曲目"));
    }
    djEngine.deckElement(deck).currentTime = Math.max(0, seconds);
    return this.refresh();
  }

  async seekDeckAndPlay(deck: 0 | 1, seconds: number): Promise<UnifiedPlayerState> {
    await this.seekDeck(deck, seconds);
    return this.playDeck(deck);
  }

  nudgeDeck(deck: 0 | 1, amount: number): Promise<UnifiedPlayerState> {
    if (this.snapshot.decks[deck].trackId === null) {
      return Promise.resolve(this.snapshot);
    }
    const bounded = Number.isFinite(amount) ? Math.max(-1, Math.min(1, amount)) : 0;
    if (bounded === 0) return Promise.resolve(this.snapshot);
    if (this.deckScratchHeld[deck]) return Promise.resolve(this.snapshot);
    const audio = djEngine.deckElement(deck);
    const pitchLocked = audio as HTMLAudioElement & {
      preservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
    };
    pitchLocked.preservesPitch = true;
    pitchLocked.webkitPreservesPitch = true;
    const sourceId = this.snapshot.decks[deck].trackId;
    audio.playbackRate = Math.max(0.5, Math.min(2, this.deckBaseRates[deck] * (1 + bounded * 0.18)));
    this.clearNudge(deck);
    this.nudgeTimers[deck] = window.setTimeout(() => {
      this.nudgeTimers[deck] = null;
      if (this.snapshot.decks[deck].trackId !== sourceId) return;
      audio.playbackRate = this.deckBaseRates[deck];
      void this.refresh();
    }, MIDI_JOG_NUDGE_HOLD_MS);
    return Promise.resolve(this.snapshot);
  }

  setDeckRate(deck: 0 | 1, rate: number): Promise<UnifiedPlayerState> {
    if (this.snapshot.decks[deck].trackId === null) {
      return Promise.reject(new Error("目标曲目尚未装入 Deck"));
    }
    this.clearNudge(deck);
    this.deckBaseRates[deck] = rate;
    if (!this.deckScratchHeld[deck]) djEngine.deckElement(deck).playbackRate = rate;
    return this.refresh();
  }

  setDeckPitch(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("浏览器预览不支持实时调性调整"));
  }

  setDeckRates(rates: [number, number]): Promise<UnifiedPlayerState> {
    ([0, 1] as const).forEach((deck) => {
      if (this.snapshot.decks[deck].trackId === null) {
        throw new Error("SYNC 关联的两首曲目必须都已装入 Deck");
      }
      this.clearNudge(deck);
      this.deckBaseRates[deck] = rates[deck];
      if (!this.deckScratchHeld[deck]) djEngine.deckElement(deck).playbackRate = rates[deck];
    });
    return this.refresh();
  }

  syncDeck(request: UnifiedDeckSyncRequest): Promise<UnifiedPlayerState> {
    const follower = this.snapshot.decks[request.follower];
    const master = this.snapshot.decks[request.master];
    if (follower.trackId === null || master.trackId === null) {
      return Promise.reject(new Error("SYNC 关联的两首曲目必须都已装入 Deck"));
    }
    const followerAudio = djEngine.deckElement(request.follower);
    const masterAudio = djEngine.deckElement(request.master);
    this.clearNudge(request.follower);
    this.deckBaseRates[request.follower] = request.rate;
    if (!this.deckScratchHeld[request.follower]) followerAudio.playbackRate = request.rate;
    const seekTo = syncFollowerSeekPositionWithLead({
      followerPositionSec: followerAudio.currentTime,
      followerBpm: request.followerBpm,
      followerFirstBeatSec: request.followerFirstBeat,
      followerRate: request.rate,
      followerDurationSec: follower.duration,
      masterPositionSec: masterAudio.currentTime,
      masterBpm: request.masterBpm,
      masterFirstBeatSec: request.masterFirstBeat,
      masterRate: this.deckBaseRates[request.master],
      multiple: 1,
      beatsPerCell: request.beatsPerBar ?? 4,
    }, 0, SYNC_PHASE_TOLERANCE_SEC);
    if (seekTo !== null && !followerAudio.paused) followerAudio.currentTime = seekTo;
    return this.refresh();
  }

  clearSync(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setDeckMixer(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setDeckFx(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setFilterResonance(resonance: FilterResonance): Promise<UnifiedPlayerState> {
    djEngine.setFilterResonance(resonance);
    return Promise.resolve(this.snapshot);
  }

  setDeckStems(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("浏览器预览不支持 STEM"));
  }

  toggleDeckLoop(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("浏览器预览不支持 LOOP"));
  }

  resizeDeckLoop(): Promise<UnifiedPlayerState> {
    return Promise.reject(new Error("浏览器预览不支持 LOOP"));
  }

  async seek(seconds: number): Promise<UnifiedPlayerState> {
    const source = djEngine.frontElement().currentSrc || djEngine.frontElement().src;
    await djEngine.seamlessSeek(source, Math.max(0, seconds), this.snapshot.playing);
    return this.publish({ ...this.snapshot, currentTime: Math.max(0, seconds) });
  }

  setRate(rate: number): Promise<UnifiedPlayerState> {
    const value = Number.isFinite(rate) && rate > 0 ? rate : 1;
    const audio = djEngine.frontElement();
    audio.playbackRate = value;
    return Promise.resolve(this.publish({ ...this.snapshot, rate: value }));
  }

  setVolume(volume: number): Promise<UnifiedPlayerState> {
    djEngine.setVolume(Math.min(1, Math.max(0, volume)));
    return Promise.resolve(this.snapshot);
  }

  setEq(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setTransportFade(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  setRepeatTrack(): Promise<UnifiedPlayerState> {
    return Promise.resolve(this.snapshot);
  }

  refresh(): Promise<UnifiedPlayerState> {
    const audio = djEngine.frontElement();
    const decks = this.snapshot.decks.map((deck, index) => {
      const element = djEngine.deckElement(index as 0 | 1);
      return {
        ...deck,
        currentTime: Number.isFinite(element.currentTime) ? element.currentTime : deck.currentTime,
        duration:
          Number.isFinite(element.duration) && element.duration > 0
            ? element.duration
            : deck.duration,
        playing: !element.paused,
        desiredPlaying: !element.paused,
        // A pitch bend must never make the TEMPO control jump. Keep the persistent value in the
        // snapshot while the media element briefly runs faster or slower.
        rate: this.deckBaseRates[index],
      };
    }) as [UnifiedDeckState, UnifiedDeckState];
    return Promise.resolve(
      this.publish({
        ...this.snapshot,
        decks,
        currentTime: djEngine.currentTime(audio),
        duration:
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : this.snapshot.duration,
        playing: !audio.paused,
        status: audio.ended ? "ended" : audio.paused ? "paused" : "playing",
      }),
    );
  }

  dispose(): Promise<void> {
    this.clearNudge(0);
    this.clearNudge(1);
    this.clearPlatter(0);
    this.clearPlatter(1);
    djEngine.cancel();
    djEngine.hardPause(djEngine.frontElement());
    this.publish(INITIAL_STATE);
    return Promise.resolve();
  }
}

let mobilePlayer: MobileNativePlayer | null = null;
let desktopPlayer: DesktopNativePlayer | null = null;
let browserPlayer: BrowserPreviewPlayer | null = null;

/** iOS 仍走系统 AVPlayer 连续播放；Android 已切共享 coordinator。 */
export function usesNativeMobilePlayer(): boolean {
  return window.kdj?.platform === "ios";
}

/**
 * 共享 Rust 播放协调器（CPAL）：桌面 + Android。
 * kind 仍叫 desktop-native，避免再拆一套前端契约。
 */
export function usesNativeDesktopPlayer(): boolean {
  const platform = window.kdj?.platform;
  return (
    Boolean(window.__TAURI_INTERNALS__) &&
    ["darwin", "win32", "linux", "android"].includes(platform ?? "")
  );
}

export function nativeMobilePlayer(): UnifiedPlayer {
  if (!usesNativeMobilePlayer()) {
    throw new Error("原生移动播放器只能在 iOS Tauri 壳中使用");
  }
  mobilePlayer ??= new MobileNativePlayer();
  return mobilePlayer;
}

export function nativeDesktopPlayer(): UnifiedPlayer {
  if (!usesNativeDesktopPlayer()) {
    throw new Error("共享原生播放器只能在 Tauri 桌面或 Android 壳中使用");
  }
  desktopPlayer ??= new DesktopNativePlayer();
  return desktopPlayer;
}

/** Pauses (or resumes) native playback-state/clock delivery to this window while it is hidden. */
export function setDesktopPlaybackEventsPaused(paused: boolean): Promise<void> {
  return desktopPlayer?.setEventsPaused(paused) ?? Promise.resolve();
}

export function runtimePlayer(): UnifiedPlayer {
  if (usesNativeMobilePlayer()) return nativeMobilePlayer();
  if (usesNativeDesktopPlayer()) return nativeDesktopPlayer();
  browserPlayer ??= new BrowserPreviewPlayer();
  return browserPlayer;
}

/** Kept for callers outside PlayerBar during the staged migration. */
export function runtimeNativePlayer(): UnifiedPlayer | null {
  const player = runtimePlayer();
  return player.kind === "browser-preview" ? null : player;
}
