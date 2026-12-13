'use client';
// ============================================================
// useMeshWebRTC — Peer-to-peer camera mesh (up to 6 players)
//
// Every player connects DIRECTLY to every other player (a full mesh):
// for N players that's one RTCPeerConnection per pair. Signaling (SDP +
// ICE) flows over a single Supabase Realtime Broadcast channel; every
// message is ROUTED with `from`/`to` player ids so each peer only reads
// what's addressed to it.
//
// WHO'S HERE: we use Supabase Realtime PRESENCE (keyed by player id) so
// the mesh tracks who is actually online right now — when someone joins
// we open a connection, when they leave we tear it down.
//
// ROBUSTNESS: each pair runs the standard "Perfect Negotiation" pattern.
// Politeness is decided deterministically by comparing the two player
// ids (lower id = polite). On an offer collision the polite side rolls
// back and the impolite side wins, so there are no dead connections from
// a signaling race. The impolite side also does an ICE restart if the
// media path fails.
//
// NOTE: a mesh is bandwidth-heavy (each browser uploads its camera to
// every other player). It's fine for ~6 people on decent connections;
// beyond that you'd want an SFU/media server. Restrictive networks still
// need a TURN server (configure via app/api/ice-servers/route.ts).
// ============================================================

import { useEffect, useRef, useState, useCallback } from 'react';
import { supabase } from '@/lib/supabase';
import type { WebRTCSignal } from '@/lib/types';
import { sendTelemetry } from '@/lib/telemetry';
import {
  clearMediaPermissionDenied,
  hasDeniedMediaPermission,
  markMediaPermissionDenied,
  type MediaPermissionMode,
} from '@/lib/media-permission';

// Flip to true to print verbose WebRTC/signaling logs while debugging.
const WEBRTC_DEBUG = false;
function logWebRTC(...args: unknown[]) {
  if (WEBRTC_DEBUG) console.log('[WebRTC]', ...args);
}
function logSignaling(...args: unknown[]) {
  if (WEBRTC_DEBUG) console.log('[Signaling]', ...args);
}

// Extract the ICE candidate type (host / srflx / prflx / relay) from a raw
// candidate string. "relay" means the media is going through a TURN server —
// the key thing to confirm when connectivity fails on VPN / strict NAT.
function candidateType(candidate?: string): string {
  if (!candidate) return 'unknown';
  const m = /(?:^|\s)typ\s+(\w+)/.exec(candidate);
  return m ? m[1] : 'unknown';
}

type PairPath = 'p2p' | 'relay' | 'failed' | 'unknown';

function pathFromCandidateTypes(
  localType: string | undefined,
  remoteType: string | undefined,
  iceState: string,
  connectionState: string,
): PairPath {
  if (
    iceState === 'failed' ||
    iceState === 'disconnected' ||
    connectionState === 'failed' ||
    connectionState === 'disconnected'
  ) {
    return 'failed';
  }
  if (localType === 'relay' || remoteType === 'relay') return 'relay';
  if (localType && remoteType && localType !== '?' && remoteType !== '?') return 'p2p';
  if (connectionState === 'connected' || iceState === 'connected' || iceState === 'completed') {
    return 'p2p'; // connected but types unknown — treat as direct-ish
  }
  return 'unknown';
}

/** Read selected ICE path + RTP byte counters for one peer connection (no IPs). */
async function summarizePeerConnection(pc: RTCPeerConnection): Promise<{
  path: PairPath;
  bytesSent: number;
  bytesRecv: number;
}> {
  try {
    const stats = await pc.getStats();
    const pairs = new Map<string, RTCStats>();
    const locals = new Map<string, RTCStats>();
    const remotes = new Map<string, RTCStats>();
    let selectedPairId: string | undefined;
    let bytesSent = 0;
    let bytesRecv = 0;

    for (const r of stats.values()) {
      const s = r as unknown as Record<string, unknown>;
      switch (r.type) {
        case 'candidate-pair':
          pairs.set(r.id, r);
          break;
        case 'local-candidate':
          locals.set(r.id, r);
          break;
        case 'remote-candidate':
          remotes.set(r.id, r);
          break;
        case 'transport':
          if (typeof s.selectedCandidatePairId === 'string') {
            selectedPairId = s.selectedCandidatePairId;
          }
          break;
        case 'outbound-rtp':
          if (typeof s.bytesSent === 'number') bytesSent += s.bytesSent;
          break;
        case 'inbound-rtp':
          if (typeof s.bytesReceived === 'number') bytesRecv += s.bytesReceived;
          break;
      }
    }

    let pair = selectedPairId ? pairs.get(selectedPairId) : undefined;
    if (!pair) {
      for (const p of pairs.values()) {
        const ps = p as unknown as Record<string, unknown>;
        if (ps.state === 'succeeded' && (ps.nominated || ps.selected)) {
          pair = p;
          break;
        }
      }
    }
    const pairObj = pair as unknown as Record<string, unknown> | undefined;
    const local = pairObj
      ? (locals.get(pairObj.localCandidateId as string) as unknown as Record<string, unknown> | undefined)
      : undefined;
    const remote = pairObj
      ? (remotes.get(pairObj.remoteCandidateId as string) as unknown as
          | Record<string, unknown>
          | undefined)
      : undefined;
    const localType = (local?.candidateType as string) ?? '?';
    const remoteType = (remote?.candidateType as string) ?? '?';

    return {
      path: pathFromCandidateTypes(
        localType,
        remoteType,
        pc.iceConnectionState,
        pc.connectionState,
      ),
      bytesSent,
      bytesRecv,
    };
  } catch {
    return {
      path: pathFromCandidateTypes(undefined, undefined, pc.iceConnectionState, pc.connectionState),
      bytesSent: 0,
      bytesRecv: 0,
    };
  }
}

// Mask credentials but show URLs so we can confirm a TURN server is present.
function describeIceServers(servers: RTCIceServer[]): string[] {
  return servers.flatMap((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.map((u) => (s.credential ? `${u} (auth)` : `${u}`));
  });
}

// -------------------------------------------------------
// Adaptive video quality — scale resolution and bitrate down as more
// peers join the mesh. Each browser uploads its stream to every other
// player, so bandwidth grows O(N²); lowering quality for larger games
// keeps the mesh stable on typical home connections.
// -------------------------------------------------------
interface VideoTier {
  width: number;
  height: number;
  frameRate: number;
  maxBitrateKbps: number;
}

function videoTierForPeerCount(peerCount: number): VideoTier {
  if (peerCount <= 2) return { width: 1280, height: 720, frameRate: 30, maxBitrateKbps: 1200 };
  if (peerCount <= 3) return { width: 960,  height: 540, frameRate: 24, maxBitrateKbps: 900 };
  return                       { width: 640,  height: 480, frameRate: 20, maxBitrateKbps: 600 };
}

