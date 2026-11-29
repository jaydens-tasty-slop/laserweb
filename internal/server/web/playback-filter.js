// Household playback filtering.
//
// A filter is a list of instructions that mute or skip limited portions of the
// title being played. Instructions act only on transient decoded audio buffers
// and on presentation timing: this module never writes, retains, or exports
// media, and an exported filter contains only timestamps and actions.
//
// Two instruction formats are accepted:
//
// - EDL, the plain-text "start end action" decision list read by MPlayer and
//   Kodi. Action 0 (cut) and 3 (commercial break) skip; action 1 mutes; action
//   2 (scene marker) is ignored. Times are seconds or [HH:]MM:SS[.fff].
// - JSON in the `laserweb.filter.v1` shape produced by `filterToJSON()`.

export const filterFormat = "laserweb.filter.v1";
export const maxFilterEvents = 4096;
export const maxFilterTextBytes = 1024 * 1024;
const maxFilterSeconds = 24 * 60 * 60;
const maxLabelCharacters = 120;
const maxNoteCharacters = 240;
// A seek can land a few milliseconds before the requested target. Treat the
// last 50 ms of a skip as already elapsed so a landing there does not loop.
const skipEndToleranceSeconds = 0.05;
const filterActions = new Set(["skip", "mute"]);

function boundedString(value, limit) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, limit);
}

export function parseFilterTime(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value !== "string") return NaN;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(text);
  if (match === null) return NaN;
  const [, hours = "0", minutes, seconds] = match;
  if (Number(minutes) > 59 || Number(seconds) >= 60) return NaN;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

