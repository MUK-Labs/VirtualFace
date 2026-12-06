import test from "node:test";
import assert from "node:assert/strict";
import { mapMidiScore } from "../file-mapping.js";
import { createMidiMapping } from "../midi-mapping.js";
import { stammLayout } from "../layouts/stamm.js";

const event = (id, midiNote, channel = 1, extra = {}) => ({
  id, midiNote, pitch: midiNote, channel, track: 2, start: 0.125, duration: 0.75, velocity: 91, ...extra,
});
const source = (notes) => ({ kind: "midi", title: "Local MIDI", notes, duration: 10, warnings: ["Source warning"] });
const key = (id, midiNote, ratio, channelOffset = 0) => ({ id, label: id, midiNote, ratio, channelOffset });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} differs from ${b}`);

test("legacy file playback decodes channel/note addresses into organ pitches", () => {
  const c = key("reference C", 44, 1);
  const seventh = key("harmonic seventh", 37, 7 / 4, 1);
  const input = source([event("c", 44), event("seventh", 37, 2)]);
  const { score, report } = mapMidiScore(input, createMidiMapping({ keys: [c, seventh] }, "legacy"));
  near(score.notes[0].pitch, 60);
  near(score.notes[1].pitch, 60 + 12 * Math.log2(7 / 4));
  assert.deepEqual(score.notes.map((note) => [note.midiNote, note.channel]), [[44, 1], [37, 2]]);
  assert.equal(score.notes[0].sourcePitch, 44);
  assert.deepEqual(score.notes[0].mappingEntry.keys, [c]);
  assert.deepEqual(report.map((row) => row.reason), ["mapped", "mapped"]);
  assert.equal(report[0].sourceNote, input.notes[0]);
});

test("layered file channels preserve distinct versions of the same note number", () => {
  const input = source([event("pythagorean E", 64, 1), event("pure E", 64, 8)]);
  const { score } = mapMidiScore(input, createMidiMapping(stammLayout, "layered"));
  assert.equal(score.notes.length, 2);
  near(score.notes[0].pitch, 60 + 12 * Math.log2(81 / 64));
  near(score.notes[1].pitch, 60 + 12 * Math.log2(5 / 4));
  assert.notEqual(score.notes[0].mappingEntry, score.notes[1].mappingEntry);
});

test("base-channel wrapping and single-channel filtering match live input", () => {
  const c = key("C", 44, 1, 3);
  const map = createMidiMapping({ keys: [c] }, "legacy");
  const input = source([event("wrapped", 44, 2), event("wrong channel", 44, 3)]);
  const { score, report } = mapMidiScore(input, map, { inputChannel: "15" });
  assert.deepEqual(score.notes.map((note) => note.id), ["wrapped"]);
  assert.equal(report[1].reason, "unmapped");

  const oneChannelMap = createMidiMapping({ keys: [key("C", 44, 1)] }, "legacy");
  assert.equal(mapMidiScore(input, oneChannelMap, { inputChannel: "any" }).score.notes.length, 2);
  assert.equal(mapMidiScore(input, oneChannelMap, { inputChannel: "2" }).score.notes.length, 1);
});

test("closest mode snaps every channel and register to an actual key", () => {
  const low = key("low", 10, 1);
  const high = key("high", 11, 3 / 2);
  const input = source([event("below", 0, 3), event("above", 127, 16), event("near G", 67, 10)]);
  const { score } = mapMidiScore(input, createMidiMapping({ keys: [low, high] }, "closest"), { inputChannel: "any" });
  assert.equal(score.notes.length, 3);
  near(score.notes[0].pitch, 60);
  near(score.notes[1].pitch, 60 + 12 * Math.log2(3 / 2));
  assert.equal(score.notes[1].mappingEntry.keys[0], high);
  assert.equal(score.notes[2].mappingEntry.keys[0], high);
  assert.notEqual(score.notes[1].id, score.notes[2].id, "colliding destinations retain independent lifetimes");
});

test("reference shifts are applied once without changing timing or the source", () => {
  const layout = { keys: [key("C", 44, 1)] };
  const input = source([event("c", 44)]);
  const before = structuredClone(input);
  input.notes.forEach(Object.freeze);
  Object.freeze(input.notes);
  Object.freeze(input.warnings);
  Object.freeze(input);
  const { score } = mapMidiScore(input, createMidiMapping(layout, "legacy"), { offsetCents: -5.865 });
  near(score.notes[0].pitch, 60 - 5.865 / 100);
  assert.deepEqual(input, before);
  for (const field of ["id", "start", "duration", "velocity", "track", "midiNote", "channel"]) {
    assert.equal(score.notes[0][field], input.notes[0][field]);
  }
  assert.equal(score.duration, input.duration);
  assert.deepEqual(score.warnings, input.warnings);
  assert.notEqual(score, input);
  assert.notEqual(score.notes[0], input.notes[0]);

  const closestInput = source([event("ordinary C", 60)]);
  const closestMap = createMidiMapping(layout, "closest", { offsetCents: -5.865 });
  near(mapMidiScore(closestInput, closestMap, { offsetCents: -5.865 }).score.notes[0].pitch, 60 - 5.865 / 100);
});

test("unmapped addresses remain in the report while the full timeline is retained", () => {
  const input = source([event("unknown", 127, 16)]);
  const { score, report } = mapMidiScore(input, createMidiMapping({ keys: [key("C", 44, 1)] }, "legacy"));
  assert.deepEqual(score.notes, []);
  assert.equal(score.duration, 10);
  assert.equal(report.length, 1);
  assert.equal(report[0].sourceNote, input.notes[0]);
  assert.equal(report[0].entry, undefined);
  assert.equal(report[0].pitch, undefined);
  assert.equal(report[0].reason, "unmapped");
});

test("invalid source timelines and reference offsets are rejected", () => {
  const map = createMidiMapping({ keys: [] }, "legacy");
  assert.throws(() => mapMidiScore(null, map), /timeline/);
  assert.throws(() => mapMidiScore(source([]), map, { offsetCents: NaN }), /reference/);
});
