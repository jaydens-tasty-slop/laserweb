export async function probeBluray({ moduleFactory, device, readEpoch }) {
  if (typeof moduleFactory !== "function" || typeof device?.readBlocks !== "function" ||
      typeof readEpoch !== "bigint") {
    throw new Error("fake Blu-ray probe received a malformed contract");
  }
  await moduleFactory();
  const bytes = device.readBlocks(0, 1, readEpoch);
  if (!(bytes instanceof Uint8Array) || bytes.length !== 2048) {
    throw new Error("fake Blu-ray probe received a malformed sector");
  }
  bytes.fill(0);
  if (globalThis.self?.__blurayProbeScenario === "unknown") {
    const error = new Error("fixture could not classify the disc");
    error.code = "bluray_catalog_failed";
    throw error;
  }
  if (["clear", "unsupported-codec", "decode-error"].includes(
    globalThis.self?.__blurayProbeScenario,
  )) {
    return Object.freeze({
      kind: "bluray",
      clear: true,
      cataloged: true,
      protectedOrUnsupported: false,
      protection: Object.freeze({ aacs: false, bdplus: false, bdj: false }),
      titleCount: 3,
      mainTitle: 1,
    });
  }
  return Object.freeze({
    kind: "bluray",
    clear: false,
    cataloged: false,
    protectedOrUnsupported: true,
    protection: Object.freeze({ aacs: true, bdplus: false, bdj: false }),
    titleCount: -1,
    mainTitle: -1,
  });
}
