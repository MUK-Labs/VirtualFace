import test from "node:test";
import assert from "node:assert/strict";
import { createClosestPitchResolver, createMidiMapping, pitchForKey } from "../midi-mapping.js";
import { mapMuseScore } from "../score-mapping.js";

const keyAt = (id, pitch) => ({ id, ratio: 2 ** ((pitch - 60) / 12), midiNote: Math.round(pitch) });
const scoreAt = (...pitches) => ({
  title: "Tuning comparison", duration: 12, warnings: ["Preserve this warning"], measureCount: 4,
  notes: pitches.map((pitch, index) => ({
    id: `note-${index}`, pitch, sourcePitch: Math.round(pitch), tuning: (pitch - Math.round(pitch)) * 100,
    start: index / 2, duration: 1.25, velocity: 0.73, measure: 2, staff: 1,
  })),
});

test("fractional high-prime score pitches select a different key from rounded MIDI", () => {
  const lower = { id: "48/35", ratio: 48 / 35, midiNote: 65 };
  const upper = { id: "7/5", ratio: 7 / 5, midiNote: 66 };
  const layout = { keys: [upper, lower] };
  const originalPitch = 60 + 12 * Math.log2(11 / 8);
  const { score, report } = mapMuseScore(scoreAt(originalPitch), layout, { mode: "closest" });
  assert.equal(createMidiMapping(layout, "closest").lookup(Math.round(originalPitch), 0).keys[0], upper);
  assert.deepEqual(report[0].entry.keys, [lower]);
  assert.equal(score.notes[0].pitch, pitchForKey(lower));
  assert.equal(score.notes[0].originalPitch, originalPitch);
  assert.equal(report[0].shiftCents, (pitchForKey(lower) - originalPitch) * 100);
  assert.equal(report[0].reason, "mapped");
});

test("organ reference changes the chosen key while entry pitch stays unshifted", () => {
  const c = keyAt("c", 60);
  const upper = keyAt("upper", 60.8);
  const layout = { keys: [c, upper] };
  const source = scoreAt(60.25);
  assert.equal(mapMuseScore(source, layout, { mode: "closest" }).report[0].entry.nearestKey, c);
  const { score, report } = mapMuseScore(source, layout, { mode: "closest", offsetCents: -50 });
  assert.equal(report[0].entry.nearestKey, upper);
  assert.equal(report[0].entry.pitch, pitchForKey(upper));
  assert.equal(score.notes[0].pitch, pitchForKey(upper) - 0.5);
  assert.equal(report[0].pitch, score.notes[0].pitch);
  assert.ok(Math.abs(report[0].shiftCents - 5) < 1e-8);
});

test("fractional midpoint ties choose the lower key and retain deterministic aliases", () => {
  const lower = keyAt("a-lower", 59.25);
  const alias = keyAt("b-alias", 59.25);
  const upper = keyAt("upper", 60.75);
  const originalOrder = [upper, alias, lower];
  for (const keys of [originalOrder, [...originalOrder].reverse()]) {
    const resolve = createClosestPitchResolver({ keys }, { offsetCents: 1.7 });
    const entry = resolve(60.017);
    assert.equal(entry.pitch, pitchForKey(lower));
    assert.deepEqual(entry.keys, [lower, alias]);
    assert.equal(entry.nearestKey, lower);
  }
  assert.deepEqual(originalOrder, [upper, alias, lower], "layout ordering must be untouched");
});

test("closest score playback snaps exactly even inside the availability tolerance", () => {
  const c = keyAt("c", 60);
  const source = scoreAt(60.0004);
  const { score, report } = mapMuseScore(source, { keys: [c] }, { mode: "closest" });
  assert.equal(report[0].originalMatch.available, true);
  assert.equal(score.notes[0].pitch, 60);
  assert.notEqual(score.notes[0].pitch, source.notes[0].pitch);
  assert.ok(Math.abs(report[0].shiftCents + 0.04) < 1e-8);
});

