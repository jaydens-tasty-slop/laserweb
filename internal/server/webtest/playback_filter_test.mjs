import assert from "node:assert/strict";
import test from "node:test";
import { createPlaybackFilter, filterFormat, filterToEDL, filterToJSON, formatFilterTime,
  maxFilterEvents, normalizeFilterEvents, parseFilterInstructions,
  parseFilterTime } from "../web/playback-filter.js";

test("times parse as seconds or clock strings and format back exactly", () => {
  assert.equal(parseFilterTime("12.5"), 12.5);
  assert.equal(parseFilterTime(7), 7);
  assert.equal(parseFilterTime("01:02:03.250"), 3723.25);
  assert.equal(parseFilterTime("2:03"), 123);
  assert.ok(Number.isNaN(parseFilterTime("1:75")));
  assert.ok(Number.isNaN(parseFilterTime("-3")));
  assert.ok(Number.isNaN(parseFilterTime(Infinity)));
  assert.ok(Number.isNaN(parseFilterTime(null)));
  assert.equal(formatFilterTime(3723.25), "01:02:03.250");
});

test("EDL maps cut and commercial to skip, mute to mute, and ignores scene markers", () => {
  const parsed = parseFilterInstructions([
    "# comment",
    "10 12 0",
    "20 21.5 1",
    "30 31 2",
    "40 45 3",
    "00:01:00 00:01:02",
    "#100 #200 0",
    "9 8 0",
    "1 2 7",
    "",
  ].join("\n"), { name: "movie.edl" });
  assert.equal(parsed.source, "edl");
  assert.equal(parsed.label, "movie.edl");
  assert.equal(parsed.title, null);
  assert.deepEqual(parsed.events.map(event => [event.start, event.end, event.action]), [
    [10, 12, "skip"], [20, 21.5, "mute"], [40, 45, "skip"], [60, 62, "skip"],
  ]);
  assert.equal(parsed.warnings.length, 3);
});

test("JSON instructions bind to a title and keep bounded labels and notes", () => {
  const parsed = parseFilterInstructions(JSON.stringify({
    format: filterFormat,
    label: "Family night",
    title: 2,
    events: [
      { start: "00:00:05.000", end: "00:00:06.500", action: "mute", category: "language", note: "one word" },
      { start: 1, end: 3, action: "skip" },
      { start: 4, end: 2, action: "skip" },
      { start: 1, end: 2, action: "blur" },
    ],
  }));
  assert.equal(parsed.source, "json");
  assert.equal(parsed.title, 2);
  assert.equal(parsed.label, "Family night");
  assert.deepEqual(parsed.events, [
    { start: 1, end: 3, action: "skip" },
    { start: 5, end: 6.5, action: "mute", category: "language", note: "one word" },
  ]);
  assert.equal(parsed.warnings.length, 2);
});

test("malformed, oversized, empty, and wrong-format files are rejected", () => {
  assert.throws(() => parseFilterInstructions("{"), /not valid JSON/);
  assert.throws(() => parseFilterInstructions('{"format":"other","events":[]}'), /must have format/);
  assert.throws(() => parseFilterInstructions(JSON.stringify({ format: filterFormat, title: 0,
    events: [{ start: 1, end: 2, action: "skip" }] })), /positive integer/);
  assert.throws(() => parseFilterInstructions("# nothing\n"), /no usable/);
  assert.throws(() => parseFilterInstructions(42), /must be text/);
  assert.throws(() => parseFilterInstructions("x".repeat(1024 * 1024 + 1)), /too large/);
  const many = Array.from({ length: maxFilterEvents + 1 }, (_, index) => `${index * 2} ${index * 2 + 1} 1`);
  assert.throws(() => parseFilterInstructions(many.join("\n")), /more than/);
});

test("overlapping and touching ranges of one action merge; actions stay separate", () => {
  assert.deepEqual(normalizeFilterEvents([
    { start: 5, end: 8, action: "skip" },
    { start: 1, end: 3, action: "skip" },
    { start: 3, end: 4, action: "skip", note: "joined" },
    { start: 2, end: 6, action: "mute" },
  ]), [
    { start: 1, end: 4, action: "skip", note: "joined" },
    { start: 2, end: 6, action: "mute" },
    { start: 5, end: 8, action: "skip" },
  ]);
});

