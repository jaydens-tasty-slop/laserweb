#!/usr/bin/env node
// Measure extra native audio encoding/decoding while the actual disc player runs.
import {writeFile, mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {encodePCM} from '../build/browser-playback/audio-codec-probe.mjs';

const options = Object.fromEntries(process.argv.slice(2).map((arg, i, args) =>
  arg.startsWith('--') ? [arg.slice(2), args[i + 1]] : null).filter(Boolean));
const inspector = options.debugger ?? 'http://127.0.0.1:9222';
const pageURL = options.url ?? 'https://192.168.1.20:8443/';
const output = options.output ?? 'bin/browser-playback-results/tablet-audio-impact.json';
const seconds = Number(options.seconds ?? 15);
if (!Number.isInteger(seconds) || seconds < 5 || seconds > 60) throw Error('--seconds must be an integer from 5 to 60');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const pages = await (await fetch(`${inspector}/json`)).json();
const target = pages.find(p => p.url === pageURL);
if (!target) throw Error('The specified LASERWEB tab is unavailable');
const socket = new WebSocket(target.webSocketDebuggerUrl), pending = new Map();
let serial = 0;
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data), task = pending.get(message.id);
  if (!task) return;
  pending.delete(message.id); clearTimeout(task.timer);
  message.error ? task.reject(Error(message.error.message)) : task.resolve(message.result);
});
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, {once:true}); socket.addEventListener('error', reject, {once:true});
});
function send(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => {pending.delete(id); reject(Error(`${method} timed out`));}, 10000);
    pending.set(id, {resolve, reject, timer}); socket.send(JSON.stringify({id, method, params}));
  });
}
async function evaluate(expression, gesture = false) {
  const result = await send('Runtime.evaluate', {expression:`JSON.stringify(${expression})`, returnByValue:true, userGesture:gesture});
  if (result.exceptionDetails || result.wasThrown) throw Error(result.result?.description ?? 'Page evaluation failed');
  return result.result.value === undefined ? null : JSON.parse(result.result.value);
}
const sample = `(() => {const e=document.querySelector('#debug-overlay');return {
  at:performance.now(),userAgent:navigator.userAgent,button:document.querySelector('#play-dvd')?.dataset.state,
  disabled:document.querySelector('#play-dvd')?.disabled,title:document.querySelector('#title-select')?.value,
  position:document.querySelector('#playback-scrubber')?.value,overlayHidden:e?.hidden,
  warning:document.querySelector('#playback-warning')?.dataset.kind,
  snapshot:JSON.parse(e?.dataset.snapshot??'null'),encoding:globalThis.__laserwebAudioImpactResult??null};})()`;