export function formatFilterTime(seconds) {
  const millis = Math.round(seconds * 1000);
  const hours = Math.floor(millis / 3600000);
  const minutes = Math.floor(millis / 60000) % 60;
  const wholeSeconds = Math.floor(millis / 1000) % 60;
  const fraction = String(millis % 1000).padStart(3, "0");
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:` +
    `${String(wholeSeconds).padStart(2, "0")}.${fraction}`;
}

function validEvent(start, end, action) {
  return filterActions.has(action) && Number.isFinite(start) && Number.isFinite(end) &&
    start >= 0 && end > start && end <= maxFilterSeconds;
}

// Sort events and merge overlapping or touching ranges of the same action.
export function normalizeFilterEvents(events) {
  const merged = [];
  for (const action of filterActions) {
    const ranges = events.filter(event => event.action === action)
      .map(event => ({ ...event }))
      .sort((left, right) => left.start - right.start || left.end - right.end);
    for (const range of ranges) {
      const previous = merged.at(-1);
      if (previous?.action === action && range.start <= previous.end) {
        previous.end = Math.max(previous.end, range.end);
        if (range.note && !previous.note) previous.note = range.note;
        if (range.category && !previous.category) previous.category = range.category;
      } else {
        merged.push(range);
      }
    }
  }
  return merged.sort((left, right) => left.start - right.start ||
    (left.action === right.action ? 0 : left.action === "skip" ? -1 : 1));
}

function parseEDL(text, warnings) {
  const events = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    // Kodi writes frame numbers as "#123", so only "#" without a digit is a comment.
    if (line === "" || /^#(?!\d)/.test(line) || line.startsWith(";")) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 2 || fields.length > 3) {
      warnings.push(`line ${index + 1}: expected "start end [action]"`);
      continue;
    }
    if (fields[0].startsWith("#") || fields[1].startsWith("#")) {
      warnings.push(`line ${index + 1}: frame-number times are not supported`);
      continue;
    }
    const code = fields.length === 3 ? fields[2] : "0";
    const action = code === "0" || code === "3" ? "skip" : code === "1" ? "mute" : null;
    if (code === "2") continue;
    const start = parseFilterTime(fields[0]);
    const end = parseFilterTime(fields[1]);
    if (action === null || !validEvent(start, end, action)) {
      warnings.push(`line ${index + 1}: invalid range or action`);
      continue;
    }
    events.push({ start, end, action });
  }
  return { events };
}

function parseJSONFilter(text, warnings) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error("filter file is not valid JSON");
  }
  if (document === null || typeof document !== "object" || document.format !== filterFormat ||
      !Array.isArray(document.events)) {
    throw new Error(`filter JSON must have format "${filterFormat}" and an events array`);
  }
  const title = document.title === undefined || document.title === null ? null : document.title;
  if (title !== null && (!Number.isInteger(title) || title < 1 || title > 9999)) {
    throw new Error("filter title must be a positive integer");
  }
  const events = [];
  document.events.forEach((event, index) => {
    const start = parseFilterTime(event?.start);
    const end = parseFilterTime(event?.end);
    if (!validEvent(start, end, event?.action)) {
      warnings.push(`event ${index + 1}: invalid range or action`);
      return;
    }
    const entry = { start, end, action: event.action };
    const category = boundedString(event.category, maxLabelCharacters);
    const note = boundedString(event.note, maxNoteCharacters);
    if (category) entry.category = category;
    if (note) entry.note = note;
    events.push(entry);
  });
  return { events, title, label: boundedString(document.label, maxLabelCharacters) };
}

export function parseFilterInstructions(text, { name = "" } = {}) {
  if (typeof text !== "string") throw new Error("filter file must be text");
  if (new TextEncoder().encode(text).byteLength > maxFilterTextBytes) {
    throw new Error("filter file is too large");
  }
  const warnings = [];
  const trimmed = text.trimStart();
  const source = trimmed.startsWith("{") ? "json" : "edl";
  const parsed = source === "json" ? parseJSONFilter(text, warnings) : parseEDL(text, warnings);
  if (parsed.events.length > maxFilterEvents) {
    throw new Error(`filter file has more than ${maxFilterEvents} events`);
  }
  const events = normalizeFilterEvents(parsed.events);
  if (events.length === 0) throw new Error("filter file contains no usable mute or skip events");
  return {
    source,
    title: parsed.title ?? null,
    label: parsed.label || boundedString(name, maxLabelCharacters) || "Filter",
    events,
    warnings: warnings.slice(0, 20),
  };
}

export function filterToEDL(instructions) {
  const lines = ["# LASERWEB household filter (start end action; 0 = skip, 1 = mute)"];
  for (const event of instructions.events) {
    lines.push(`${event.start.toFixed(3)} ${event.end.toFixed(3)} ${event.action === "skip" ? 0 : 1}`);
  }
  return `${lines.join("\n")}\n`;
}

export function filterToJSON(instructions) {
  return `${JSON.stringify({
    format: filterFormat,
    label: instructions.label,
    ...(instructions.title === null ? {} : { title: instructions.title }),
    events: instructions.events.map(event => ({
      start: formatFilterTime(event.start),
      end: formatFilterTime(event.end),
      action: event.action,
      ...(event.category ? { category: event.category } : {}),
      ...(event.note ? { note: event.note } : {}),
    })),
  }, null, 2)}\n`;
}

export function createPlaybackFilter({ onChange = () => {} } = {}) {
  let instructions = null;
  let enabled = true;
  let pendingMark = null;
  const stats = { skipsApplied: 0, samplesMuted: 0 };

  function activeFor(title) {
    return enabled && instructions !== null &&
      (instructions.title === null || instructions.title === title);
  }

  function changed() {
    try { onChange(summary()); } catch { /* UI callbacks cannot break playback. */ }
  }

  function summary() {
    const events = instructions?.events ?? [];
    return {
      loaded: instructions !== null,
      enabled,
      label: instructions?.label ?? "",
      title: instructions?.title ?? null,
      skips: events.filter(event => event.action === "skip").length,
      mutes: events.filter(event => event.action === "mute").length,
      pendingMark: pendingMark === null ? null : { ...pendingMark },
      skipsApplied: stats.skipsApplied,
      samplesMuted: stats.samplesMuted,
    };
  }

  function load(next) {
    if (next === null || typeof next !== "object" || !Array.isArray(next.events)) {
      throw new Error("filter instructions are malformed");
    }
    instructions = {
      source: next.source ?? "json",
      title: next.title ?? null,
      label: next.label || "Filter",
      events: normalizeFilterEvents(next.events.filter(event =>
        validEvent(event.start, event.end, event.action))),
      warnings: next.warnings ?? [],
    };
    pendingMark = null;
    stats.skipsApplied = 0;
    stats.samplesMuted = 0;
    changed();
  }

  function clear() {
    instructions = null;
    pendingMark = null;
    changed();
  }

  function setEnabled(value) {
    enabled = value === true;
    changed();
  }

  // Return where playback should resume if `positionSeconds` falls inside a
  // skip, following chained or overlapping skips; otherwise null.
  function skipTarget(positionSeconds, title) {
    if (!activeFor(title) || !Number.isFinite(positionSeconds)) return null;
    let target = null;
    let position = positionSeconds;
    for (const event of instructions.events) {
      if (event.action !== "skip") continue;
      if (event.start > position) break;
      if (position < event.end - skipEndToleranceSeconds) {
        target = event.end;
        position = event.end;
      }
    }
    return target;
  }

  function mutedAt(positionSeconds, title) {
    if (!activeFor(title) || !Number.isFinite(positionSeconds)) return false;
    return instructions.events.some(event =>
      event.start <= positionSeconds && positionSeconds < event.end);
  }

  // Zero, in place, decoded samples whose media time falls inside a mute or
  // skip. Audio inside a skip is silenced too, so nothing in the range is heard
  // while a seek is pending or when the title is not seekable.
  function muteAudio(samplesByChannel, ptsSeconds, sampleRate, title) {
    if (!activeFor(title) || !Number.isFinite(ptsSeconds) ||
        !Number.isFinite(sampleRate) || sampleRate <= 0) return 0;
    const sampleCount = samplesByChannel[0]?.length ?? 0;
    const packetEnd = ptsSeconds + sampleCount / sampleRate;
    let muted = 0;
    for (const event of instructions.events) {
      if (event.start >= packetEnd) break;
      if (event.end <= ptsSeconds) continue;
      const first = Math.max(0, Math.floor((event.start - ptsSeconds) * sampleRate));
      const last = Math.min(sampleCount, Math.ceil((event.end - ptsSeconds) * sampleRate));
      if (last <= first) continue;
      for (const samples of samplesByChannel) samples.fill(0, first, last);
      muted += last - first;
    }
    if (muted > 0) stats.samplesMuted += Math.min(muted, sampleCount);
    return Math.min(muted, sampleCount);
  }

  function noteSkipApplied() {
    stats.skipsApplied += 1;
    changed();
  }

  // Household authoring: the first call opens a range at the current position;
  // the second closes it and adds the event. Marks never touch media.
  function toggleMark(action, positionSeconds, title) {
    if (!filterActions.has(action) || !Number.isFinite(positionSeconds)) return null;
    if (pendingMark === null || pendingMark.action !== action) {
      pendingMark = { action, start: Math.max(0, positionSeconds) };
      changed();
      return null;
    }
    const start = Math.min(pendingMark.start, positionSeconds);
    const end = Math.max(pendingMark.start, positionSeconds);
    pendingMark = null;
    if (!validEvent(start, end, action)) { changed(); return null; }
    const base = instructions ?? { source: "household", title: title ?? null,
      label: "Household filter", events: [], warnings: [] };
    if (base.events.length >= maxFilterEvents) { changed(); return null; }
    instructions = { ...base, events: normalizeFilterEvents([...base.events, { start, end, action }]) };
    changed();
    return { start, end, action };
  }

  return {
    load, clear, setEnabled, skipTarget, mutedAt, muteAudio, noteSkipApplied, toggleMark,
    summary,
    get instructions() { return instructions; },
  };
}
