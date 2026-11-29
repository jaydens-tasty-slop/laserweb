#!/usr/bin/env node
// Evaluate in one explicitly selected page behind an authorized local debugger.
// Used for Android user activation while ordinary commands use browser_debug.py.
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';

const args = process.argv.slice(2), options = {};
for (let i = 0; i < args.length; i++) {
  const name = args[i];
  if (name === '--gesture') options.gesture = true;
  else if (['--endpoint', '--page-id', '--file', '--output', '--observe-seconds'].includes(name) && args[i + 1])
    options[name.slice(2)] = args[++i];
  else throw Error('Use --page-id ID [--endpoint LOOPBACK_ORIGIN] [--gesture] [--file FILE] [--output FILE]');
}
const endpoint = new URL(options.endpoint ?? 'http://127.0.0.1:9222');
if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/')
  throw Error('The debugger endpoint must be an HTTP origin with a literal loopback IP');
if (!options['page-id']) throw Error('--page-id is required; only the selected tab is evaluated');
const observeSeconds = Number(options['observe-seconds'] ?? 0);
if (!Number.isInteger(observeSeconds) || observeSeconds < 0 || observeSeconds > 60)
  throw Error('--observe-seconds must be between 0 and 60');
const source = await readFile(options.file ?? '/dev/stdin', 'utf8');
if (!source || Buffer.byteLength(source) > 65536) throw Error('Source must be between 1 byte and 64 KiB');
const pages = await (await fetch(new URL('/json/list', endpoint), {signal: AbortSignal.timeout(5000)})).json();
const target = pages.find(page => page.type === 'page' && page.id === options['page-id']);
if (!target) throw Error('The selected page is unavailable');
const inspector = new URL(target.webSocketDebuggerUrl);
if (inspector.protocol !== 'ws:' || inspector.host !== endpoint.host) throw Error('The page inspector must use the selected loopback endpoint');
const socket = new WebSocket(inspector), pending = new Map(), diagnostics = [], sessions = new Set(), media = {};
let serial = 0;
socket.addEventListener('message', event => {
  const reply = JSON.parse(event.data);
  if (observeSeconds && reply.method === 'Target.attachedToTarget' &&
      reply.params.targetInfo.type === 'worker' && sessions.size < 16) {
    const session = reply.params.sessionId;
    sessions.add(session);
    send('Runtime.enable', {}, session).catch(() => {});
    send('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}, session).catch(() => {});
  }
  if (reply.method === 'Target.detachedFromTarget') sessions.delete(reply.params.sessionId);
  if (observeSeconds && reply.method === 'Media.playerPropertiesChanged') {
    for (const property of reply.params.properties ?? []) {
      if (['kVideoDecoderName', 'kIsPlatformVideoDecoder', 'kAudioDecoderName', 'kIsPlatformAudioDecoder',
        'kRendererName', 'kResolution', 'kVideoNaturalSize'].includes(property.name) &&
          typeof property.value === 'string' && property.value.length <= 128) media[property.name] = property.value;
    }
  }
  if (observeSeconds && reply.method === 'Runtime.consoleAPICalled') {
    for (const arg of reply.params.args ?? []) if (typeof arg.value === 'string' && arg.value.startsWith('[LASERWEB media]')) {
      diagnostics.push(arg.value.slice(0, 480)); if (diagnostics.length > 32) diagnostics.shift();
    }
  }
  const task = pending.get(reply.id);
  if (!task) return;
  pending.delete(reply.id); clearTimeout(task.timer);
  reply.error ? task.reject(Error(reply.error.message)) : task.resolve(reply.result);
});
function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => {pending.delete(id); reject(Error(`${method} timed out`));}, 45000);
    pending.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
  });
}
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Inspector connection timed out')), 5000);
    socket.addEventListener('open', () => {clearTimeout(timer); resolve();}, {once: true});
    socket.addEventListener('error', () => {clearTimeout(timer); reject(Error('Inspector connection failed'));}, {once: true});
  });
  if (observeSeconds) {
    await send('Runtime.enable');
    await send('Media.enable');
    await send('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: false, flatten: true});
  }
  const result = await send('Runtime.evaluate', {expression: `(async()=>JSON.stringify(await (${source})))()`,
    awaitPromise: true, returnByValue: true, userGesture: options.gesture === true});
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  const encoded = result.result.value ?? 'null';
  if (Buffer.byteLength(encoded) > 262144) throw Error('Result exceeds 256 KiB');
  if (observeSeconds) await new Promise(resolve => setTimeout(resolve, observeSeconds * 1000));
  const output = JSON.stringify({pageID: target.id, value: JSON.parse(encoded),
    ...(observeSeconds ? {diagnostics, media} : {})}, null, 2) + '\n';
  if (options.output) {await mkdir(dirname(options.output), {recursive: true}); await writeFile(options.output, output);}
  console.log(output);
} finally {
  for (const task of pending.values()) clearTimeout(task.timer);
  socket.close();
}