async function startWorkload(codec, realtime, duration) {
  const source = `(${encodePCM.toString()})(${JSON.stringify(codec)},true,${JSON.stringify({seconds:duration,realtime,signal:'complex'})})`;
  await evaluate(`(() => {
    globalThis.__laserwebAudioImpactWorker?.terminate();
    if(globalThis.__laserwebAudioImpactURL)URL.revokeObjectURL(globalThis.__laserwebAudioImpactURL);
    globalThis.__laserwebAudioImpactResult=null;
    globalThis.__laserwebAudioImpactURL=URL.createObjectURL(new Blob([${JSON.stringify(source)}],{type:'text/javascript'}));
    const worker=new Worker(globalThis.__laserwebAudioImpactURL);
    globalThis.__laserwebAudioImpactWorker=worker;
    worker.onmessage=e=>globalThis.__laserwebAudioImpactResult=e.data;
    worker.onerror=e=>globalThis.__laserwebAudioImpactResult={error:e.message};
    return true;
  })()`);
}
async function waitForEncoding(timeoutSeconds = 40) {
  const deadline = performance.now() + timeoutSeconds * 1000;
  while (performance.now() < deadline) {
    const value = await evaluate('globalThis.__laserwebAudioImpactResult??null');
    if (value) {if(value.error)throw Error(value.error);if(!value.available)throw Error('Audio codec unavailable');return value;}
    await wait(100);
  }
  throw Error('Native audio benchmark timed out');
}
function delta(first, last, name) {return (last.snapshot?.counters[name]??0)-(first.snapshot?.counters[name]??0);}
const report = {outcome:'pending',method:'Actual disc playback, alternating control and extra paced stereo PCM encode/decode Worker; continuous multitone plus noise input',phases:[],speed:[]};
let original;
try {
  original = await evaluate(sample);
  report.userAgent = original.userAgent;
  // CDP permits this synthetic test Worker in the selected tab. Restore the
  // tab's CSP enforcement during cleanup; the application policy is unchanged.
  await send('Page.setBypassCSP', {enabled:true});
  await send('Page.reload', {ignoreCache:false});
  const loadDeadline=performance.now()+30000;
  let loaded=false;
  while(performance.now()<loadDeadline){
    const current=await evaluate(sample);
    if(current.button&&!current.disabled){
      if(current.button==='playing')await evaluate(`(document.querySelector('#play-dvd').click(),true)`,true);
      loaded=true;break;
    }
    await wait(250);
  }
  if(!loaded)throw Error('The reloaded player was not ready');
  // Benchmark throughput while paused, then use paced input for the FPS comparison.
  for (const codec of ['mp4a.40.2','opus']) {
    await startWorkload(codec, false, 60);
    const result = await waitForEncoding(); report.speed.push(result);
    console.log(JSON.stringify({benchmark:codec,elapsed:result.elapsed,realtimeMultiple:result.realtimeMultiple}));
  }
  if (original.button !== 'playing') await evaluate(`(document.querySelector('#play-dvd').click(),true)`, true);
  if (original.overlayHidden) await evaluate(`(document.dispatchEvent(new KeyboardEvent('keydown',{key:'F3',bubbles:true})),true)`, true);
  const deadline = performance.now() + 45000;
  let ready = false;
  while (performance.now() < deadline) {
    const current = await evaluate(sample);
    if (current.button === 'failed') throw Error('Disc playback failed before the audio impact measurement');
    if (current.button === 'playing' && current.snapshot?.counters.videoFramesRendered > 30) {ready=true;break;}
    if (current.button === 'paused' && !current.disabled) await evaluate(`(document.querySelector('#play-dvd').click(),true)`,true);
    await wait(500);
  }
  if (!ready) throw Error('Disc playback did not start');
  await wait(5000);
  for (const [name,codec] of [['control-before',null],['aac','mp4a.40.2'],['control-middle',null],['opus','opus'],['control-after',null]]) {
    const samples = [await evaluate(sample)];
    if (codec) await startWorkload(codec, true, seconds);
    const end = performance.now() + seconds*1000;
    while (performance.now() < end) {await wait(500);samples.push(await evaluate(sample));}
    const encoding = codec ? await waitForEncoding() : null;
    if (samples.some(s => s.button !== 'playing')) throw Error('Playback stopped during the audio impact measurement');
    const first=samples[0], last=samples.at(-1), elapsed=(last.at-first.at)/1000;
    const phase = {name,elapsed,renderedFPS:delta(first,last,'videoFramesRendered')/elapsed,
      decodedFPS:delta(first,last,'videoFramesDecoded')/elapsed,
      videoMainDrops:delta(first,last,'videoFramesMainDropped'),videoWorkerDrops:delta(first,last,'videoFramesWorkerDropped'),
      audioUnderruns:delta(first,last,'audioUnderruns'),transportErrors:delta(first,last,'transportErrors'),encoding,samples};
    report.phases.push(phase);
    console.log(JSON.stringify({phase:name,renderedFPS:phase.renderedFPS,decodedFPS:phase.decodedFPS,audioUnderruns:phase.audioUnderruns}));
  }
  report.outcome='success';
} catch(error) {report.outcome='error';report.error={message:error.message};process.exitCode=1;}
finally {
  try {
    await evaluate(`(() => {
      globalThis.__laserwebAudioImpactWorker?.terminate();
      if(globalThis.__laserwebAudioImpactURL)URL.revokeObjectURL(globalThis.__laserwebAudioImpactURL);
      delete globalThis.__laserwebAudioImpactWorker;delete globalThis.__laserwebAudioImpactURL;delete globalThis.__laserwebAudioImpactResult;
      return true;
    })()`);
    await send('Page.setBypassCSP', {enabled:false});
    if (original?.button === 'paused') await evaluate(`(() => {const b=document.querySelector('#play-dvd');if(b.dataset.state==='playing')b.click();return true})()`,true);
    if (original?.overlayHidden) await evaluate(`(() => {if(!document.querySelector('#debug-overlay').hidden)document.dispatchEvent(new KeyboardEvent('keydown',{key:'F3',bubbles:true}));return true})()`);
    await send('Page.reload',{ignoreCache:false});
  } catch(error) {
    report.cleanupError={message:error.message};
    try {await send('Page.setBypassCSP',{enabled:false});}catch(_){/* a closed target discards the temporary override */}
  }
  await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({outcome:report.outcome,error:report.error,output}));
  for(const task of pending.values())clearTimeout(task.timer);
  socket.close();
}
