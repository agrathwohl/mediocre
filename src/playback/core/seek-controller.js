/**
 * Playback Seek Controller Module
 *
 * Handles raw-terminal arrow-key input parsing, seek clamping/coalescing,
 * and mpv Unix-domain socket JSON IPC for instant audio seeking.
 *
 * Controls:
 * - Left / Right arrow: -5s / +5s
 * - Down / Up arrow:    -20s / +20s
 * - q / Q / Ctrl+C:     quit playback
 *
 * @module playback/core/seek-controller
 */

import net from 'net';
import fs from 'fs';

export const SEEK_STEP_SMALL = 5;
export const SEEK_STEP_LARGE = 20;

const ARROW_DELTAS = Object.freeze({
  C: SEEK_STEP_SMALL,   // Right arrow (+5s)
  D: -SEEK_STEP_SMALL,  // Left arrow  (-5s)
  A: SEEK_STEP_LARGE,   // Up arrow    (+20s)
  B: -SEEK_STEP_LARGE,  // Down arrow  (-20s)
});

/**
 * Clamp a target seek timestamp into [0, maxTime].
 * Leaves a tiny tail margin (0.1s) before duration so seeking forward near the
 * end does not accidentally terminate playback early.
 *
 * @param {number} targetTime - Desired target position in seconds
 * @param {number} duration - Total media duration in seconds
 * @returns {number} Clamped target position in seconds
 */
export function clampSeekTime(targetTime, duration) {
  if (!Number.isFinite(targetTime)) return 0;
  if (Number.isFinite(duration) && duration > 0) {
    const maxTarget = duration > 0.1 ? duration - 0.1 : 0;
    return Math.max(0, Math.min(maxTarget, targetTime));
  }
  return Math.max(0, targetTime);
}

/**
 * Stateful terminal key parser handling CSI (`\x1b[A`..`D`), SS3 (`\x1bOA`..`D`),
 * split escape chunks, unknown escape sequences, `q`/`Q`, and `Ctrl+C`.
 *
 * @returns {{ feed(chunk: Buffer|string): Array<{type: 'seek', delta: number}|{type: 'quit'}>, reset(): void }}
 */
export function createKeyParser() {
  let pending = '';

  return {
    feed(chunk) {
      const str = pending + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || ''));
      pending = '';
      const events = [];
      let i = 0;

      while (i < str.length) {
        const ch = str[i];

        if (ch === '\x03' || ch === 'q' || ch === 'Q') {
          events.push({ type: 'quit' });
          i++;
          continue;
        }

        if (ch === '\x1b') {
          if (i + 1 >= str.length) {
            pending = str.slice(i);
            break;
          }
          const next = str[i + 1];

          // Application cursor mode (SS3): \x1bO[A-D]
          if (next === 'O') {
            if (i + 2 >= str.length) {
              pending = str.slice(i);
              break;
            }
            const code = str[i + 2];
            if (code in ARROW_DELTAS) {
              events.push({ type: 'seek', delta: ARROW_DELTAS[code] });
            }
            i += 3;
            continue;
          }

          // Standard CSI sequence: \x1b[...<final 0x40..0x7E>
          if (next === '[') {
            let j = i + 2;
            while (j < str.length) {
              const c = str.charCodeAt(j);
              if (c >= 0x40 && c <= 0x7e) break;
              j++;
            }
            if (j >= str.length) {
              // Incomplete CSI sequence (guard against runaway garbage)
              if (str.length - i <= 16) {
                pending = str.slice(i);
              }
              break;
            }
            // Only map plain unmodified arrows (\x1b[A..D)
            if (j === i + 2) {
              const code = str[j];
              if (code in ARROW_DELTAS) {
                events.push({ type: 'seek', delta: ARROW_DELTAS[code] });
              }
            }
            i = j + 1;
            continue;
          }

          // Standalone ESC followed by another byte: drop ESC, continue parsing next byte
          i++;
          continue;
        }

        i++;
      }

      return events;
    },

    reset() {
      pending = '';
    },
  };
}

/**
 * Coalesce a batch of parsed key events into a single quit flag and summed seek delta.
 *
 * @param {Array<{type: string, delta?: number}>} events
 * @returns {{ quit: boolean, seekDelta: number }}
 */
export function coalesceInputEvents(events) {
  let quit = false;
  let seekDelta = 0;
  for (const ev of events || []) {
    if (ev.type === 'quit') {
      quit = true;
    } else if (ev.type === 'seek' && Number.isFinite(ev.delta)) {
      seekDelta += ev.delta;
    }
  }
  return { quit, seekDelta };
}