test("skip targets follow chained skips and ignore landings at a skip's end", () => {
  const filter = createPlaybackFilter();
  filter.load(parseFilterInstructions("10 20 0\n20 25 0\n40 50 0\n"));
  assert.equal(filter.skipTarget(9.99, 1), null);
  assert.equal(filter.skipTarget(10, 1), 25);
  assert.equal(filter.skipTarget(24.97, 1), null);
  assert.equal(filter.skipTarget(41, 1), 50);
  assert.equal(filter.skipTarget(NaN, 1), null);
  filter.setEnabled(false);
  assert.equal(filter.skipTarget(41, 1), null);
});

test("title-bound filters apply only to their title", () => {
  const filter = createPlaybackFilter();
  filter.load({ title: 3, events: [{ start: 1, end: 2, action: "skip" }] });
  assert.equal(filter.skipTarget(1.5, 1), null);
  assert.equal(filter.skipTarget(1.5, 3), 2);
  assert.equal(filter.mutedAt(1.5, 1), false);
  assert.equal(filter.mutedAt(1.5, 3), true);
});

test("mutes zero exactly the decoded samples inside mute and skip ranges", () => {
  const filter = createPlaybackFilter();
  filter.load(parseFilterInstructions("1.0 1.5 1\n3 4 0\n"));
  const sampleRate = 10;
  const left = new Float32Array(20).fill(1);
  const right = new Float32Array(20).fill(1);
  // Packet covers media time 0.5 s to 2.5 s.
  assert.equal(filter.muteAudio([left, right], 0.5, sampleRate, 1), 5);
  assert.deepEqual([...left], [1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual([...right], [...left]);
  const skipped = new Float32Array(10).fill(1);
  assert.equal(filter.muteAudio([skipped], 3.2, sampleRate, 1), 8);
  assert.deepEqual([...skipped], [0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
  const untouched = new Float32Array(4).fill(1);
  assert.equal(filter.muteAudio([untouched], 5, sampleRate, 1), 0);
  assert.equal(filter.muteAudio([untouched], 1, 0, 1), 0);
  assert.equal(filter.summary().samplesMuted, 13);
});

test("household marks open and close ranges and build an exportable filter", () => {
  const changes = [];
  const filter = createPlaybackFilter({ onChange: summary => changes.push(summary) });
  assert.equal(filter.toggleMark("mute", 12, 1), null);
  assert.deepEqual(filter.summary().pendingMark, { action: "mute", start: 12 });
  assert.deepEqual(filter.toggleMark("mute", 14.5, 1), { start: 12, end: 14.5, action: "mute" });
  assert.equal(filter.toggleMark("skip", 20, 1), null);
  assert.equal(filter.toggleMark("mute", 21, 1), null);
  assert.deepEqual(filter.summary().pendingMark, { action: "mute", start: 21 });
  assert.equal(filter.toggleMark("mute", 21, 1), null);
  assert.equal(filter.toggleMark("blur", 30, 1), null);
  const summary = filter.summary();
  assert.equal(summary.loaded, true);
  assert.equal(summary.label, "Household filter");
  assert.equal(summary.mutes, 1);
  assert.equal(summary.skips, 0);
  assert.ok(changes.length >= 4);
  assert.equal(filterToEDL(filter.instructions),
    "# LASERWEB household filter (start end action; 0 = skip, 1 = mute)\n12.000 14.500 1\n");
  const reparsed = parseFilterInstructions(filterToJSON(filter.instructions));
  assert.equal(reparsed.title, 1);
  assert.deepEqual(reparsed.events, [{ start: 12, end: 14.5, action: "mute" }]);
});

test("skip accounting, clearing, and callback failures do not affect playback state", () => {
  const filter = createPlaybackFilter({ onChange: () => { throw new Error("ui failed"); } });
  filter.load(parseFilterInstructions("1 2 0\n"));
  filter.noteSkipApplied();
  assert.equal(filter.summary().skipsApplied, 1);
  filter.clear();
  assert.equal(filter.summary().loaded, false);
  assert.equal(filter.instructions, null);
  assert.equal(filter.skipTarget(1.5, 1), null);
  assert.throws(() => filter.load(null), /malformed/);
});
