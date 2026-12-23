/**
 * Client for the persistent Unix-socket `agy` stream-json advisor worker (`lib/worker.mjs`).
 * Auto-spawns the worker on demand and transparently returns `null` if unavailable so callers
 * seamlessly fall back to direct `runSingleAgyCall`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkerSocketPath } from './config.mjs';

const WORKER_SCRIPT = path.join(path.dirname(new URL(import.meta.url).pathname), 'worker.mjs');

function connectOnce(socketPath, timeoutMs = 400) {
  return new Promise((resolve) => {
    const conn = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      conn.destroy();
      resolve(null);
    }, timeoutMs);
    conn.once('connect', () => {
      clearTimeout(timer);
      resolve(conn);
    });
    conn.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureWorkerConnection(socketPath, idleSec = 600) {
  let conn = await connectOnce(socketPath, 300);
  if (conn) return conn;

  // Spawn worker detached
  try {
    const child = spawn(
      process.execPath,
      [WORKER_SCRIPT, '--socket', socketPath, '--idle-sec', String(idleSec)],
      {
        cwd: os.tmpdir(),
        env: { ...process.env, AGY_ADVISOR_ACTIVE: '1' },
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
  } catch {
    return null;
  }

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    await sleep(60);
    conn = await connectOnce(socketPath, 250);
    if (conn) return conn;
  }
  return null;
}

function rpcOnConnection(conn, payload, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        conn.end();
      } catch {
        // ignore
      }
      resolve(val);
    };

    const timer = setTimeout(() => {
      conn.destroy();
      finish(null);
    }, timeoutMs);

    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nlIdx).trim();
        buf = buf.slice(nlIdx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === payload.id) {
            finish(msg);
            return;
          }
        } catch {
          // ignore
        }
      }
    });
    conn.on('error', () => finish(null));
    conn.on('close', () => finish(null));

    try {
      conn.write(`${JSON.stringify(payload)}\n`);
    } catch {
      finish(null);
    }
  });
}

export async function callViaPersistentWorker({
  key,
  model,
  prompt,
  timeoutSec = 150,
  cwd,
  conversationId,
  fresh = false,
  socketPath = resolveWorkerSocketPath(),
  workerIdleSec = 600,
}) {
  const conn = await ensureWorkerConnection(socketPath, workerIdleSec);
  if (!conn) return null;

  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const resp = await rpcOnConnection(
    conn,
    {
      id,
      type: 'call',
      key,
      model,
      prompt,
      timeoutSec,
      cwd: cwd || os.tmpdir(),
      conversationId: conversationId || '',
      fresh: fresh === true,
    },
    (timeoutSec + 15) * 1000,
  );
  if (!resp || !resp.result) return null;
  return resp.result;
}

export async function evictWorkerSlot(key, socketPath = resolveWorkerSocketPath()) {
  if (!key || !fs.existsSync(socketPath)) return;
  const conn = await connectOnce(socketPath, 250);
  if (!conn) return;
  const id = `ev-${Date.now()}`;
  await rpcOnConnection(conn, { id, type: 'evict', key }, 600);
}

export async function shutdownPersistentWorker(socketPath = resolveWorkerSocketPath()) {
  if (!fs.existsSync(socketPath)) return;
  const conn = await connectOnce(socketPath, 250);
  if (!conn) return;
  const id = `sd-${Date.now()}`;
  await rpcOnConnection(conn, { id, type: 'shutdown' }, 1_000);
}
