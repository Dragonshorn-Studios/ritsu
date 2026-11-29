// Impersonates a browser to exercise the native messaging bridge end to end.
//
// Chrome starts the native messaging host as `ritsu.exe chrome-extension://<id>/`
// and talks length-prefixed JSON over stdin/stdout. This script does the same
// against a running Ritsu, sending a real download through the pipe and
// following its progress events.
//
//   node scripts/nmh-smoke.mjs [--exe target/debug/ritsu.exe] [--url <youtube link>]
//
// The app must already be running, with a music folder configured.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const ids = JSON.parse(readFileSync(resolve(root, 'packages/protocol/ids.json'), 'utf8'));

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const exe = resolve(root, argument('--exe', 'target/debug/ritsu.exe'));
const url = argument('--url', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
const timeoutMs = Number(argument('--timeout', '180000'));

const host = spawn(exe, [`chrome-extension://${ids.chromeDevExtensionId}/`, '--parent-window=0'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});
host.stderr.on('data', (chunk) => process.stderr.write(`[host stderr] ${chunk}`));

const pending = new Map();
let buffer = Buffer.alloc(0);
let nextId = 1;

host.stdout.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0);
    if (buffer.length < 4 + length) break;
    const message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'));
    buffer = buffer.subarray(4 + length);
    if (message.event === 'jobs') {
      for (const job of message.data) onEvent(job);
    } else if (message.id === null && message.ok === false) {
      // Unsolicited: the host itself could not reach the app.
      unreachable(message.error.message);
    } else if (pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  }
});

function send(message) {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  host.stdin.write(Buffer.concat([header, payload]));
}

function unreachable(message) {
  console.error(message);
  process.exitCode = 1;
  // Give the host a moment to exit on its own, then make sure it does.
  const kill = setTimeout(() => host.kill(), 2000);
  kill.unref();
  host.stdin.end();
}

function request(message) {
  const id = nextId++;
  return new Promise((resolveRequest, reject) => {
    const timer = setTimeout(() => reject(new Error(`request ${message.type} timed out`)), 60000);
    pending.set(id, (response) => {
      clearTimeout(timer);
      if (!response.ok) reject(new Error(`${message.type} failed: ${response.error.message}`));
      else resolveRequest(response.data);
    });
    send({ id, ...message });
  });
}

let finishDownload;
const downloaded = new Promise((resolveDownload) => (finishDownload = resolveDownload));

function onEvent(job) {
  const percent = `${Math.round(job.progress * 100)}%`.padStart(4);
  const detail = job.status === 'downloading' ? `${percent}  ${job.speedBps ? `${(job.speedBps / 1048576).toFixed(1)} MB/s` : ''}` : job.error ?? '';
  console.log(`  event  #${job.id} ${job.status.padEnd(12)} ${detail}`);
  if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') finishDownload(job);
}

const started = Date.now();
try {
  const pong = await request({ type: 'ping' });
  console.log(`ping    Ritsu ${pong.version}${pong.dev ? ' (dev)' : ''}, accent ${pong.accent ?? 'none'}`);

  const probe = await request({ type: 'probe', url });
  console.log(`probe   ${probe.kind}: ${probe.kind === 'track' ? `${probe.track.artist} – ${probe.track.title}` : probe.title}`);

  const [job] = await request({ type: 'enqueue', items: [{ url, track: null }] });
  console.log(`enqueue #${job.id} is ${job.status}`);

  const timer = setTimeout(() => finishDownload({ status: 'timeout' }), timeoutMs);
  const result = await downloaded;
  clearTimeout(timer);
  console.log(`result  ${result.status}${result.filePath ? ` -> ${result.filePath}` : ''}`);
  if (result.status !== 'done') process.exitCode = 1;

  // What the popup is told when it opens on this video again.
  const history = await request({ type: 'history', urls: [url] });
  for (const known of history) {
    console.log(`history #${known.id} ${known.status.padEnd(12)} ${known.filePath ?? ''}`);
  }
  if (result.status === 'done' && !history.some((known) => known.status === 'done')) {
    console.error('the history does not list the download that just finished');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  console.log(`elapsed ${((Date.now() - started) / 1000).toFixed(1)}s`);
  // Tell the app this client is gone, as the real host does.
  send({ type: 'disconnect' });
  host.stdin.end();
  // The host should hang up by itself now; this script never waits longer
  // than that takes.
  if (host.exitCode === null) {
    const kill = setTimeout(() => host.kill(), 2000);
    await new Promise((done) => host.once('exit', done));
    clearTimeout(kill);
  }
}
