#!/usr/bin/env node
/**
 * Persistent Unix-socket `agy --input-format stream-json --output-format stream-json` worker.
 *
 * Keeps one warm embedded `agy` language server + HTTP/2 connection per `(mainConvId, model)`
 * across consecutive PreInvocation / Stop / manual advisor reviews:
 * - Eliminates ~4.5s embedded language-server startup tax per turn (~2x faster).
 * - Eliminates the +123-token `[Notice] server restart` injection on every turn.
 * - Keeps the outbound HTTP/2 connection warm to the same backend replica for strict KV-cache hits.
 * - Serializes concurrent requests on the same slot without race conditions.
 * - Auto-exits cleanly after idle timeout (`--idle-sec`), killing all child `agy` processes.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkerSocketPath } from './config.mjs';
import { classifyAdvisorError, resolveAgyBinary } from './runner.mjs';

const MAX_LIVE_SLOTS = 6;

function parseArgs(argv) {
  let socketPath = resolveWorkerSocketPath();
  let idleSec = 600;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--socket' && argv[i + 1]) {
      socketPath = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--idle-sec' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n >= 10 && n <= 3600) idleSec = Math.trunc(n);
      i += 1;
    }
  }
  return { socketPath, idleSec };
}

const { socketPath, idleSec } = parseArgs(process.argv);
const WORKER_IDLE_MS = idleSec * 1000;
const SLOT_IDLE_MS = Math.max(15_000, Math.floor(WORKER_IDLE_MS * 0.8));

/** @type {Map<string, any>} */
const slots = new Map();
let totalInFlight = 0;
let workerIdleTimer = null;
let shuttingDown = false;
let server = null;

function killChild(child) {
  if (!child || child.killed) return;
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const killTimer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // ignore
    }
  }, 2_000);
  killTimer.unref();
}

function destroySlot(key) {
  const slot = slots.get(key);
  if (!slot) return;
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  slot.alive = false;
  if (slot.child) {
    killChild(slot.child);
    slot.child = null;
  }
  slots.delete(key);
}

function evictOldestIdleSlotIfNeeded() {
  if (slots.size < MAX_LIVE_SLOTS) return;
  let oldestKey = null;
  let oldestAt = Infinity;
  for (const [k, s] of slots.entries()) {
    if (!s.busy && s.lastUsedAt < oldestAt) {
      oldestAt = s.lastUsedAt;
      oldestKey = k;
    }
  }
  if (oldestKey) {
    destroySlot(oldestKey);
  }
}

function resetWorkerIdleTimer() {
  if (workerIdleTimer) clearTimeout(workerIdleTimer);
  workerIdleTimer = setTimeout(() => {
    if (totalInFlight === 0) {
      shutdown(0);
    } else {
      resetWorkerIdleTimer();
    }
  }, WORKER_IDLE_MS);
  workerIdleTimer.unref();
}

function resetSlotIdleTimer(slot) {
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => {
    if (!slot.busy) {
      destroySlot(slot.key);
    }
  }, SLOT_IDLE_MS);
  slot.idleTimer.unref();
}