// Serialize getParameters/setParameters per RTCRtpSender so rapid peer joins or
// leaves cannot race into InvalidModificationError.
const senderParamQueues = new WeakMap<RTCRtpSender, Promise<void>>();

function applyBitrateLimit(pc: RTCPeerConnection, maxKbps: number): void {
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue;
    const prev = senderParamQueues.get(sender) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        if (pc.connectionState === 'closed' || sender.track?.kind !== 'video') return;
        const params = sender.getParameters();
        if (!params.encodings?.length) return;
        params.encodings[0].maxBitrate = maxKbps * 1000;
        try {
          await sender.setParameters(params);
        } catch {
          /* not all browsers support this */
        }
      })
      .catch(() => {});
    senderParamQueues.set(sender, next);
  }
}

// Prefer VP9 for better compression at lower bitrates — must be called AFTER
// tracks are added so the video transceiver actually exists.
function preferVideoCodecs(pc: RTCPeerConnection): void {
  try {
    const transceivers = pc.getTransceivers();
    for (const t of transceivers) {
      if (t.sender.track?.kind !== 'video') continue;
      if (typeof RTCRtpTransceiver !== 'undefined' && 'setCodecPreferences' in t) {
        const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs ?? [];
        const vp9  = codecs.filter((c) => c.mimeType === 'video/VP9');
        const h264 = codecs.filter((c) => c.mimeType === 'video/H264');
        const rest = codecs.filter((c) => c.mimeType !== 'video/VP9' && c.mimeType !== 'video/H264');
        if (vp9.length > 0) {
          t.setCodecPreferences([...vp9, ...h264, ...rest]);
        }
      }
    }
  } catch {
    // setCodecPreferences not supported in all browsers — non-fatal
  }
}

function makeSessionNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const FALLBACK_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'turn:freeturn.net:3478',  username: 'free', credential: 'free' },
  { urls: 'turns:freeturn.net:5349', username: 'free', credential: 'free' },
];

async function fetchIceServers(): Promise<RTCIceServer[]> {
  try {
    const res = await fetch('/api/ice-servers', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
        const servers = data.iceServers as RTCIceServer[];
        const described = describeIceServers(servers);
        const hasTurn = described.some((u) => u.startsWith('turn:') || u.startsWith('turns:'));
        logWebRTC('ICE servers fetched from /api/ice-servers', {
          count: servers.length,
          servers: described,
          hasTurn,
        });
        if (!hasTurn) {
          console.warn('[WebRTC] No TURN server in ICE config — connections will FAIL on strict NAT / VPN. Configure METERED_* or TURN_* env vars.');
        }
        return servers;
      }
    }
    logWebRTC('ICE servers API returned no servers, using fallback');
  } catch (err) {
    console.warn('[WebRTC] Could not fetch /api/ice-servers, using fallback:', err);
  }
  logWebRTC('Using FALLBACK ICE servers (public freeturn.net — unreliable)', {
    count: FALLBACK_ICE_SERVERS.length,
    servers: describeIceServers(FALLBACK_ICE_SERVERS),
  });
  return FALLBACK_ICE_SERVERS;
}

/** Privacy-safe WebRTC mesh summary (no IPs / candidates). */
export interface MeshTelemetrySummary {
  webrtc_pairs_total: number;
  webrtc_pairs_p2p: number;
  webrtc_pairs_relay: number;
  webrtc_pairs_failed: number;
  bytes_sent_total: number;
  bytes_recv_total: number;
  cameras_enabled_mesh: boolean;
}

export interface UseMeshWebRTCReturn {
  localStream:   MediaStream | null;
  /** Remote camera streams, keyed by the other player's id. */
  remoteStreams: Record<string, MediaStream>;
  /** Per-peer connection status, keyed by the other player's id. */
  connected:     Record<string, boolean>;
  /** Short error code for the local camera/mic tile (`permission`, `insecure`, …). */
  cameraError:   string | null;
  startCamera:   (opts?: { force?: boolean; retryDenied?: boolean }) => Promise<void>;
  /** Tear down all peer connections + stop local tracks (cut every feed).
   *  Used at the end of a game's discussion window. `startCamera()` will
   *  re-acquire everything if the players rematch. */
  stopCamera:    () => void;
  /** Is my mic currently being transmitted to the other players? */
  micEnabled:    boolean;
  /** Enable/disable sending my mic to peers (push-to-talk / answer phase). */
  setMicEnabled: (on: boolean) => void;
  /** Snapshot P2P vs TURN pair counts + rounded-ish byte totals (for telemetry). */
  collectMeshTelemetry: () => Promise<MeshTelemetrySummary>;
}

interface PeerConn {
  pc: RTCPeerConnection;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  polite: boolean;
  /** Presence nonce reported by the remote peer; if it changes, the remote
   *  tab reloaded quickly and we must tear down and rebuild the stale PC. */
  remoteNonce?: string;
  /** Fallback synthesized MediaStream when native/iOS peers emit tracks with
   *  an empty event.streams array. */
  remoteStream: MediaStream | null;
  /** ICE candidates that arrived before remoteDescription was set (or while
   *  negotiation was in flight). Buffered here and flushed once applied. */
  pendingCandidates: RTCIceCandidateInit[];
  /** Have our local camera/mic tracks been added to this connection yet? */
  localTracksAdded: boolean;
  /** Per-peer promise chain serializing incoming SDP/ICE signals. */
  signalQueue: Promise<void>;
  /** Pending ICE-restart or polite-peer failure recovery timer. */
  recoveryTimer: ReturnType<typeof setTimeout> | null;
  restartAttempts: number;
}

const MAX_PENDING_CANDIDATES = 100;