/**
 * Create a resilient JSON IPC client for an mpv `--input-ipc-server` Unix socket.
 * Never throws or emits unhandled errors if mpv exits or disconnects.
 *
 * @param {string} socketPath - Path to the Unix domain socket
 * @param {Object} [options={}]
 * @param {number} [options.retryIntervalMs=40] - Retry delay while waiting for mpv to create socket
 * @param {number} [options.maxRetries=75] - Maximum connection attempts (~3s default)
 * @returns {{ seek(seconds: number): void, getTimePos(timeoutMs?: number): Promise<number|null>, close(): void }}
 */
export function createMpvIpcClient(socketPath, options = {}) {
  const retryIntervalMs = options.retryIntervalMs ?? 40;
  const maxRetries = options.maxRetries ?? 75;

  let socket = null;
  let connected = false;
  let closed = false;
  let retries = 0;
  let retryTimer = null;
  let readBuffer = '';
  let nextReqId = 1;
  let queuedSeek = null;
  const pendingRequests = new Map();

  const clearPendingRequests = () => {
    for (const { resolve, timer } of pendingRequests.values()) {
      clearTimeout(timer);
      resolve(null);
    }
    pendingRequests.clear();
  };

  const writeRaw = (payload) => {
    if (!connected || !socket || socket.destroyed) return false;
    try {
      socket.write(JSON.stringify(payload) + '\n');
      return true;
    } catch {
      return false;
    }
  };

  const handleData = (chunk) => {
    readBuffer += chunk.toString('utf8');
    let nl;
    while ((nl = readBuffer.indexOf('\n')) !== -1) {
      const line = readBuffer.slice(0, nl).trim();
      readBuffer = readBuffer.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.request_id && pendingRequests.has(msg.request_id)) {
          const entry = pendingRequests.get(msg.request_id);
          pendingRequests.delete(msg.request_id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      } catch {
        // Ignore malformed IPC lines
      }
    }
  };

  const scheduleReconnect = () => {
    if (closed || retries >= maxRetries) return;
    retries++;
    retryTimer = setTimeout(tryConnect, retryIntervalMs);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  };

  const tryConnect = () => {
    retryTimer = null;
    if (closed) return;

    if (!fs.existsSync(socketPath)) {
      scheduleReconnect();
      return;
    }

    const conn = net.createConnection(socketPath);
    socket = conn;

    conn.on('connect', () => {
      if (closed) {
        conn.destroy();
        return;
      }
      connected = true;
      if (queuedSeek !== null) {
        const target = queuedSeek;
        queuedSeek = null;
        writeRaw({ command: ['seek', target, 'absolute+exact'] });
      }
    });

    conn.on('data', handleData);

    conn.on('error', () => {
      connected = false;
      conn.destroy();
      if (!closed) scheduleReconnect();
    });

    conn.on('close', () => {
      connected = false;
      clearPendingRequests();
    });
  };

  tryConnect();

  return {
    seek(targetSeconds) {
      if (closed || !Number.isFinite(targetSeconds)) return;
      const clamped = Math.max(0, targetSeconds);
      if (!writeRaw({ command: ['seek', clamped, 'absolute+exact'] })) {
        queuedSeek = clamped;
      }
    },

    getTimePos(timeoutMs = 200) {
      if (closed || !connected) return Promise.resolve(null);
      return new Promise((resolve) => {
        const id = nextReqId++;
        const timer = setTimeout(() => {
          pendingRequests.delete(id);
          resolve(null);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        pendingRequests.set(id, {
          timer,
          resolve: (msg) => {
            if (msg && msg.error === 'success' && typeof msg.data === 'number' && Number.isFinite(msg.data)) {
              resolve(msg.data);
            } else {
              resolve(null);
            }
          },
        });

        if (!writeRaw({ command: ['get_property', 'time-pos'], request_id: id })) {
          clearTimeout(timer);
          pendingRequests.delete(id);
          resolve(null);
        }
      });
    },

    close() {
      if (closed) return;
      closed = true;
      connected = false;
      queuedSeek = null;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      clearPendingRequests();
      if (socket && !socket.destroyed) {
        try { socket.destroy(); } catch {}
      }
      socket = null;
      try { fs.unlinkSync(socketPath); } catch {}
    },
  };
}

export default {
  SEEK_STEP_SMALL,
  SEEK_STEP_LARGE,
  clampSeekTime,
  createKeyParser,
  coalesceInputEvents,
  createMpvIpcClient,
};