test("source tuning and timeline survive comparison changes and restore exactly", () => {
  const source = scoreAt(60.25, 65.5, 95);
  const snapshot = structuredClone(source);
  source.notes.forEach(Object.freeze);
  Object.freeze(source.notes);
  Object.freeze(source);
  const layout = { keys: [keyAt("c", 60), keyAt("g", 67)] };
  const original = mapMuseScore(source, layout);
  const closest = mapMuseScore(source, layout, { mode: "closest", offsetCents: -5.865 });
  const restored = mapMuseScore(source, layout, { mode: "original", offsetCents: -5.865 });
  assert.deepEqual(source, snapshot);
  for (const mapped of [original, closest, restored]) {
    assert.notEqual(mapped.score, source);
    assert.equal(mapped.score.duration, source.duration, "retain trailing rests");
    assert.equal(mapped.score.title, source.title);
    assert.deepEqual(mapped.score.warnings, source.warnings);
    assert.equal(mapped.score.measureCount, source.measureCount);
    assert.equal(mapped.score.notes.length, source.notes.length);
    mapped.score.notes.forEach((note, index) => {
      assert.notEqual(note, source.notes[index]);
      assert.deepEqual({ ...note, pitch: source.notes[index].pitch },
        { ...source.notes[index], originalPitch: source.notes[index].pitch });
      assert.equal(mapped.report[index].sourceNote, source.notes[index]);
    });
  }
  assert.deepEqual(restored.score.notes, original.score.notes);
  assert.ok(restored.report.every((entry) => entry.reason === "original" && entry.shiftCents === 0));
});

test("original availability is identical in both modes, including missing and out-of-range pitches", () => {
  const layout = { keys: [keyAt("c", 60), keyAt("g", 67)] };
  const offsetCents = -5.865;
  const source = scoreAt(60 + offsetCents / 100, 65.5, 90);
  const original = mapMuseScore(source, layout, { mode: "original", offsetCents });
  const closest = mapMuseScore(source, layout, { mode: "closest", offsetCents });
  assert.deepEqual(original.report.map((item) => item.originalMatch.reason),
    ["available", "unavailable", "out-of-range"]);
  assert.deepEqual(closest.report.map((item) => item.originalMatch),
    original.report.map((item) => item.originalMatch));
  assert.deepEqual(original.score.notes.map((note) => note.pitch), source.notes.map((note) => note.pitch));
  assert.equal(original.score.notes.length, 3, "unavailable source notes remain audible in original mode");
});

test("closest score mapping uses physical range without octave folding or MIDI address restrictions", () => {
  const low = keyAt("low", 48.25);
  const high = { ...keyAt("high", 130.25), midiNote: 150, channelOffset: 20 };
  const layout = { keys: [high, low] };
  const { score, report } = mapMuseScore(scoreAt(20, 130.2, 150), layout, { mode: "closest" });
  assert.deepEqual(report.map((item) => item.entry.nearestKey), [low, high, high]);
  assert.deepEqual(score.notes.map((note) => note.pitch), [pitchForKey(low), pitchForKey(high), pitchForKey(high)]);
  const seventeenth = { id: "seventeenth-c", ratio: (81 / 80) * (64 / 63), midiNote: 60 };
  assert.equal(createMidiMapping({ keys: [seventeenth] }, "layered").unmappedKeys.length, 1);
  const result = mapMuseScore(scoreAt(pitchForKey(seventeenth)), { keys: [seventeenth] }, { mode: "closest" });
  assert.equal(result.report[0].entry.nearestKey, seventeenth);
  assert.equal(result.score.notes[0].pitch, pitchForKey(seventeenth));
});

test("empty or non-playable layouts leave original audio intact and closest notes unmapped", () => {
  const source = scoreAt(60.25, 65.5);
  for (const layout of [{ keys: [] }, { keys: [{ id: "invalid", midiNote: NaN }] }]) {
    const original = mapMuseScore(source, layout);
    const closest = mapMuseScore(source, layout, { mode: "closest" });
    assert.deepEqual(original.score.notes.map((note) => note.pitch), source.notes.map((note) => note.pitch));
    assert.equal(closest.score.notes.length, 0);
    assert.equal(closest.score.duration, source.duration);
    assert.equal(closest.report.length, source.notes.length);
    assert.ok(closest.report.every((item) => item.reason === "unmapped"
      && item.entry === undefined && item.pitch === undefined && item.shiftCents === undefined));
    assert.ok(original.report.every((item) => item.reason === "original"
      && item.entry === undefined && item.originalMatch.reason === "empty-layout"));
  }
});

test("invalid mapping options and non-finite nearest-pitch inputs are rejected", () => {
  const layout = { keys: [keyAt("c", 60)] };
  assert.throws(() => mapMuseScore(null, layout), /no note timeline/);
  assert.throws(() => mapMuseScore(scoreAt(60), layout, { mode: "wrong" }), /Unknown score tuning mode/);
  assert.throws(() => mapMuseScore(scoreAt(60), layout, { offsetCents: Infinity }), /finite/);
  const resolve = createClosestPitchResolver(layout);
  for (const pitch of [NaN, Infinity, "60", undefined]) assert.equal(resolve(pitch), undefined);
});
