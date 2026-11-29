import { parentPort, workerData } from "node:worker_threads";

const { attachMailbox } = await import(workerData.mailboxURL);
const { SectorDevice } = await import(workerData.sectorDeviceURL);

const mailbox = attachMailbox(workerData.buffer, workerData.binding);
const device = new SectorDevice({
  mailbox,
  port: workerData.port,
  ...workerData.binding,
  capacity: workerData.capacity,
  limits: workerData.limits,
  readTimeoutMS: workerData.readTimeoutMS,
  clientReadEpoch: BigInt(workerData.clientReadEpoch),
});

try {
  const operation = workerData.operation;
  const epoch = BigInt(operation.readEpoch);
  const deadline = operation.deadlineAfterMS === undefined
    ? {}
    : { deadlineMS: performance.now() + operation.deadlineAfterMS };
  const bytes = operation.kind === "readAt"
    ? device.readAt(operation.byteOffset, operation.byteLength, epoch, deadline)
    : device.readBlocks(operation.lba, operation.blockCount, epoch, deadline);
  parentPort.postMessage({ type: "result", bytes: bytes.buffer }, [bytes.buffer]);
} catch (error) {
  parentPort.postMessage({
    type: "error",
    name: error instanceof Error ? error.name : "Error",
    code: error?.code ?? "unknown",
    message: error instanceof Error ? error.message : "unknown SectorDevice failure",
  });
} finally {
  workerData.port.close();
}
