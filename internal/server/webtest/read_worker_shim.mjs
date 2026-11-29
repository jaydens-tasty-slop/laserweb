import { Worker } from "node:worker_threads";
export class ReadWorkerShim extends EventTarget {
  constructor() {
    super();
    this.worker = new Worker(new URL("./read_worker_harness.mjs", import.meta.url));
    this.worker.on("message", data => this.dispatchEvent(new MessageEvent("message", { data })));
    this.worker.on("error", error => {
      const event = new Event("error");
      event.message = error.message;
      this.dispatchEvent(event);
    });
  }
  postMessage(message, transfer = []) { this.worker.postMessage(message, transfer); }
  terminate() { return this.worker.terminate(); }
}
