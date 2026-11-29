import { parentPort, workerData } from "node:worker_threads";
import { attachMailbox } from "../web/scsi-mailbox.js";
import { BufferedSectorDevice } from "../web/read-buffer.js";
import { ReadWorkerShim } from "./read_worker_shim.mjs";
let shared;
const options = {
  ...workerData.options,
  mailbox: attachMailbox(workerData.buffer, workerData.options),
  port: workerData.port,
  workerFactory: () => {
    const shim = new ReadWorkerShim();
    const post = shim.postMessage.bind(shim);
    shim.postMessage = (message, transfer) => { shared = message.shared; post(message, transfer); };
    return shim;
  },
};
const device = await BufferedSectorDevice.create(options);
parentPort.postMessage({ type: "ready", shared });
parentPort.on("message", ({ id, action, args = [] }) => {
  try {
    let value;
    if (action === "busy") {
      const until = performance.now() + args[0];
      while (performance.now() < until) {} // Simulate demux/audio monopolizing this worker.
      value = { buffer: device.bufferStatus(), metrics: device.metrics() };
    } else if (action === "status") value = { buffer: device.bufferStatus(), metrics: device.metrics() };
    else value = device[action](...args);
    parentPort.postMessage({ id, value });
    if (action === "abandon") parentPort.close();
  } catch (error) { parentPort.postMessage({ id, error: { code: error.code, message: error.message } }); }
});
