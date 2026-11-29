"use strict";

// Main-thread half of folder mode. It turns a user-picked, OS-mounted disc
// folder into [{path, file}] / [{path, directory: true}] entries. File objects
// are references; no bytes are read here. The media Worker reads them on
// demand (FileReaderSync) through the synthetic UDF view in folder-source.js.

const maximumEntries = 20000;
const maximumDepth = 16;

export class FolderPickError extends Error {
  constructor(message, code = "folder_pick_failed") {
    super(message);
    this.name = "FolderPickError";
    this.code = code;
  }
}

async function walkDirectory(handle, prefix, depth, entries) {
  if (depth > maximumDepth) throw new FolderPickError("The picked folder is nested too deeply");
  const children = [];
  for await (const child of handle.values()) children.push(child);
  children.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const child of children) {
    if (entries.length >= maximumEntries) throw new FolderPickError("The picked folder has too many files");
    const path = prefix === "" ? child.name : `${prefix}/${child.name}`;
    if (child.kind === "directory") {
      entries.push({ path, directory: true });
      await walkDirectory(child, path, depth + 1, entries);
    } else if (child.kind === "file") {
      entries.push({ path, file: await child.getFile() });
    }
  }
}

export function directoryPickerAvailable() {
  return typeof globalThis.showDirectoryPicker === "function";
}

export async function entriesFromDirectoryHandle(handle) {
  const entries = [];
  await walkDirectory(handle, "", 1, entries);
  if (entries.length === 0) throw new FolderPickError("The picked folder is empty");
  return { name: handle.name, entries };
}

export async function pickDiscFolder({ startIn } = {}) {
  if (!directoryPickerAvailable()) throw new FolderPickError("This browser has no directory picker");
  const handle = await globalThis.showDirectoryPicker({
    id: "laserweb-disc",
    mode: "read",
    ...(startIn === undefined ? {} : { startIn }),
  });
  return entriesFromDirectoryHandle(handle);
}

// <input type=file webkitdirectory> fallback: paths begin with the picked
// folder's own name, which is stripped so they are relative to that folder.
export function entriesFromFileList(fileList) {
  const files = Array.from(fileList ?? []);
  if (files.length === 0) throw new FolderPickError("No folder was picked");
  if (files.length > maximumEntries) throw new FolderPickError("The picked folder has too many files");
  const first = String(files[0].webkitRelativePath ?? "").split("/")[0];
  const entries = [];
  const directories = new Set();
  for (const file of files) {
    const parts = String(file.webkitRelativePath ?? file.name).split("/");
    if (parts.length > 1 && parts[0] === first) parts.shift();
    for (let index = 1; index < parts.length; index += 1) {
      const directory = parts.slice(0, index).join("/");
      if (!directories.has(directory)) {
        directories.add(directory);
        entries.push({ path: directory, directory: true });
      }
    }
    entries.push({ path: parts.join("/"), file });
  }
  return { name: first, entries };
}

// Build the small folder chooser UI inside the existing empty state, so the
// folder page reuses the daemon page's markup unchanged.
export function installFolderChooser({ onEntries, onError, beforePick = () => {} }) {
  const emptyState = document.querySelector("[data-player-empty-state]");
  const message = emptyState?.querySelector("p");
  if (message) message.textContent = "Choose the mounted disc's top folder (the one containing VIDEO_TS or BDMV).";
  const choose = document.createElement("button");
  choose.type = "button";
  choose.className = "folder-choose";
  choose.textContent = "Choose disc folder";
  const input = document.createElement("input");
  input.type = "file";
  input.hidden = true;
  input.setAttribute("webkitdirectory", "");
  input.setAttribute("directory", "");
  const status = document.createElement("p");
  status.className = "folder-status";
  status.setAttribute("role", "status");
  emptyState?.append(choose, input, status);

  const topChoose = document.createElement("button");
  topChoose.type = "button";
  topChoose.className = "folder-choose folder-choose-compact";
  topChoose.textContent = "Disc folder…";
  document.querySelector(".disc-summary")?.prepend(topChoose);

  const report = text => { status.textContent = text; };
  const deliver = async promise => {
    try {
      report("Reading folder…");
      const picked = await promise;
      report(`${picked.entries.length} entries in “${picked.name}”`);
      await onEntries(picked);
    } catch (error) {
      if (error?.name === "AbortError") { report(""); return; }
      report(error?.message ?? "The folder could not be read");
      onError?.(error);
    }
  };
  const pick = () => {
    beforePick();
    if (directoryPickerAvailable()) deliver(pickDiscFolder());
    else input.click();
  };
  choose.addEventListener("click", pick);
  topChoose.addEventListener("click", pick);
  input.addEventListener("change", () => {
    const files = input.files;
    deliver(Promise.resolve().then(() => entriesFromFileList(files)));
    input.value = "";
  });

  // ChromeOS file handlers (optional manifest entry) deliver index.bdmv or
  // VIDEO_TS.IFO. A file handle has no parent, so open the picker next to it.
  if ("launchQueue" in globalThis && typeof globalThis.launchQueue?.setConsumer === "function") {
    globalThis.launchQueue.setConsumer(params => {
      const handle = params?.files?.[0];
      if (handle === undefined) return;
      report(`Opened ${handle.name}. Press “Choose disc folder” and pick the disc's top folder.`);
      choose.onclick = null;
      const pickNear = event => {
        event.stopImmediatePropagation();
        beforePick();
        deliver(pickDiscFolder({ startIn: handle }));
      };
      choose.addEventListener("click", pickNear, { once: true, capture: true });
    });
  }

  // Test-only injection point for headless browser smokes, which cannot drive
  // the native directory picker. Enabled only with ?folderTestHook=1.
  if (new URLSearchParams(location.search).get("folderTestHook") === "1") {
    globalThis.__laserwebInjectFolder = (name, entries) => deliver(Promise.resolve({ name, entries }));
  }
  return { report };
}
