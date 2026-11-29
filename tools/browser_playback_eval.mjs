#!/usr/bin/env node
// Evaluate a saved playback-debug expression in one explicitly selected tab.
import {readFile} from 'node:fs/promises';

const options = Object.fromEntries(process.argv.slice(2).map((arg, i, args) =>
  arg.startsWith('--') ? [arg.slice(2), args[i + 1]] : null).filter(Boolean));
if (!options.page || (!options.expression && !options.navigate)) {
  throw Error('Supply --page EXACT_TAB_URL and --expression FILE or --navigate URL');
}
const inspector = options.debugger ?? 'http://127.0.0.1:9323';
const pages = await (await fetch(`${inspector}/json`)).json();
const page = pages.find(p => p.type === 'page' && p.url === options.page);
if (!page) throw Error('The specified playback tab is unavailable');
const socket = new WebSocket(page.webSocketDebuggerUrl), pending = new Map();
let serial = 0;
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data), task = pending.get(message.id);
  if (!task) return;
  pending.delete(message.id); clearTimeout(task.timer);
  message.error ? task.reject(Error(message.error.message)) : task.resolve(message.result);
});
socket.addEventListener('close', () => {
  for (const task of pending.values()) {clearTimeout(task.timer);task.reject(Error('Inspector disconnected'));}
  pending.clear();
});
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, {once:true});socket.addEventListener('error', reject, {once:true});
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => {pending.delete(id);reject(Error(`${method} timed out`));}, 8000);
    pending.set(id, {resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));
  });
}
try {
  if (options.navigate) {
    await send('Page.enable');await send('Page.navigate', {url:options.navigate});
    console.log(JSON.stringify({navigated:true}));
  }
  if (options.expression) {
    const expression = await readFile(options.expression, 'utf8');
    const response = await send('Runtime.evaluate', {
      expression:`JSON.stringify(${expression})`,returnByValue:true,userGesture:options.gesture === '1',
    });
    if (response.wasThrown || response.exceptionDetails) throw Error(response.result?.description ?? 'Evaluation failed');
    const value = response.result?.value;
    console.log(value === undefined ? 'null' : JSON.stringify(JSON.parse(value),null,2));
  }
} finally {
  for (const task of pending.values()) clearTimeout(task.timer);
  socket.close();
}
