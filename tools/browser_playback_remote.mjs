#!/usr/bin/env node
// Run only a specified test URL in an already attached CDP/Safari inspector tab.
import {writeFile, mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';

const options = Object.fromEntries(process.argv.slice(2).map((argument, index, args) =>
  argument.startsWith('--') ? [argument.slice(2), args[index + 1]] : null).filter(Boolean));
const debuggerURL = options.debugger ?? 'http://127.0.0.1:9323';
if (!options.page || !options.url || !options.output) {
  throw new Error('Supply --page CURRENT_TAB_URL --url TEST_URL --output REPORT.json');
}
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const targets = await (await fetch(`${debuggerURL}/json`)).json();
const target = targets.find(page => page.url === options.page);
if (!target) throw new Error('The specified browser tab is not available');
const socket = new WebSocket(target.webSocketDebuggerUrl);
const pending = new Map();
let nextID = 0;
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  clearTimeout(request.timer);
  if (message.error) request.reject(new Error(message.error.message));
  else request.resolve(message.result);
});
socket.addEventListener('close', () => {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(new Error('Safari/browser inspector disconnected; playback result is unverified'));
  }
  pending.clear();
});
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, {once: true});
  socket.addEventListener('error', reject, {once: true});
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextID;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 12000);
    pending.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({id, method, params}));
  });
}
async function evaluate(expression, userGesture = false) {
  const response = await send('Runtime.evaluate', {
    expression: `JSON.stringify(${expression})`, returnByValue: true, userGesture,
  });
  if (response.wasThrown || response.exceptionDetails) throw new Error(response.result?.description ?? 'Browser evaluation failed');
  return response.result?.value === undefined ? null : JSON.parse(response.result.value);
}

try {
  await send('Page.enable');
  await send('Runtime.enable');
  if (target.url !== options.url) await send('Page.navigate', {url: options.url});
  const deadline = performance.now() + Number(options.timeout ?? 90) * 1000;
  let report = null, entered = false, lastPlayAttempt = -Infinity, lastAudioAttempt = -Infinity;
  while (performance.now() < deadline) {
    const sample = await evaluate(`(() => {
      const v = document.querySelector('#video');
      return {url:location.href,report:globalThis.__playbackReport??null,
        fullscreenReady:globalThis.__playbackFullscreenReady===true,progress:globalThis.__playbackProgress,
        video:v?{paused:v.paused,readyState:v.readyState,currentTime:v.currentTime,
          fullscreen:v.webkitDisplayingFullscreen===true||document.fullscreenElement===v,error:v.error?.code}:null};
    })()`);
    if (sample.url !== options.url) { await wait(100); continue; }
    if (sample.report) { report = sample.report; break; }
    if (sample.progress === 'opening-audio-context' && performance.now() - lastAudioAttempt > 1500) {
      await evaluate(`(() => {globalThis.__playbackResumeAudio?.();return true})()`, true);
      lastAudioAttempt = performance.now();
    }
    if (sample.video?.paused && sample.video.readyState >= 2 && sample.video.currentTime < 0.5 &&
        performance.now() - lastPlayAttempt > 1500) {
      await evaluate(`(() => {document.querySelector('#video').play().catch(()=>{});return true})()`, true);
      lastPlayAttempt = performance.now();
    }
    if (!entered && sample.fullscreenReady && sample.video?.readyState >= 2) {
      const fullscreen = await evaluate(`(() => {
        const v=document.querySelector('#video');
        if(typeof v.webkitEnterFullscreen==='function')v.webkitEnterFullscreen();
        else v.requestFullscreen().catch(()=>{});
        return {requested:true};
      })()`, true);
      entered = fullscreen.requested;
    }
    await wait(100);
  }
  if (!report) {
    report = {outcome:'error', error:{message:'Remote playback probe timed out'},
      state:await evaluate(`(() => {const v=document.querySelector('#video');return {
        readyState:v?.readyState,paused:v?.paused,currentTime:v?.currentTime,error:v?.error?.code,
        progress:globalThis.__playbackProgress??null}})()`)};
  }
  report.remote = {inspector: new URL(debuggerURL).hostname, fullscreenRequested: entered};
  await mkdir(dirname(options.output), {recursive:true});
  await writeFile(options.output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (report.outcome === 'error' || report.outcome === 'unsupported') process.exitCode = 1;
} catch (error) {
  // A lost debugging transport is not evidence of a playback failure. Save
  // that distinction even if the device-side report cannot be recovered yet.
  const report = {outcome:'inspector-error', playbackOutcome:'unverified',
    error:{message:String(error.message).slice(0,240)},url:options.url};
  await mkdir(dirname(options.output), {recursive:true});
  await writeFile(options.output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally {
  for (const {timer} of pending.values()) clearTimeout(timer);
  socket.close();
}