function spawnSlotChild(slot, { model, cwd, conversationId }) {
  evictOldestIdleSlotIfNeeded();
  const bin = resolveAgyBinary();
  const args = [
    '--model',
    model,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
  ];
  if (typeof conversationId === 'string' && conversationId.trim()) {
    args.push('--conversation', conversationId.trim());
  }

  const child = spawn(bin, args, {
    cwd: cwd || os.tmpdir(),
    env: {
      ...process.env,
      AGY_ADVISOR_ACTIVE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  slot.child = child;
  slot.model = model;
  slot.cwd = cwd || os.tmpdir();
  slot.conversationId = conversationId || '';
  slot.alive = true;
  slot.stdoutBuf = '';
  slot.stderrBuf = '';

  const failActive = (errMsg, forcedOutcome) => {
    const active = slot.activeTurn;
    if (!active) return;
    slot.activeTurn = null;
    clearTimeout(active.timer);
    const outcome = forcedOutcome || classifyAdvisorError(errMsg);
    active.resolve({
      ok: false,
      outcome,
      error: errMsg,
      model: slot.model,
      durationMs: Date.now() - active.startedAt,
      viaWorker: true,
      workerReusedProcess: active.reusedProcess,
    });
  };

  child.stdout.on('data', (chunk) => {
    slot.stdoutBuf += chunk.toString('utf8');
    let nlIdx;
    while ((nlIdx = slot.stdoutBuf.indexOf('\n')) !== -1) {
      const line = slot.stdoutBuf.slice(0, nlIdx).trim();
      slot.stdoutBuf = slot.stdoutBuf.slice(nlIdx + 1);
      if (!line.startsWith('{')) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const active = slot.activeTurn;
      if (!active) continue;
      if (
        ev.event === 'step_update' &&
        ev.step_update?.step_type === 'agent_response' &&
        typeof ev.step_update.text_delta === 'string'
      ) {
        active.textDeltas += ev.step_update.text_delta;
      }
      if (ev.event === 'result' && ev.result) {
        slot.activeTurn = null;
        clearTimeout(active.timer);
        const resultObj = ev.result;
        if (resultObj.conversation_id) {
          slot.conversationId = resultObj.conversation_id;
        }
        if (resultObj.status === 'SUCCESS') {
          const text = (
            typeof resultObj.response === 'string' && resultObj.response.trim()
              ? resultObj.response
              : active.textDeltas
          ).trim();
          if (!text) {
            active.resolve({
              ok: false,
              outcome: 'provider_error',
              error: 'empty response from advisor model',
              model: slot.model,
              durationMs: Date.now() - active.startedAt,
              viaWorker: true,
              workerReusedProcess: active.reusedProcess,
            });
          } else {
            active.resolve({
              ok: true,
              outcome: 'advice',
              text,
              usage: resultObj.usage,
              conversationId: resultObj.conversation_id || slot.conversationId,
              numTurns: resultObj.num_turns,
              model: slot.model,
              durationMs: Date.now() - active.startedAt,
              viaWorker: true,
              workerReusedProcess: active.reusedProcess,
            });
          }
        } else {
          const errMsg = resultObj.error || slot.stderrBuf.trim() || 'advisor returned non-SUCCESS status';
          // Terminate child on failure so next attempt starts cleanly
          slot.alive = false;
          killChild(child);
          slot.child = null;
          active.resolve({
            ok: false,
            outcome: classifyAdvisorError(errMsg),
            error: errMsg,
            model: slot.model,
            durationMs: Date.now() - active.startedAt,
            viaWorker: true,
            workerReusedProcess: active.reusedProcess,
          });
        }
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    slot.stderrBuf += chunk.toString('utf8');
    if (slot.stderrBuf.length > 8192) {
      slot.stderrBuf = slot.stderrBuf.slice(-4096);
    }
  });

  child.on('error', (err) => {
    slot.alive = false;
    if (slot.child === child) slot.child = null;
    failActive(err.message, 'provider_error');
  });

  child.on('close', (code) => {
    slot.alive = false;
    if (slot.child === child) slot.child = null;
    failActive(slot.stderrBuf.trim() || `agy worker child exited with code ${code}`);
  });
}

function runTurnOnSlot(slot, req) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const timeoutSec = Number.isFinite(req.timeoutSec) ? Math.max(10, req.timeoutSec) : 150;
    const wantFresh = req.fresh === true;
    const reqConvId = typeof req.conversationId === 'string' ? req.conversationId.trim() : '';

    const canReuseLiveChild =
      !wantFresh &&
      slot.alive &&
      slot.child &&
      slot.child.exitCode === null &&
      slot.child.stdin &&
      !slot.child.stdin.destroyed &&
      slot.model === req.model &&
      (!reqConvId || slot.conversationId === reqConvId);

    if (!canReuseLiveChild) {
      if (slot.child) {
        killChild(slot.child);
        slot.child = null;
        slot.alive = false;
      }
      spawnSlotChild(slot, {
        model: req.model,
        cwd: req.cwd || os.tmpdir(),
        conversationId: wantFresh ? '' : reqConvId,
      });
    }

    slot.stderrBuf = '';
    const activeTurn = {
      startedAt,
      reusedProcess: canReuseLiveChild,
      textDeltas: '',
      resolve,
      timer: null,
    };

    activeTurn.timer = setTimeout(() => {
      if (slot.activeTurn !== activeTurn) return;
      slot.activeTurn = null;
      slot.alive = false;
      if (slot.child) {
        killChild(slot.child);
        slot.child = null;
      }
      resolve({
        ok: false,
        outcome: 'timed_out',
        error: `timed out after ${timeoutSec}s`,
        model: req.model,
        durationMs: Date.now() - startedAt,
        viaWorker: true,
        workerReusedProcess: canReuseLiveChild,
      });
    }, (timeoutSec + 5) * 1000);

    slot.activeTurn = activeTurn;
    const ndjson = `${JSON.stringify({ event: 'user', message: { role: 'user', content: req.prompt } })}\n`;
    try {
      slot.child.stdin.write(ndjson, 'utf8');
    } catch (err) {
      slot.activeTurn = null;
      clearTimeout(activeTurn.timer);
      slot.alive = false;
      if (slot.child) {
        killChild(slot.child);
        slot.child = null;
      }
      resolve({
        ok: false,
        outcome: 'provider_error',
        error: err instanceof Error ? err.message : String(err),
        model: req.model,
        durationMs: Date.now() - startedAt,
        viaWorker: true,
        workerReusedProcess: canReuseLiveChild,
      });
    }
  });
}

async function handleCallRequest(req) {
  const key = String(req.key || `${req.conversationId || 'default'}::${req.model || 'default'}`);
  let slot = slots.get(key);
  if (!slot) {
    slot = {
      key,
      model: req.model,
      cwd: req.cwd || os.tmpdir(),
      conversationId: '',
      child: null,
      alive: false,
      busy: false,
      activeTurn: null,
      stdoutBuf: '',
      stderrBuf: '',
      idleTimer: null,
      lastUsedAt: Date.now(),
      queue: Promise.resolve(),
    };
    slots.set(key, slot);
  }

  const run = async () => {
    totalInFlight += 1;
    slot.busy = true;
    slot.lastUsedAt = Date.now();
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    resetWorkerIdleTimer();
    try {
      return await runTurnOnSlot(slot, req);
    } finally {
      slot.busy = false;
      slot.lastUsedAt = Date.now();
      totalInFlight = Math.max(0, totalInFlight - 1);
      if (slot.alive && slots.has(key)) {
        resetSlotIdleTimer(slot);
      } else {
        destroySlot(key);
      }
      resetWorkerIdleTimer();
    }
  };

  const chained = slot.queue.then(run, run);
  slot.queue = chained.catch(() => {});
  return chained;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (workerIdleTimer) clearTimeout(workerIdleTimer);
  for (const key of [...slots.keys()]) {
    destroySlot(key);
  }
  try {
    server?.close();
  } catch {
    // ignore
  }
  try {
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
  } catch {
    // ignore
  }
  process.exit(code);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

function checkExistingWorker() {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) {
      resolve(false);
      return;
    }
    const probe = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      probe.destroy();
      resolve(false);
    }, 250);
    probe.once('connect', () => {
      clearTimeout(timer);
      probe.end();
      resolve(true);
    });
    probe.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function main() {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const alreadyAlive = await checkExistingWorker();
  if (alreadyAlive) {
    process.exit(0);
  }
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // ignore
  }

  server = net.createServer((conn) => {
    let buf = '';
    const send = (obj) => {
      if (!conn.destroyed) {
        try {
          conn.write(`${JSON.stringify(obj)}\n`);
        } catch {
          // ignore broken pipe
        }
      }
    };

    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nlIdx).trim();
        buf = buf.slice(nlIdx + 1);
        if (!line) continue;
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        const id = req.id;
        if (req.type === 'ping') {
          resetWorkerIdleTimer();
          send({ id, ok: true, pid: process.pid, activeSlots: slots.size, inFlight: totalInFlight });
        } else if (req.type === 'evict') {
          if (req.key) destroySlot(String(req.key));
          send({ id, ok: true });
        } else if (req.type === 'shutdown') {
          send({ id, ok: true });
          setTimeout(() => shutdown(0), 20);
        } else if (req.type === 'call') {
          handleCallRequest(req)
            .then((result) => send({ id, result }))
            .catch((err) =>
              send({
                id,
                result: {
                  ok: false,
                  outcome: 'provider_error',
                  error: err instanceof Error ? err.message : String(err),
                  model: req.model,
                  durationMs: 0,
                  viaWorker: true,
                },
              }),
            );
        } else {
          send({ id, ok: false, error: `unknown request type: ${req.type}` });
        }
      }
    });
  });

  server.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') {
      // Another worker won the startup race
      process.exit(0);
    }
    process.stderr.write(`[agy-advisor worker] ${err?.message || err}\n`);
    process.exit(1);
  });

  server.listen(socketPath, () => {
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      // ignore
    }
    resetWorkerIdleTimer();
  });
}

main().catch((err) => {
  process.stderr.write(`[agy-advisor worker] ${err?.stack || err}\n`);
  process.exit(1);
});
