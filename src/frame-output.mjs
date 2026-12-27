// Frame output pipeline: C worker, screencast, dirty-rect classification,
// fixed/ACK state machine, ACK timeouts and output statistics.
//
// All coupled output state lives inside one factory closure. panel.mjs only
// supplies callbacks for CDP, ESP transport and lifecycle events.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const HEADER_SIZE = 27;
const INTERRUPT_HEADER_SIZE = 16;
const FLAG_KEYFRAME = 1;
export const MAX_INTERRUPT_PAYLOAD = 4096;
export const INTERRUPT_PROJECT = 1;
export const INTERRUPT_USER = 2;

export function isSmallRectFrame(w, h, canvasW, canvasH, flags, ratio) {
  if (flags & 1) return false; // full/keyframe
  if (!canvasW || !canvasH) return false;
  return w * h <= canvasW * canvasH * ratio;
}

export function buildFrame({ seq, keyframe, rect, ts, sealed }) {
  const head = Buffer.alloc(HEADER_SIZE);
  head.write('PNL1', 0, 'ascii');
  head[4] = 1; // version
  head[5] = keyframe ? FLAG_KEYFRAME : 0;
  head[6] = 1; // JPEG
  head.writeUInt16LE(rect.x, 7);
  head.writeUInt16LE(rect.y, 9);
  head.writeUInt16LE(rect.w, 11);
  head.writeUInt16LE(rect.h, 13);
  head.writeUInt32LE(seq >>> 0, 15);
  head.writeUInt32LE(ts >>> 0, 19);
  head.writeUInt32LE(sealed.length >>> 0, 23);
  return Buffer.concat([head, sealed]);
}

export function buildInterrupt({ seq, ts, sealed, kind = INTERRUPT_PROJECT }) {
  const head = Buffer.alloc(INTERRUPT_HEADER_SIZE);
  head.write('INT1', 0, 'ascii');
  head[4] = 1; // version
  head[5] = kind === INTERRUPT_USER ? INTERRUPT_USER : INTERRUPT_PROJECT;
  head[6] = 1; // JSON
  head[7] = 0;
  head.writeUInt32LE(seq >>> 0, 8);
  head.writeUInt32LE(ts >>> 0, 12);
  return Buffer.concat([head, sealed]);
}

