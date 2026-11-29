// Filter panel: loads EDL/JSON instructions from a local file the household
// chooses, toggles filtering, records household-authored marks during
// playback, and exports the instructions. Exports contain timestamps and
// actions only; no media is read or written here.

import { filterToEDL, filterToJSON, formatFilterTime, maxFilterTextBytes,
  parseFilterInstructions } from "./playback-filter.js";

function describe(summary) {
  if (!summary.loaded && summary.pendingMark === null) return "No filter loaded.";
  const parts = [];
  if (summary.loaded) {
    parts.push(`${summary.label}: ${summary.skips} skip${summary.skips === 1 ? "" : "s"}, ` +
      `${summary.mutes} mute${summary.mutes === 1 ? "" : "s"}` +
      (summary.title === null ? "" : `, title ${summary.title}`) +
      (summary.enabled ? "" : " (off)"));
    if (summary.skipsApplied > 0) parts.push(`${summary.skipsApplied} skipped this session`);
  }
  if (summary.pendingMark !== null) {
    parts.push(`Marking ${summary.pendingMark.action} from ` +
      `${formatFilterTime(summary.pendingMark.start)}; press again to end`);
  }
  return parts.join(". ") + ".";
}

function download(text, filename, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function attachFilterControls({ filter, button, dialog, getPosition, getTitle,
  onLog = () => {} }) {
  const status = dialog.querySelector("[data-filter-status]");
  const fileInput = dialog.querySelector("[data-filter-file]");
  const enabledInput = dialog.querySelector("[data-filter-enabled]");
  const warning = dialog.querySelector("[data-filter-warning]");

  function render(summary = filter.summary()) {
    status.textContent = describe(summary);
    enabledInput.checked = summary.enabled;
    enabledInput.disabled = !summary.loaded;
    for (const control of dialog.querySelectorAll("[data-filter-export], [data-filter-clear]")) {
      control.disabled = !summary.loaded;
    }
    button.dataset.filterActive = String(summary.loaded && summary.enabled);
    button.setAttribute("aria-pressed", String(summary.loaded && summary.enabled));
  }

  function showWarning(text) {
    warning.textContent = text;
    warning.hidden = text === "";
  }

  button.addEventListener("click", () => {
    render();
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  });

  dialog.querySelector("[data-filter-close]")?.addEventListener("click", () => dialog.close());

  fileInput.addEventListener("change", async () => {
    const [file] = fileInput.files ?? [];
    fileInput.value = "";
    if (!file) return;
    try {
      if (file.size > maxFilterTextBytes) throw new Error("filter file is too large");
      const instructions = parseFilterInstructions(await file.text(), { name: file.name });
      filter.load(instructions);
      showWarning(instructions.warnings.length === 0 ? ""
        : `Ignored ${instructions.warnings.length} line(s): ${instructions.warnings[0]}`);
      onLog("FILTER LOADED", { source: instructions.source, events: instructions.events.length,
        title: instructions.title, warnings: instructions.warnings.length });
    } catch (error) {
      showWarning(error?.message ?? "filter file could not be read");
    }
    render();
  });

  enabledInput.addEventListener("change", () => {
    filter.setEnabled(enabledInput.checked);
    onLog("FILTER ENABLED", { enabled: enabledInput.checked });
  });

  for (const control of dialog.querySelectorAll("[data-filter-mark]")) {
    control.addEventListener("click", () => {
      const event = filter.toggleMark(control.dataset.filterMark, getPosition(), getTitle());
      if (event !== null) onLog("FILTER MARK", event);
      render();
    });
  }

  for (const control of dialog.querySelectorAll("[data-filter-export]")) {
    control.addEventListener("click", () => {
      const instructions = filter.instructions;
      if (instructions === null) return;
      if (control.dataset.filterExport === "json") {
        download(filterToJSON(instructions), "laserweb-filter.json", "application/json");
      } else {
        download(filterToEDL(instructions), "laserweb-filter.edl", "text/plain");
      }
    });
  }

  dialog.querySelector("[data-filter-clear]")?.addEventListener("click", () => {
    filter.clear();
    showWarning("");
    onLog("FILTER CLEARED", {});
  });

  render();
  return { render };
}