export function useMeshWebRTC(
  gameId: string,
  myId: string,
  // Host setting: request video? When false we capture mic-only (voice
  // answers + peer audio still work), so the mesh stays light.
  camerasEnabled = false,
  // Master switch: when false (solo game, removed/kicked, or post-game
  // privacy cut), do NOT join Presence, tear down all peers & tracks, and
  // unbind focus/visibility/online recovery listeners so feeds stay cut.
  enabled = true
): UseMeshWebRTCReturn {
  const [localStream,   setLocalStream]   = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [connected,     setConnected]     = useState<Record<string, boolean>>({});
  const [cameraError,   setCameraError]   = useState<string | null>(null);
  // Mic starts MUTED: others only hear you during the answer phase or while
  // you hold the push-to-talk button (see setMicEnabled below).
  const [micEnabled,    setMicEnabledState] = useState(false);

  const localStreamRef    = useRef<MediaStream | null>(null);
  const peersRef          = useRef<Map<string, PeerConn>>(new Map());
  const channelRef        = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const mountedRef        = useRef(true);
  const enabledRef        = useRef(enabled);
  const camerasEnabledRef = useRef(camerasEnabled);
  const micEnabledRef     = useRef(false);
  // Incremented on stopCamera(), disabled cleanup, and unmount so any
  // in-flight getUserMedia() that resolves late immediately stops its tracks.
  const mediaEpochRef     = useRef(0);

  useEffect(() => { enabledRef.current = enabled; }, [enabled]);
  useEffect(() => { camerasEnabledRef.current = camerasEnabled; }, [camerasEnabled]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mediaEpochRef.current += 1;
    };
  }, []);

  // Camera-acquisition guards. `startCamera` is called from many places (the
  // seat effect, the visibility/online recovery handler, etc.). Without these:
  //   • skip while an attempt is already in flight,
  //   • back off for a cooldown after a failure (unless an explicit recovery
  //     forces an immediate retry), and
  //   • never auto-retry after the player declined camera/mic (scoped per
  //     mode so denying camera does not block a later audio-only room).
  const cameraStartingRef = useRef(false);
  const pendingStartRef   = useRef(false);
  const startCameraRef    = useRef<(opts?: { force?: boolean; retryDenied?: boolean }) => Promise<void>>(async () => {});
  const cameraFailedAtRef = useRef(0);
  const permissionDeniedByModeRef = useRef<Record<MediaPermissionMode, boolean>>({
    camera: hasDeniedMediaPermission('camera'),
    audio: hasDeniedMediaPermission('audio'),
  });
  const CAMERA_RETRY_COOLDOWN_MS = 5000;

  // Map getUserMedia failures to short UI codes (CameraPanel translates them).
  // Safari's raw NotAllowedError text is long and gets clipped on phone tiles.
  const cameraErrorCode = (err: unknown): string => {
    if (typeof window !== 'undefined' && !window.isSecureContext) return 'insecure';
    if (!(err instanceof DOMException)) return 'unknown';
    switch (err.name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
        return 'permission';
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return 'notfound';
      case 'NotReadableError':
      case 'TrackStartError':
        return 'busy';
      default:
        return 'unknown';
    }
  };

  // -------------------------------------------------------
  // startCamera — request the webcam + mic once
  // -------------------------------------------------------
  const startCamera = useCallback(async (opts?: { force?: boolean; retryDenied?: boolean }) => {
    if (!mountedRef.current || !enabledRef.current) return;
    if (localStreamRef.current) {
      // Idempotent: already capturing.
      return;
    }
    if (cameraStartingRef.current) {
      // Remember that a fresh start was requested (e.g. enabled cycled
      // true -> false -> true while getUserMedia was awaiting permission).
      pendingStartRef.current = true;
      return;
    }
    pendingStartRef.current = false;
    const wantsVideo = camerasEnabledRef.current;
    const mode: MediaPermissionMode = wantsVideo ? 'camera' : 'audio';

    // Player already said no for this mode. Rematch / tab-focus `force` must
    // not re-prompt; only the camera-tile tap passes retryDenied.
    if (!opts?.retryDenied && (permissionDeniedByModeRef.current[mode] || hasDeniedMediaPermission(mode))) {
      permissionDeniedByModeRef.current[mode] = true;
      markMediaPermissionDenied(mode);
      setCameraError((prev) => prev ?? 'permission');
      return;
    }
    if (opts?.retryDenied) {
      permissionDeniedByModeRef.current[mode] = false;
      clearMediaPermissionDenied(mode);
    }
    // After a failure, don't hammer getUserMedia on every re-render.
    if (!opts?.force && !opts?.retryDenied && cameraFailedAtRef.current &&
        Date.now() - cameraFailedAtRef.current < CAMERA_RETRY_COOLDOWN_MS) {
      return;
    }
    cameraStartingRef.current = true;
    const epoch = mediaEpochRef.current;
    logWebRTC('startCamera called', { camerasEnabled: wantsVideo, videoRequested: wantsVideo });
    try {
      // Safari / Chrome refuse getUserMedia on non-HTTPS (except localhost).
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        throw new DOMException(
          'Secure context required',
          'NotAllowedError'
        );
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new DOMException('getUserMedia unavailable', 'NotFoundError');
      }
      const tier = videoTierForPeerCount(peersRef.current.size);
      const stream = await navigator.mediaDevices.getUserMedia({
        video: wantsVideo
          ? {
              width:      { ideal: tier.width },
              height:     { ideal: tier.height },
              facingMode: 'user',
              frameRate:  { ideal: tier.frameRate },
            }
          : false,
        audio: true,
      });

      // CRITICAL: if the hook unmounted, was disabled (solo / kicked / privacy
      // cut), or stopCamera() ran while getUserMedia was awaiting hardware or
      // user consent, stop every track immediately so the camera/mic LED turns
      // off instead of leaking hardware access indefinitely.
      if (!mountedRef.current || !enabledRef.current || mediaEpochRef.current !== epoch) {
        stream.getTracks().forEach((t) => t.stop());
        if (mountedRef.current && enabledRef.current) {
          pendingStartRef.current = true;
        }
        return;
      }

      // Apply the current desired mic state (starts muted until GameScreen
      // enables open mic for MC or push-to-talk).
      stream.getAudioTracks().forEach((track) => { track.enabled = micEnabledRef.current; });
      localStreamRef.current = stream;
      cameraFailedAtRef.current = 0;
      permissionDeniedByModeRef.current[mode] = false;
      clearMediaPermissionDenied(mode);
      setCameraError(null);
      setLocalStream(stream);
      logWebRTC('[Camera] getUserMedia success', {
        camerasEnabled: wantsVideo,
        streamId: stream.id,
        tracks: stream.getTracks().map((t) => ({
          kind: t.kind,
          enabled: t.enabled,
          readyState: t.readyState,
          label: t.label,
        })),
      });
    } catch (err) {
      if (!mountedRef.current || !enabledRef.current || mediaEpochRef.current !== epoch) {
        return;
      }
      const code = cameraErrorCode(err);
      setCameraError(code);
      if (code === 'permission' || code === 'insecure') {
        permissionDeniedByModeRef.current[mode] = true;
        markMediaPermissionDenied(mode);
      }
      // Log only on the first failure of a cooldown window — not on every
      // retry — so a persistently-busy device doesn't spam the console.
      if (!cameraFailedAtRef.current) {
        console.error('[Camera] getUserMedia failed', { camerasEnabled: wantsVideo, error: err });
        sendTelemetry({
          event: 'media_permission',
          game_ref: gameId,
          platform: 'web',
          status: code,
          cameras_on: wantsVideo,
        });
      }
      cameraFailedAtRef.current = Date.now();
    } finally {
      cameraStartingRef.current = false;
      if (pendingStartRef.current && mountedRef.current && enabledRef.current && !localStreamRef.current) {
        pendingStartRef.current = false;
        queueMicrotask(() => {
          if (mountedRef.current && enabledRef.current && !localStreamRef.current) {
            void startCameraRef.current();
          }
        });
      }
    }
  }, [gameId]);

  useEffect(() => { startCameraRef.current = startCamera; }, [startCamera]);

  // -------------------------------------------------------
  // setMicEnabled — toggle whether our mic reaches the other players.
  // Flips the local audio track's `enabled` flag (instant, no renegotiation).
  // -------------------------------------------------------
  const setMicEnabled = useCallback((on: boolean) => {
    micEnabledRef.current = on;
    const tracks = localStreamRef.current?.getAudioTracks() ?? [];
    tracks.forEach((track) => { track.enabled = on; });
    setMicEnabledState(on);
  }, []);

  /** Privacy-safe mesh stats for product telemetry (no ICE IPs). */
  const collectMeshTelemetry = useCallback(async (): Promise<MeshTelemetrySummary> => {
    const peers = peersRef.current;
    let p2p = 0;
    let relay = 0;
    let failed = 0;
    let unknown = 0;
    let bytesSent = 0;
    let bytesRecv = 0;

    const entries = [...peers.values()];
    for (const entry of entries) {
      const s = await summarizePeerConnection(entry.pc);
      bytesSent += s.bytesSent;
      bytesRecv += s.bytesRecv;
      if (s.path === 'p2p') p2p += 1;
      else if (s.path === 'relay') relay += 1;
      else if (s.path === 'failed') failed += 1;
      else unknown += 1;
    }

    return {
      webrtc_pairs_total: entries.length,
      webrtc_pairs_p2p: p2p,
      webrtc_pairs_relay: relay,
      webrtc_pairs_failed: failed + unknown,
      bytes_sent_total: bytesSent,
      bytes_recv_total: bytesRecv,
      cameras_enabled_mesh: camerasEnabledRef.current,
    };
  }, []);

  // -------------------------------------------------------
  // stopCamera — cut every feed: invalidate in-flight getUserMedia, close all
  // peer connections, clear recovery timers, and stop our local tracks.
  // -------------------------------------------------------
  const stopCamera = useCallback(() => {
    mediaEpochRef.current += 1;
    const hadPeers = peersRef.current.size > 0;
    const hadLocal = localStreamRef.current !== null;
    if (hadPeers || hadLocal) {
      logWebRTC('stopCamera called — tearing down media', { myId });
    }
    peersRef.current.forEach((entry) => {
      if (entry.recoveryTimer) {
        clearTimeout(entry.recoveryTimer);
        entry.recoveryTimer = null;
      }
      entry.localTracksAdded = false;
      try { entry.pc.close(); } catch { /* noop */ }
    });
    peersRef.current.clear();
    if (hadLocal) {
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    setRemoteStreams((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setConnected((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setLocalStream((prev) => (prev === null ? prev : null));
  }, [myId]);


  // -------------------------------------------------------
  // attachLocalTracks — add our camera/mic tracks to ONE peer connection.
  // Idempotent (guarded by entry.localTracksAdded). Adding tracks fires the
  // connection's onnegotiationneeded, so calling this AFTER a connection is
  // already open transparently renegotiates and starts sending our media.
  // -------------------------------------------------------
  const attachLocalTracks = useCallback((entry: PeerConn) => {
    const ls = localStreamRef.current;
    if (!ls || entry.localTracksAdded || entry.pc.connectionState === 'closed') return;
    ls.getTracks().forEach((t) => { entry.pc.addTrack(t, ls); });
    entry.localTracksAdded = true;
    preferVideoCodecs(entry.pc);
    applyBitrateLimit(entry.pc, videoTierForPeerCount(peersRef.current.size).maxBitrateKbps);
    logWebRTC('attached local tracks to peer', { trackKinds: ls.getTracks().map((t) => t.kind) });
  }, []);

  // -------------------------------------------------------
  // Main effect: presence + per-peer perfect negotiation
  // -------------------------------------------------------
  // TEMP DEBUG — log when remoteStreams React state changes
  useEffect(() => {
    if (!WEBRTC_DEBUG) return;
    const keys = Object.keys(remoteStreams);
    logWebRTC('remoteStreams state updated', {
      peerCount: keys.length,
      peerIds: keys,
      streams: keys.map((id) => ({
        peerId: id,
        streamId: remoteStreams[id]?.id,
        tracks: remoteStreams[id]?.getTracks().map((t) => ({
          kind: t.kind,
          enabled: t.enabled,
          readyState: t.readyState,
        })),
      })),
    });
  }, [remoteStreams]);

  useEffect(() => {
    // DECOUPLED DISCOVERY: we join the signaling channel + presence as soon as
    // we have an identity (gameId + myId) AND the mesh is enabled (2+ seated
    // players, not removed, feeds not cut). We do NOT wait for the camera;
    // tracks attach when getUserMedia resolves and renegotiate cleanly.
    if (!gameId || !myId || !enabled) {
      logWebRTC('mesh effect inactive', {
        gameId: gameId || '(empty)',
        myId: myId || '(empty)',
        enabled,
        camerasEnabled: camerasEnabledRef.current,
      });
      return;
    }

    logWebRTC('mesh effect starting', {
      gameId,
      myId,
      camerasEnabled: camerasEnabledRef.current,
      hasLocalStreamNow: !!localStreamRef.current,
    });

    let cancelled = false;
    const peers = peersRef.current;
    const sessionNonce = makeSessionNonce();
    let statsTimer: ReturnType<typeof setInterval> | null = null;
    let recoveryHandler: (() => void) | null = null;

    // Track applied video-track constraints and sender bitrates separately so
    // an early reconcile before getUserMedia resolves doesn't skip video
    // constraint scaling once the camera track arrives.
    let lastVideoTrackId: string | null = null;
    let lastVideoTierPeerCount = -1;
    let lastBitrateTierPeerCount = -1;

    const adjustQualityForPeerCount = async (peerCount: number) => {
      const tier = videoTierForPeerCount(peerCount);
      const videoTrack = localStreamRef.current?.getVideoTracks()[0] ?? null;

      if (videoTrack && (peerCount !== lastVideoTierPeerCount || videoTrack.id !== lastVideoTrackId)) {
        lastVideoTierPeerCount = peerCount;
        lastVideoTrackId = videoTrack.id;
        logWebRTC('adjusting video quality', { peerCount, tier });
        try {
          await videoTrack.applyConstraints({
            width:     { ideal: tier.width },
            height:    { ideal: tier.height },
            frameRate: { ideal: tier.frameRate },
          });
        } catch (err) {
          console.warn('[WebRTC] applyConstraints failed (non-fatal):', err);
        }
      }

      if (peerCount !== lastBitrateTierPeerCount) {
        lastBitrateTierPeerCount = peerCount;
        for (const [, entry] of peers) {
          applyBitrateLimit(entry.pc, tier.maxBitrateKbps);
        }
      }
    };

    // -------------------------------------------------------
    // Periodic media-path diagnostics. Every few seconds, for each peer,
    // report the SELECTED ICE candidate pair (so we can see host/srflx/relay
    // and whether TURN is in use) and inbound/outbound video byte+frame
    // counters. This is the single best signal for "ontrack fired but I see
    // no remote video": if inboundVideo.bytes is NOT growing, the media path
    // is broken (ICE/TURN); if it IS growing but the tile is black, it's a
    // decode/render issue instead.
    // -------------------------------------------------------
    const logStats = async () => {
      for (const [peerId, entry] of peers) {
        const pc = entry.pc;
        try {
          const stats = await pc.getStats();
          const pairs   = new Map<string, RTCStats>();
          const locals  = new Map<string, RTCStats>();
          const remotes = new Map<string, RTCStats>();
          let inboundVideo:  Record<string, unknown> | null = null;
          let outboundVideo: Record<string, unknown> | null = null;
          let selectedPairId: string | undefined;

          // NOTE: use for...of (not forEach) so assignments to the outer
          // inbound/outbound vars are tracked by TS control-flow analysis —
          // a callback closure would leave them narrowed to `null`.
          for (const r of stats.values()) {
            const s = r as unknown as Record<string, unknown>;
            switch (r.type) {
              case 'candidate-pair':  pairs.set(r.id, r); break;
              case 'local-candidate': locals.set(r.id, r); break;
              case 'remote-candidate': remotes.set(r.id, r); break;
              case 'transport':
                if (typeof s.selectedCandidatePairId === 'string') {
                  selectedPairId = s.selectedCandidatePairId;
                }
                break;
              case 'inbound-rtp':
                if (s.kind === 'video') inboundVideo = s;
                break;
              case 'outbound-rtp':
                if (s.kind === 'video') outboundVideo = s;
                break;
            }
          }

          // Resolve the selected/nominated candidate pair.
          let pair = selectedPairId ? pairs.get(selectedPairId) : undefined;
          if (!pair) {
            for (const p of pairs.values()) {
              const ps = p as unknown as Record<string, unknown>;
              if (ps.state === 'succeeded' && (ps.nominated || ps.selected)) { pair = p; break; }
            }
          }
          const pairObj = pair as unknown as Record<string, unknown> | undefined;
          const local  = pairObj ? (locals.get(pairObj.localCandidateId as string) as unknown as Record<string, unknown> | undefined) : undefined;
          const remote = pairObj ? (remotes.get(pairObj.remoteCandidateId as string) as unknown as Record<string, unknown> | undefined) : undefined;
          const localType  = (local?.candidateType as string) ?? '?';
          const remoteType = (remote?.candidateType as string) ?? '?';

          logWebRTC('STATS', {
            peerId,
            connectionState: pc.connectionState,
            iceConnectionState: pc.iceConnectionState,
            path: pairObj ? `${localType} <-> ${remoteType} via ${local?.protocol ?? '?'}` : '(no selected candidate pair yet)',
            usingTurnRelay: localType === 'relay' || remoteType === 'relay',
            inboundVideo: inboundVideo
              ? {
                  bytesReceived: inboundVideo.bytesReceived,
                  framesDecoded: inboundVideo.framesDecoded,
                  framesPerSecond: inboundVideo.framesPerSecond,
                  frameWidth: inboundVideo.frameWidth,
                  frameHeight: inboundVideo.frameHeight,
                }
              : '(no inbound video — peer not sending or not received)',
            outboundVideo: outboundVideo
              ? { bytesSent: outboundVideo.bytesSent, framesEncoded: outboundVideo.framesEncoded }
              : '(no outbound video)',
          });
        } catch (err) {
          logWebRTC('STATS error', { peerId, err });
        }
      }
    };

    const removeRemoteStream = (peerId: string) => {
      logWebRTC('removing remote stream from state', { peerId });
      setRemoteStreams((prev) => {
        if (!(peerId in prev)) return prev;
        const next = { ...prev };
        delete next[peerId];
        return next;
      });
      setConnected((prev) => {
        if (!(peerId in prev)) return prev;
        const next = { ...prev };
        delete next[peerId];
        return next;
      });
    };

    async function setup() {
      const iceServers = await fetchIceServers();
      if (cancelled) return;

      const channel = supabase.channel(`webrtc:${gameId}`, {
        config: { broadcast: { self: false }, presence: { key: myId } },
      });
      channelRef.current = channel;

      const sendSignal = (signal: WebRTCSignal) => {
        logSignaling('SEND', {
          type: signal.type,
          from: signal.from,
          to: signal.to,
          ...(signal.type === 'ice-candidate'
            ? { candidate: (signal.payload as RTCIceCandidateInit).candidate?.slice(0, 60) }
            : { sdpType: (signal.payload as RTCSessionDescriptionInit).type }),
        });
        channel.send({ type: 'broadcast', event: 'signal', payload: signal });
      };

      const teardownPeer = (peerId: string) => {
        const entry = peers.get(peerId);
        if (!entry) return;
        if (entry.recoveryTimer) {
          clearTimeout(entry.recoveryTimer);
          entry.recoveryTimer = null;
        }
        logWebRTC('peer connection TORN DOWN', {
          peerId,
          finalConnectionState: entry.pc.connectionState,
          finalIceState: entry.pc.iceConnectionState,
        });
        peers.delete(peerId);
        try { entry.pc.close(); } catch { /* noop */ }
        removeRemoteStream(peerId);
      };

      // ---- create (or reuse) the connection to one peer ----
      const ensurePeer = (peerId: string, remoteNonce?: string): PeerConn => {
        const existing = peers.get(peerId);
        if (existing) {
          if (existing.pc.connectionState !== 'closed') {
            if (remoteNonce && !existing.remoteNonce) {
              existing.remoteNonce = remoteNonce;
            }
            logWebRTC('ensurePeer reusing existing connection', {
              peerId,
              connectionState: existing.pc.connectionState,
              iceConnectionState: existing.pc.iceConnectionState,
              signalingState: existing.pc.signalingState,
            });
            return existing;
          }
          teardownPeer(peerId);
        }

        const pc = new RTCPeerConnection({ iceServers });
        const entry: PeerConn = {
          pc,
          makingOffer: false,
          ignoreOffer: false,
          isSettingRemoteAnswerPending: false,
          // Deterministic politeness: lower id yields on a collision.
          polite: myId < peerId,
          remoteNonce,
          remoteStream: null,
          pendingCandidates: [],
          localTracksAdded: false,
          signalQueue: Promise.resolve(),
          recoveryTimer: null,
          restartAttempts: 0,
        };
        peers.set(peerId, entry);

        logWebRTC('peer connection CREATED', {
          peerId,
          myId,
          polite: entry.polite,
          iceServerCount: iceServers.length,
          hasLocalStream: !!localStreamRef.current,
        });

        // Send our camera + mic to this peer — IF the camera is ready. If it
        // isn't yet, we still open the connection now (so the peer can send us
        // THEIR video immediately); our tracks are added later by the
        // localStream effect, which renegotiates this connection.
        attachLocalTracks(entry);

        // Apply current bitrate limit based on mesh size.
        const currentTier = videoTierForPeerCount(peers.size);
        applyBitrateLimit(pc, currentTier.maxBitrateKbps);

        pc.ontrack = (event) => {
          if (cancelled || peers.get(peerId) !== entry) return;
          // Native iOS / libwebrtc peers may emit tracks with an empty
          // event.streams array — synthesize/append to a per-peer MediaStream
          // instead of dropping the track.
          let stream = event.streams[0] ?? entry.remoteStream;
          if (!stream) {
            stream = new MediaStream();
          }
          if (!event.streams[0] && !stream.getTracks().some((t) => t.id === event.track.id)) {
            stream.addTrack(event.track);
          }
          entry.remoteStream = stream;
          logWebRTC('ontrack fired', {
            peerId,
            streamId: stream.id,
            trackCount: event.streams.length,
            tracks: [{ kind: event.track.kind, id: event.track.id, readyState: event.track.readyState }],
          });
          setRemoteStreams((prev) => ({ ...prev, [peerId]: stream }));
        };

        pc.onicecandidate = ({ candidate }) => {
          if (cancelled || peers.get(peerId) !== entry) return;
          if (candidate) {
            const type = candidateType(candidate.candidate);
            logSignaling('local ICE candidate gathered', {
              peerId,
              type,
              protocol: candidate.protocol,
              address: candidate.address,
              port: candidate.port,
              relatedAddress: candidate.relatedAddress,
            });
            if (type === 'relay') {
              logWebRTC('✓ RELAY (TURN) candidate gathered — TURN server reachable', { peerId });
            }
            sendSignal({
              type: 'ice-candidate',
              from: myId,
              to: peerId,
              payload: candidate.toJSON(),
            });
          } else {
            logSignaling('ICE gathering complete (null candidate)', { peerId });
          }
        };

        pc.onnegotiationneeded = async () => {
          if (cancelled || peers.get(peerId) !== entry) return;
          if (entry.makingOffer || pc.signalingState !== 'stable') return;
          logWebRTC('onnegotiationneeded', {
            peerId,
            signalingState: pc.signalingState,
            makingOffer: entry.makingOffer,
          });
          try {
            entry.makingOffer = true;
            await pc.setLocalDescription();
            if (cancelled || peers.get(peerId) !== entry) return;
            if (pc.localDescription) {
              sendSignal({
                type: pc.localDescription.type as 'offer',
                from: myId,
                to: peerId,
                payload: pc.localDescription.toJSON(),
              });
            }
          } catch (err) {
            console.error('[WebRTC] negotiate failed', { peerId, error: err });
          } finally {
            entry.makingOffer = false;
          }
        };

        const schedulePeerRecovery = (delayMs: number, mode: 'restart' | 'polite-recover') => {
          if (entry.recoveryTimer) return;
          entry.recoveryTimer = setTimeout(() => {
            entry.recoveryTimer = null;
            if (cancelled || peers.get(peerId) !== entry) return;
            const stillBroken =
              pc.connectionState === 'failed' ||
              pc.iceConnectionState === 'failed' ||
              (mode === 'restart' && pc.iceConnectionState === 'disconnected');
            if (!stillBroken) return;

            if (entry.restartAttempts < 3) {
              entry.restartAttempts += 1;
              logWebRTC('recovering peer connection via restartIce', {
                peerId,
                polite: entry.polite,
                attempt: entry.restartAttempts,
              });
              try {
                pc.restartIce();
              } catch (err) {
                console.error('[WebRTC] restartIce failed', { peerId, err });
              }
              return;
            }

            // Retries exhausted — rebuild a clean RTCPeerConnection if the peer
            // is still present in the channel.
            const state = channel.presenceState() as Record<string, unknown[]>;
            if (peerId in state) {
              const nonce = entry.remoteNonce;
              logWebRTC('rebuilding peer connection after repeated ICE failures', { peerId });
              teardownPeer(peerId);
              ensurePeer(peerId, nonce);
            }
          }, delayMs);
        };

        pc.onconnectionstatechange = () => {
          if (cancelled || peers.get(peerId) !== entry) return;
          const state = pc.connectionState;
          logWebRTC('connectionStateChange', { peerId, state, polite: entry.polite });
          setConnected((prev) => ({ ...prev, [peerId]: state === 'connected' }));
          if (state === 'connected') {
            if (entry.recoveryTimer) {
              clearTimeout(entry.recoveryTimer);
              entry.recoveryTimer = null;
            }
            entry.restartAttempts = 0;
            return;
          }
          // Do NOT clear cameraError here — peer connect ≠ local mic/camera
          // permission. Only a successful getUserMedia clears that error.
          if (state === 'failed') {
            if (!entry.polite) {
              schedulePeerRecovery(200, 'restart');
            } else {
              // Give the impolite peer first crack at restartIce, then recover
              // from the polite side too so the pair never stays dead forever.
              schedulePeerRecovery(4000, 'polite-recover');
            }
          }
        };

        pc.oniceconnectionstatechange = () => {
          if (cancelled || peers.get(peerId) !== entry) return;
          logWebRTC('iceConnectionStateChange', {
            peerId,
            iceConnectionState: pc.iceConnectionState,
            connectionState: pc.connectionState,
            polite: entry.polite,
          });
          if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
            if (entry.recoveryTimer) {
              clearTimeout(entry.recoveryTimer);
              entry.recoveryTimer = null;
            }
            entry.restartAttempts = 0;
            return;
          }
          if (pc.iceConnectionState === 'disconnected' && !entry.polite) {
            logWebRTC('ICE disconnected — scheduling restartIce in 2s', { peerId });
            schedulePeerRecovery(2000, 'restart');
          } else if (pc.iceConnectionState === 'failed') {
            schedulePeerRecovery(entry.polite ? 4000 : 200, entry.polite ? 'polite-recover' : 'restart');
          }
        };

        pc.onicegatheringstatechange = () => {
          logWebRTC('iceGatheringStateChange', { peerId, iceGatheringState: pc.iceGatheringState });
        };

        pc.onsignalingstatechange = () => {
          logWebRTC('signalingStateChange', { peerId, signalingState: pc.signalingState });
        };

        return entry;
      };

      // ---- incoming routed signals (serialized Perfect Negotiation core) ----
      channel.on('broadcast', { event: 'signal' }, ({ payload }) => {
        if (cancelled) return;
        const signal = payload as WebRTCSignal;
        logSignaling('RECV (broadcast)', {
          type: signal.type,
          from: signal.from,
          to: signal.to,
          myId,
          forMe: signal.to === myId,
          fromSelf: signal.from === myId,
        });

        if (signal.to !== myId || signal.from === myId) {
          if (signal.to !== myId) {
            logSignaling('IGNORE — not addressed to this peer', { expected: myId, got: signal.to });
          }
          return;
        }

        const entry = ensurePeer(signal.from);
        // Serialize all SDP / ICE operations for this peer so back-to-back
        // broadcast frames never interleave across await points.
        entry.signalQueue = entry.signalQueue
          .then(async () => {
            if (cancelled || peers.get(signal.from) !== entry) return;
            const { pc } = entry;
            if (pc.connectionState === 'closed') return;

            if (signal.type === 'offer' || signal.type === 'answer') {
              const description = signal.payload as RTCSessionDescriptionInit;
              const readyForOffer =
                !entry.makingOffer &&
                (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
              const offerCollision = description.type === 'offer' && !readyForOffer;

              entry.ignoreOffer = !entry.polite && offerCollision;
              logSignaling('handling SDP', {
                from: signal.from,
                sdpType: description.type,
                signalingState: pc.signalingState,
                makingOffer: entry.makingOffer,
                polite: entry.polite,
                offerCollision,
                ignoreOffer: entry.ignoreOffer,
              });
              if (entry.ignoreOffer) {
                // Drop buffered candidates belonging to the ignored offer.
                entry.pendingCandidates = [];
                logSignaling('IGNORE offer — impolite side yielding to collision', { from: signal.from });
                return;
              }

              entry.isSettingRemoteAnswerPending = description.type === 'answer';
              try {
                await pc.setRemoteDescription(description);
              } finally {
                entry.isSettingRemoteAnswerPending = false;
              }
              if (cancelled || peers.get(signal.from) !== entry) return;

              logSignaling('setRemoteDescription OK', {
                from: signal.from,
                sdpType: description.type,
                newSignalingState: pc.signalingState,
              });

              // Flush any ICE candidates that arrived before this description.
              if (entry.pendingCandidates.length > 0) {
                const queued = entry.pendingCandidates;
                entry.pendingCandidates = [];
                logSignaling('flushing buffered ICE candidates', {
                  from: signal.from,
                  count: queued.length,
                });
                for (const c of queued) {
                  if (cancelled || peers.get(signal.from) !== entry) return;
                  try { await pc.addIceCandidate(new RTCIceCandidate(c)); }
                  catch (err) { console.warn('[Signaling] flushed candidate failed', { from: signal.from, err }); }
                }
              }

              if (description.type === 'offer') {
                await pc.setLocalDescription();
                if (cancelled || peers.get(signal.from) !== entry) return;
                if (pc.localDescription) {
                  sendSignal({
                    type: pc.localDescription.type as 'answer',
                    from: myId,
                    to: signal.from,
                    payload: pc.localDescription.toJSON(),
                  });
                }
              }
            } else if (signal.type === 'ice-candidate') {
              const candidate = signal.payload as RTCIceCandidateInit;
              if (entry.ignoreOffer && !pc.remoteDescription) {
                return;
              }
              // Buffer while remoteDescription isn't applied yet or while an
              // offer/answer handshake is mid-flight.
              if (!pc.remoteDescription || entry.makingOffer || entry.isSettingRemoteAnswerPending) {
                if (entry.pendingCandidates.length < MAX_PENDING_CANDIDATES) {
                  entry.pendingCandidates.push(candidate);
                }
                logSignaling('buffering remote ICE candidate', {
                  from: signal.from,
                  type: candidateType(candidate.candidate),
                  queued: entry.pendingCandidates.length,
                });
              } else {
                try {
                  await pc.addIceCandidate(new RTCIceCandidate(candidate));
                  logSignaling('addIceCandidate OK', {
                    from: signal.from,
                    type: candidateType(candidate.candidate),
                    candidate: candidate.candidate?.slice(0, 60),
                  });
                } catch (err) {
                  if (!entry.ignoreOffer) {
                    console.error('[Signaling] addIceCandidate failed', { from: signal.from, error: err });
                  }
                }
              }
            }
          })
          .catch((err) => {
            console.error('[Signaling] signal handling error', {
              from: signal.from,
              type: signal.type,
              error: err,
            });
          });
      });

      // Extract the latest session nonce announced by a peer in Presence.
      const extractPresenceNonce = (metas: unknown[]): string | undefined => {
        if (!Array.isArray(metas) || metas.length === 0) return undefined;
        let bestNonce: string | undefined;
        let bestAt = -Infinity;
        for (const m of metas) {
          if (!m || typeof m !== 'object') continue;
          const rec = m as Record<string, unknown>;
          const nonce = typeof rec.nonce === 'string' && rec.nonce.length > 0 ? rec.nonce : undefined;
          const at = typeof rec.at === 'number' ? rec.at : 0;
          if (nonce && at >= bestAt) {
            bestAt = at;
            bestNonce = nonce;
          }
        }
        return bestNonce;
      };

      // ---- presence: connect to everyone online, drop those who leave ----
      const reconcile = () => {
        if (cancelled) return;
        const state = channel.presenceState() as Record<string, unknown[]>;
        const online = new Set(Object.keys(state));
        const others = [...online].filter((id) => id !== myId);

        // Strings (not arrays) so the values print INLINE in copy-pasted logs.
        logSignaling(
          `presence reconcile — me=${myId} | online=[${[...online].join(', ')}] | others=${others.length} | openConns=[${[...peers.keys()].join(', ')}]`,
        );
        if (WEBRTC_DEBUG && others.length === 0) {
          console.warn('[Signaling] ⚠ ALONE in channel — no other peer is present on webrtc:' + gameId + ' right now.');
        }

        // Open a connection to any newly-present peer, or rebuild if their
        // session nonce changed (fast browser reload before Presence leave).
        online.forEach((peerId) => {
          if (peerId === myId) return;
          const latestNonce = extractPresenceNonce(state[peerId]);
          const existing = peers.get(peerId);
          if (!existing) {
            logSignaling('presence: new peer online — opening connection', { peerId });
            ensurePeer(peerId, latestNonce);
            return;
          }
          if (
            existing.pc.connectionState === 'closed' ||
            (latestNonce && existing.remoteNonce && existing.remoteNonce !== latestNonce)
          ) {
            logSignaling('presence: peer reloaded (new nonce) — rebuilding connection', { peerId });
            teardownPeer(peerId);
            ensurePeer(peerId, latestNonce);
          } else if (latestNonce && !existing.remoteNonce) {
            existing.remoteNonce = latestNonce;
          }
        });
        // Tear down peers that have gone offline.
        peers.forEach((_entry, peerId) => {
          if (!online.has(peerId)) {
            logSignaling('presence: peer offline — tearing down', { peerId });
            teardownPeer(peerId);
          }
        });

        // Scale video quality to the current mesh size.
        const activePeers = others.length;
        void adjustQualityForPeerCount(activePeers);
      };

      channel.on('presence', { event: 'sync' }, () => {
        logSignaling('presence event: sync');
        reconcile();
      });
      channel.on('presence', { event: 'join' }, ({ key, newPresences }) => {
        logSignaling('presence event: join', { key, newPresences });
        reconcile();
      });
      channel.on('presence', { event: 'leave' }, ({ key, leftPresences }) => {
        logSignaling('presence event: leave', { key, leftPresences });
        reconcile();
      });

      channel.subscribe(async (status) => {
        if (cancelled) return;
        logSignaling('broadcast channel status', { status, channel: `webrtc:${gameId}`, myId });
        if (status === 'SUBSCRIBED') {
          try {
            await channel.track({ id: myId, at: Date.now(), nonce: sessionNonce });
          } catch {
            // Channel may have closed while tracking.
          }
          // CRITICAL: stop immediately if cleaned up while track() awaited —
          // otherwise statsTimer and window/document listeners leak forever.
          if (cancelled) return;
          logSignaling('presence tracked', { myId });

          // Begin periodic diagnostics + SELF-HEALING discovery once we're on
          // the channel.
          if (!statsTimer) {
            statsTimer = setInterval(() => {
              if (cancelled) return;
              reconcile(); // self-healing discovery (always runs)
              // Diagnostics only — skipped entirely (no getStats cost) unless debugging.
              if (!WEBRTC_DEBUG) return;
              if (peers.size > 0) {
                void logStats();
              } else {
                const keys = Object.keys(channel.presenceState() as Record<string, unknown[]>);
                logWebRTC(`heartbeat — me=${myId} | channel=webrtc:${gameId} | members=[${keys.join(', ')}] (waiting for another peer)`);
              }
            }, 3000);
          }

          // RECOVERY: when the page returns to the foreground or network comes
          // back, make sure the camera is running (ONLY while mesh is enabled),
          // re-announce presence, and reconcile.
          if (!recoveryHandler) {
            recoveryHandler = () => {
              if (cancelled || !enabledRef.current) return;
              if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
              logSignaling('recovery: page visible / online — re-announcing presence + reconciling', { myId });
              void startCamera({ force: true });
              channel.track({ id: myId, at: Date.now(), nonce: sessionNonce }).catch(() => { /* noop */ });
              reconcile();
            };
            document.addEventListener('visibilitychange', recoveryHandler);
            window.addEventListener('online', recoveryHandler);
            window.addEventListener('focus', recoveryHandler);
          }
        }
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.error('[Signaling] channel subscription failed', { status, gameId, myId });
        }
      });
    }

    void setup();

    return () => {
      logWebRTC('mesh effect cleanup', { myId, peerCount: peers.size });
      cancelled = true;
      mediaEpochRef.current += 1;
      if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
      if (recoveryHandler) {
        document.removeEventListener('visibilitychange', recoveryHandler);
        window.removeEventListener('online', recoveryHandler);
        window.removeEventListener('focus', recoveryHandler);
        recoveryHandler = null;
      }
      peers.forEach((entry) => {
        if (entry.recoveryTimer) {
          clearTimeout(entry.recoveryTimer);
          entry.recoveryTimer = null;
        }
        try { entry.pc.close(); } catch { /* noop */ }
      });
      peers.clear();
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
      }
      setLocalStream((prev) => (prev === null ? prev : null));
      setRemoteStreams((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setConnected((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      if (channelRef.current) {
        const ch = channelRef.current;
        channelRef.current = null;
        void ch.untrack().catch(() => { /* noop */ });
        supabase.removeChannel(ch);
      }
    };
  // NOTE: deps are [gameId, myId, enabled] — the mesh/presence channel is tied
  // to our identity and enabled state (solo / kicked / privacy cut tear down
  // everything cleanly), NOT to localStream arrival.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- attachLocalTracks & startCamera are stable per gameId
  }, [gameId, myId, enabled]);

  // -------------------------------------------------------
  // Camera-ready effect: once getUserMedia resolves, push our tracks into any
  // peer connections that were opened before the camera was ready, and apply
  // the current peer-count quality tier to the newly captured video track.
  // -------------------------------------------------------
  useEffect(() => {
    if (!localStream) return;
    peersRef.current.forEach((entry) => { attachLocalTracks(entry); });
    const videoTrack = localStream.getVideoTracks()[0];
    if (videoTrack && peersRef.current.size > 0) {
      const tier = videoTierForPeerCount(peersRef.current.size);
      void videoTrack.applyConstraints({
        width:     { ideal: tier.width },
        height:    { ideal: tier.height },
        frameRate: { ideal: tier.frameRate },
      }).catch(() => { /* non-fatal */ });
    }
  }, [localStream, attachLocalTracks]);

  // -------------------------------------------------------
  // Stop camera/mic tracks when the hook unmounts
  // -------------------------------------------------------
  useEffect(() => {
    return () => {
      mediaEpochRef.current += 1;
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    };
  }, []);

  return {
    localStream,
    remoteStreams,
    connected,
    cameraError,
    startCamera,
    stopCamera,
    micEnabled,
    setMicEnabled,
    collectMeshTelemetry,
  };
}