export function createFrameOutput({
  root, config, stats, getViewport, hasClient, sendBinary, sendCdp,
  sendInterrupt, setViewportSize, onFrame,
}) {
  if (!root || !config || !stats) throw new Error('frame output requires root, config and stats');
  if (typeof sendCdp !== 'function' || typeof sendBinary !== 'function') {
    throw new Error('frame output requires sendCdp and sendBinary callbacks');
  }

  let fixedMode = false; // fixed output is opt-in via API only
  let seq = 0;
  let frameTokens = 1;
  let tokenAt = Date.now();
  let streamGeneration = 0;
  let closed = false;
  let streaming = false;
  let outputEnabled = false;
  let smallSinceBig = 0;
  let forceKeyframe = false;
  let inFlight = []; // [{ sessionId, seq, timer }]
  let lookahead = null; // { result, sessionId } computed while window is full
  const ackWindow = Math.max(1, Math.floor(Number(config.ack_window) || 1));
  const tokenBucketMax = Math.max(1, Number(config.token_bucket_max) || 2);
  const smallRectRatio = Math.max(0.01, Math.min(0.6, Number(config.small_rect_ratio) || 0.25));
  const bigFrameEvery = Math.max(0, Math.floor(Number(config.big_frame_every) || 0));
  const ackTimeoutFailCount = Math.max(1, Math.floor(Number(config.ack_timeout_fail_count) || 2));
  const ackTimeoutMinMs = Math.max(0, Number(config.ack_timeout_min_ms) || 100);
  const fixedFpsAbsoluteMax = Math.max(1, Math.floor(Number(config.fixed_fps_abs_max) || 120));
  let fixedTargetFps = 0;
  let fixedBlocked = false;
  let ackTimeoutStreak = 0;
  let worker = null;
  let workerBuf = Buffer.alloc(0);
  let workerPending = null;
  let computeChain = Promise.resolve();

  function cWorkerCandidates() {
    return [
      path.join(root, 'panel_worker.exe'),
      path.join(root, 'worker', 'panel_worker.exe'),
    ];
  }

  function findCWorker() {
    return cWorkerCandidates().find((file) => existsSync(file)) || '';
  }

  function startWorker() {
    if (worker) return;
    closed = false;
    const cexe = findCWorker() || cWorkerCandidates()[0];
    const args = [
      '--quality', String(config.quality),
      '--keyframe-ms', String(config.keyframe_ms),
      '--dirty-threshold', String(config.dirty_threshold),
      '--full-ratio', String(config.full_rect_ratio),
    ];
    if (!existsSync(cexe)) throw new Error(`C worker not available: ${cexe}`);
    console.log('compute: c');
    workerBuf = Buffer.alloc(0);
    workerPending = null;
    worker = spawn(cexe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const proc = worker;
    proc.stdout.on('data', (chunk) => {
      workerBuf = workerBuf.length ? Buffer.concat([workerBuf, chunk]) : chunk;
      while (workerPending && workerBuf.length >= 17) {
        const jpegLen = workerBuf.readUInt32LE(13);
        if (workerBuf.length < 17 + jpegLen) break;
        const result = {
          x: workerBuf.readUInt16LE(0), y: workerBuf.readUInt16LE(2),
          w: workerBuf.readUInt16LE(4), h: workerBuf.readUInt16LE(6),
          canvasW: workerBuf.readUInt16LE(8), canvasH: workerBuf.readUInt16LE(10),
          flags: workerBuf[12],
          jpeg: workerBuf.subarray(17, 17 + jpegLen),
        };
        workerBuf = workerBuf.subarray(17 + jpegLen);
        const pending = workerPending;
        workerPending = null;
        pending.resolve(result);
      }
    });
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) console.error(`worker: ${text}`);
    });
    proc.stdin.on('error', (err) => {
      if (workerPending) {
        workerPending.reject(err);
        workerPending = null;
      }
    });
    proc.on('error', (err) => {
      if (workerPending) {
        workerPending.reject(err);
        workerPending = null;
      }
      if (worker === proc) worker = null;
      console.error(`panel: frame worker error: ${err.message}`);
    });
    proc.on('exit', (code) => {
      if (workerPending) {
        workerPending.reject(new Error(`frame worker exited (${code})`));
        workerPending = null;
      }
      if (worker === proc) worker = null;
      if (!closed) console.error(`panel: frame worker exited (${code})`);
    });
  }

  function processFrame(png, force) {
    const run = () => new Promise((resolve, reject) => {
      if (!worker || worker.killed) { reject(new Error('frame worker unavailable')); return; }
      const head = Buffer.alloc(5);
      head.writeUInt32LE(png.length, 0);
      head[4] = force ? 1 : 0;
      workerPending = { resolve, reject };
      worker.stdin.write(Buffer.concat([head, png]));
    });
    const task = computeChain.then(run, run);
    computeChain = task.catch(() => {});
    return task;
  }

  function startStream() {
    if (!outputEnabled) return;
    if (streaming) return;
    sendCdp('Page.enable');
    // No Emulation override: the launch viewport is the frame-size authority.
    sendCdp('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    streaming = true;
    streamGeneration += 1;
    forceKeyframe = true;
  }

  function stopStream() {
    if (!streaming) return;
    sendCdp('Page.stopScreencast');
    streaming = false;
    streamGeneration += 1;
  }

  function fixedRange() {
    const min = Math.max(1, Math.floor(Number(config.fixed_fps_min) || 1));
    const max = Math.min(fixedFpsAbsoluteMax, Math.floor(Number(config.fixed_fps_max) || 60));
    return { min, max: Math.max(min, max) };
  }

  function resetAckTimeoutStreak() {
    ackTimeoutStreak = 0;
    stats.ack_timeout_streak = 0;
  }

  function codedError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  function setMode(raw) {
    const mode = String(raw?.mode || 'ack').toLowerCase();
    if (mode === 'ack') {
      fixedMode = false;
      fixedTargetFps = 0;
      fixedBlocked = false;
      smallSinceBig = 0;
      resetAckTimeoutStreak();
      return { mode: 'ack', enabled: outputEnabled };
    }
    if (mode === 'fixed') {
      const fps = Number(raw?.fps);
      const { min, max } = fixedRange();
      if (!Number.isInteger(fps) || fps < min || fps > max) {
        throw codedError('bad_params', `fps must be an integer in ${min}..${max}`);
      }
      fixedMode = true;
      fixedTargetFps = fps;
      fixedBlocked = false;
      smallSinceBig = 0;
      resetAckTimeoutStreak();
      return { mode: 'fixed', fps, enabled: outputEnabled };
    }
    throw codedError('bad_params', 'mode must be ack or fixed');
  }

  function setEnabled(raw) {
    const enabled = raw?.enabled;
    if (typeof enabled !== 'boolean') {
      throw codedError('bad_params', 'enabled must be true or false');
    }
    if (enabled) {
      if (fixedMode && fixedTargetFps <= 0) {
        throw codedError('fixed_fps_required', 'select fixed mode with fps first');
      }
      outputEnabled = true;
      forceKeyframe = true;
      smallSinceBig = 0;
      resetAckTimeoutStreak();
      if (!streaming) startStream();
    } else {
      outputEnabled = false;
      fixedBlocked = false;
      forceKeyframe = false;
      resetAckTimeoutStreak();
      clearInFlight();
      stopStream();
    }
    return {
      enabled: outputEnabled,
      mode: fixedMode ? 'fixed' : 'ack',
      fps: fixedMode ? fixedTargetFps : undefined,
      streaming,
    };
  }

  function requestKeyframe() {
    if (!outputEnabled) throw codedError('output_disabled', 'enable image output before requesting a keyframe');
    forceKeyframe = true;
    return { keyframe: 'queued' };
  }

  function markKeyframe() {
    forceKeyframe = true;
  }

  function sendFrame(rect, jpegBytes, keyframe, canvasW, canvasH) {
    const v = getViewport ? getViewport() : { width: 0, height: 0 };
    const width = canvasW === undefined ? v.width : canvasW;
    const height = canvasH === undefined ? v.height : canvasH;
    const outSeq = ++seq;
    const packet = buildFrame({
      seq: outSeq, keyframe, rect, ts: Date.now() & 0xffffffff, sealed: jpegBytes,
    });
    if (!hasClient || hasClient()) sendBinary(packet);
    const info = {
      seq: outSeq, width, height,
      rect: { ...rect }, keyframe: Boolean(keyframe), at: Date.now(),
    };
    if (onFrame) onFrame(info);
    stats.out_frames += 1;
    return outSeq;
  }

  function ackSession(sessionId) {
    if (sessionId !== undefined && sessionId !== null) {
      sendCdp('Page.screencastFrameAck', { sessionId });
    }
  }

  function clearInFlight() {
    for (const item of inFlight) if (item.timer) clearTimeout(item.timer);
    inFlight = [];
    lookahead = null;
  }

  function failOutput(reason, outSeq) {
    if (!outputEnabled && !streaming) return;
    outputEnabled = false;
    fixedBlocked = false;
    forceKeyframe = false;
    resetAckTimeoutStreak();
    stopStream();
    clearInFlight();
    console.error(`panel: output disabled: ${reason}`);
    if (sendInterrupt) sendInterrupt(INTERRUPT_PROJECT, 'output_error', { reason, seq: outSeq });
  }

  function sendProcessed(result, sessionId) {
    const rect = { x: result.x, y: result.y, w: result.w, h: result.h };
    const outSeq = sendFrame(rect, Buffer.from(result.jpeg), Boolean(result.flags & 1),
      result.canvasW, result.canvasH);
    const item = {
      sessionId, seq: outSeq, sentAt: Date.now(), timer: null,
      heartbeat: Boolean(result.flags & 1),
    };
    item.timer = setTimeout(() => {
      stats.ack_timeouts += 1;
      ackTimeoutStreak += 1;
      stats.ack_timeout_streak = ackTimeoutStreak;
      if (item.heartbeat) {
        failOutput(`heartbeat ACK timeout seq=${outSeq}`, outSeq);
        return;
      }
      if (ackTimeoutStreak >= ackTimeoutFailCount) {
        failOutput(`dirty ACK timeout streak=${ackTimeoutStreak} seq=${outSeq}`, outSeq);
        return;
      }
      removeInFlight(outSeq);
    }, Math.max(ackTimeoutMinMs, Number(config.ack_timeout_ms) || 30000));
    inFlight.push(item);
    // ACK Chrome now, before the ESP ACK: Chrome can produce the next frame
    // while the ESP window is still filling.
    ackSession(sessionId);
  }

  function pumpLookahead() {
    if (!lookahead || inFlight.length >= ackWindow) return;
    const next = lookahead;
    lookahead = null;
    sendProcessed(next.result, next.sessionId);
  }

  function removeInFlight(outSeq) {
    const i = inFlight.findIndex((x) => x.seq === outSeq);
    if (i < 0) return false;
    const [item] = inFlight.splice(i, 1);
    if (item.timer) clearTimeout(item.timer);
    pumpLookahead();
    if (fixedMode && inFlight.length === 0 && !lookahead) fixedBlocked = false;
    return true;
  }

  // Client ACK is part of frame processing, not CDP message routing.
  function onFrameAck(seqValue, msg = {}) {
    stats.frame_acks += 1;
    resetAckTimeoutStreak();
    const item = inFlight.find((x) => x.seq === seqValue);
    if (item) {
      const rtt = Math.max(0, Date.now() - item.sentAt);
      stats.ack_rtt_ms = rtt;
      stats.ack_rtt_sum += rtt;
      stats.ack_rtt_count += 1;
      stats.ack_rtt_avg_ms = Math.round(stats.ack_rtt_sum / stats.ack_rtt_count);
      stats.ack_rtt_max_ms = Math.max(stats.ack_rtt_max_ms, rtt);
      stats.ack_rtt_min_ms = stats.ack_rtt_min_ms === 0 ? rtt : Math.min(stats.ack_rtt_min_ms, rtt);
      const procUs = Number(msg.proc_us);
      const ackUs = Number(msg.ack_us);
      if (Number.isFinite(procUs) && procUs >= 0) {
        stats.esp_proc_sum += procUs / 1000;
        stats.esp_proc_count += 1;
        stats.esp_proc_avg_ms = Math.round(stats.esp_proc_sum / stats.esp_proc_count);
      }
      if (Number.isFinite(ackUs) && ackUs >= 0) {
        stats.esp_ack_sum += ackUs / 1000;
        stats.esp_ack_count += 1;
        stats.esp_ack_avg_ms = Math.round(stats.esp_ack_sum / stats.esp_ack_count);
        const net = Math.max(0, rtt - ackUs / 1000);
        stats.esp_net_sum += net;
        stats.esp_net_count += 1;
        stats.esp_net_avg_ms = Math.round(stats.esp_net_sum / stats.esp_net_count);
      }
      if (stats.ack_rtt_count % 30 === 0) {
        console.log(`rtt ack=${rtt}ms avg=${stats.ack_rtt_avg_ms}ms proc=${stats.esp_proc_avg_ms}ms net=${stats.esp_net_avg_ms}ms`);
      }
    }
    removeInFlight(seqValue);
  }

  function isSmallFrame(result) {
    const v = getViewport ? getViewport() : { width: 0, height: 0 };
    return isSmallRectFrame(result.w, result.h, result.canvasW || v.width,
      result.canvasH || v.height, result.flags, smallRectRatio);
  }

  async function onScreencast(base64, sessionId) {
    if (closed) return;
    stats.in_frames += 1;
    if (!hasClient || !hasClient()) {
      ackSession(sessionId);
      return;
    }
    const fixedActive = fixedMode && fixedTargetFps > 0 && !fixedBlocked;
    if (!fixedActive) {
      if (inFlight.length < ackWindow) pumpLookahead();
      if (inFlight.length >= ackWindow && lookahead) {
        // Chrome should not produce a third frame here; ACK it to avoid a stall.
        stats.window_skip += 1;
        ackSession(sessionId);
        return;
      }
    }
    const now = Date.now();
    const fps = Math.max(1, fixedActive ? fixedTargetFps : config.fps);
    frameTokens = Math.min(tokenBucketMax, frameTokens + (now - tokenAt) / 1000 * fps);
    tokenAt = now;
    if (frameTokens < 1) {
      stats.throttled += 1;
      ackSession(sessionId);
      return;
    }
    frameTokens -= 1;
    const png = Buffer.from(base64, 'base64');
    const generation = streamGeneration;
    const force = forceKeyframe;
    forceKeyframe = false;
    let result;
    try {
      result = await processFrame(png, force);
    } catch (err) {
      if (closed || generation !== streamGeneration || !outputEnabled || !streaming) return;
      stats.dropped += 1;
      ackSession(sessionId);
      console.error(`panel: compute frame failed: ${err.message}`);
      return;
    }
    // The client can disconnect, output can be disabled, or the stream can be
    // restarted while the worker is busy. Never deliver that stale frame.
    if (closed || generation !== streamGeneration || !outputEnabled || !streaming) return;
    if (hasClient && !hasClient()) {
      ackSession(sessionId);
      return;
    }
    if (result.canvasW > 0 && result.canvasH > 0 && setViewportSize) {
      setViewportSize(result.canvasW, result.canvasH);
    }
    if (result.flags & 2) {
      stats.no_change += 1;
      ackSession(sessionId);
      return;
    }
    const useFixed = fixedMode && fixedTargetFps > 0 && !fixedBlocked && isSmallFrame(result);
    if (fixedMode && fixedTargetFps > 0 && !useFixed) {
      fixedBlocked = true;
      if (result.flags & 1) stats.fixed_full_ack += 1;
      else stats.fixed_large_ack += 1;
    } else if (useFixed) {
      stats.fixed_small += 1;
      smallSinceBig += 1;
      if (bigFrameEvery > 0 && smallSinceBig >= bigFrameEvery) {
        // The next PNL1 frame must be a full frame and will take the ACK path.
        forceKeyframe = true;
        smallSinceBig = 0;
      }
    }
    if (result.flags & 1) smallSinceBig = 0;
    if (!useFixed && inFlight.length >= ackWindow) {
      // Compute ahead while the ACK window is full.
      lookahead = { result, sessionId };
      return;
    }
    sendProcessed(result, sessionId);
  }

  function snapshot() {
    return {
      fixed_mode: fixedMode,
      fixed_target_fps: fixedTargetFps,
      fixed_blocked: fixedBlocked,
      small_rect_ratio: smallRectRatio,
      big_frame_every: bigFrameEvery,
      small_since_big: smallSinceBig,
      ack_timeout_fail_count: ackTimeoutFailCount,
      image_enabled: outputEnabled,
      image_mode: outputEnabled ? (fixedMode ? 'fixed' : 'ack') : 'off',
      streaming,
      in_flight: inFlight.length,
      seq,
    };
  }

  return {
    start: startWorker,
    close() {
      closed = true;
      outputEnabled = false;
      fixedBlocked = false;
      forceKeyframe = false;
      if (streaming) streamGeneration += 1;
      streaming = false;
      clearInFlight();
      const proc = worker;
      worker = null;
      if (proc) {
        try { proc.kill(); } catch { /* ignore */ }
      }
    },
    setMode,
    setEnabled,
    requestKeyframe,
    markKeyframe,
    onScreencast,
    onFrameAck,
    snapshot,
    restartStream() {
      stopStream();
      startStream();
    },
    stopForClient() {
      clearInFlight();
      stopStream();
    },
    dropInFlight: clearInFlight,
  };
}
