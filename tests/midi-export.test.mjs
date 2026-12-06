import test from "node:test";
import assert from "node:assert/strict";
import { exportClosestMidi } from "../midi-export.js";
import { createMidiMapping, pitchForKey } from "../midi-mapping.js";
import { parseMidiFile } from "../midi-file.js";
import { stammLayout } from "../layouts/stamm.js";
import { vogelLayout } from "../layouts/vogel.js";

const keyAt = (id, pitch, midiNote = Math.round(pitch), channelOffset = 0) => ({
  id, label: id, ratio: 2 ** ((pitch - 60) / 12), midiNote, channelOffset,
});
const noteAt = (pitch, start = 0, duration = 1, velocity = 80) => ({ pitch, start, duration, velocity });
const source = (notes, duration = Math.max(0, ...notes.map((note) => note.start + note.duration))) => ({
  title: "Closest organ score", duration, warnings: [],
  notes: notes.map((note, i) => ({ id: i, measure: i + 1, staff: 1, ...note })),
});
const exportWith = (score, layout, options = {}) => exportClosestMidi(score, layout, {
  mapping: createMidiMapping(layout, "legacy"), ...options,
});
const near = (a, b, tolerance = 1 / 1920 + 1e-10) => assert.ok(Math.abs(a - b) <= tolerance, `${a} differs from ${b}`);

// Inspect the SMF independently of the app importer: lengths, statuses, data
// bytes, absolute ticks and final releases must be valid in a plain MIDI player.
function inspect(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chars = (offset, length) => String.fromCharCode(...bytes.slice(offset, offset + length));
  assert.equal(chars(0, 4), "MThd");
  assert.equal(view.getUint32(4), 6);
  assert.equal(view.getUint16(8), 0);
  assert.equal(view.getUint16(10), 1);
  assert.equal(view.getUint16(12), 960);
  assert.equal(chars(14, 4), "MTrk");
  assert.equal(view.getUint32(18), bytes.length - 22);
  let position = 22;
  let tick = 0;
  const events = [];
  const meta = [];
  const held = new Set();
  const vlq = () => {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const byte = bytes[position++];
      assert.notEqual(byte, undefined);
      value = value * 128 + (byte & 127);
      if (!(byte & 128)) return value;
    }
    assert.fail("Invalid variable-length quantity");
  };
  while (position < bytes.length) {
    tick += vlq();
    const status = bytes[position++];
    if (status === 255) {
      const type = bytes[position++];
      const size = vlq();
      assert.ok(position + size <= bytes.length);
      const data = [...bytes.slice(position, position += size)];
      meta.push({ tick, type, data });
      if (type === 47) {
        assert.equal(size, 0);
        assert.equal(position, bytes.length);
      }
      continue;
    }
    assert.ok(status >= 0x80 && status <= 0x9f, "Only explicit Note On/Off messages are emitted");
    const note = bytes[position++];
    const velocity = bytes[position++];
    assert.ok(note < 128 && velocity < 128);
    const address = `${status & 15}:${note}`;
    const on = (status & 0xf0) === 0x90;
    if (on) {
      assert.ok(velocity > 0);
      assert.ok(!held.has(address), "Never overlap Note Ons at one address");
      held.add(address);
    } else {
      assert.ok(held.has(address), "Every Note Off has a matching attack");
      held.delete(address);
    }
    events.push({ tick, status, note, velocity });
  }
  assert.equal(held.size, 0);
  assert.equal(meta.at(-1).type, 47);
  return { events, meta, tick };
}

test("SMF export uses key addresses, note velocities and performance timing without bends", () => {
  const layout = { id: "custom", keys: [keyAt("C", 60, 12, 3), keyAt("G", 67, 25, 4)] };
  const score = source([noteAt(60.2, 0.123456, 0.654321, 99), noteAt(67.1, 1.333333, 2.765432, 45)], 5.67891);
  const result = exportWith(score, layout, { baseChannel: 15 });
  assert.ok(result.bytes instanceof Uint8Array);
  const raw = inspect(result.bytes);
  assert.deepEqual(raw.events.filter((e) => e.status >> 4 === 9).map(({ status, note, velocity }) => ({ status, note, velocity })), [
    { status: 0x91, note: 12, velocity: 99 }, { status: 0x92, note: 25, velocity: 45 },
  ]);
  assert.deepEqual(raw.meta.find((m) => m.type === 0x51).data, [7, 161, 32]);
  const imported = parseMidiFile(result.bytes);
  assert.deepEqual(imported.notes.map(({ midiNote, channel, velocity }) => [midiNote, channel, velocity]), [[12, 2, 99], [25, 3, 45]]);
  imported.notes.forEach((note, index) => {
    near(note.start, score.notes[index].start, 1 / 3840 + 1e-10);
    near(note.start + note.duration, score.notes[index].start + score.notes[index].duration, 1 / 3840 + 1e-10);
  });
  near(imported.duration, score.duration, 1 / 3840 + 1e-10);
  near(result.duration, imported.duration);
  assert.equal(imported.warnings.length, 0);
  assert.equal(result.noteCount, 2);
  assert.equal(result.mergedCount, 0);
});

test("fractional pitches and organ reference use the same exact closest keys as preview", () => {
  const lower = { id: "48/35", label: "lower", ratio: 48 / 35, midiNote: 1 };
  const upper = { id: "7/5", label: "upper", ratio: 7 / 5, midiNote: 2 };
  const layout = { keys: [upper, lower] };
  const original = 60 + 12 * Math.log2(11 / 8);
  const result = exportWith(source([noteAt(original)]), layout);
  assert.equal(result.report[0].key, lower);
  assert.equal(parseMidiFile(result.bytes).notes[0].midiNote, 1);
  const shifted = exportWith(source([noteAt(original)]), layout, { offsetCents: -40 });
  assert.equal(shifted.report[0].key, upper);
  assert.equal(shifted.report[0].pitch, pitchForKey(upper) - 0.4);
  assert.equal(parseMidiFile(shifted.bytes).notes[0].midiNote, 2);
});

test("selected legacy and layered profiles encode their different addresses and wrapped channels", () => {
  for (const layout of [stammLayout, vogelLayout]) {
    const key = layout.keys.find((candidate) => {
      const legacy = createMidiMapping(layout, "legacy").forKey(candidate);
      const layered = createMidiMapping(layout, "layered").forKey(candidate);
      return layered && (legacy.note !== layered.note || legacy.channelOffset !== layered.channelOffset);
    });
    assert.ok(key);
    const score = source([noteAt(pitchForKey(key))]);
    for (const profile of ["legacy", "layered"]) {
      const mapping = createMidiMapping(layout, profile);
      const result = exportClosestMidi(score, layout, { mapping, baseChannel: 16 });
      const chosenAddress = mapping.forKey(result.report[0].key);
      const note = parseMidiFile(result.bytes).notes[0];
      assert.equal(note.midiNote, chosenAddress.note);
      assert.equal(note.channel, chosenAddress.channelOffset % 16 || 16);
      inspect(result.bytes);
    }
  }
});

test("overlapping and nested same-address notes hold to the last release, adjacent notes reattack", () => {
  const layout = { keys: [keyAt("C", 60, 7)] };
  const score = source([
    noteAt(60, 0, 4, 70), noteAt(60.1, 1, 0.5, 120), noteAt(59.9, 3, 2, 60),
    noteAt(60, 5, 1, 91), noteAt(60, 5, 0.25, 99), noteAt(60, 7, 1, 30),
  ], 9);
  const result = exportWith(score, layout);
  const decoded = parseMidiFile(result.bytes);
  assert.equal(result.noteCount, 3);
  assert.equal(result.mergedCount, 3);
  assert.deepEqual(decoded.notes.map(({ start, duration, velocity }) => [start, duration, velocity]), [[0, 5, 70], [5, 1, 91], [7, 1, 30]]);
  assert.ok(result.warnings.some((warning) => warning.includes("3 overlapping notes")));
  const events = inspect(result.bytes).events;
  assert.deepEqual(events.filter((event) => event.tick === 5 * 1920).map((event) => event.status), [0x80, 0x90]);
});

test("same notes on separate output channels retain independent attacks and releases", () => {
  const layout = { keys: [keyAt("C", 60, 9, 0), keyAt("G", 67, 9, 1)] };
  const result = exportWith(source([noteAt(60, 0, 2, 80), noteAt(67, 1, 3, 90)]), layout);
  assert.equal(result.noteCount, 2);
  assert.equal(result.mergedCount, 0);
  assert.deepEqual(parseMidiFile(result.bytes).notes.map(({ midiNote, channel, start, duration }) => [midiNote, channel, start, duration]), [[9, 1, 0, 2], [9, 2, 1, 3]]);
  inspect(result.bytes);
});

test("missing output addresses block the entire file without substituting a worse key", () => {
  const seventeenth = keyAt("seventeenth-c", 60 + 12 * Math.log2((81 / 80) * (64 / 63)), 100, 8);
  const c = keyAt("c", 60);
  const layout = { keys: [c, seventeenth] };
  const score = source([noteAt(60), noteAt(pitchForKey(seventeenth), 1)]);
  const result = exportClosestMidi(score, layout, { mapping: createMidiMapping(layout, "layered") });
  assert.equal(result.bytes, null);
  assert.equal(result.noteCount, 0);
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].key, seventeenth);
  assert.equal(result.missing[0].sourceNote, score.notes[1]);
  assert.equal(result.missing[0].reason, "no-address");
  assert.ok(result.warnings.some((warning) => warning.includes("No MIDI file was created")));
  assert.ok(exportWith(score, layout).bytes);
});

test("unaddressed deterministic equal-pitch alias and empty layout are reported", () => {
  const alias = keyAt("a-no-address", 60, 200);
  const layout = { keys: [keyAt("b-addressed", 60), alias] };
  const blocked = exportWith(source([noteAt(60)]), layout);
  assert.equal(blocked.bytes, null);
  assert.equal(blocked.missing[0].key, alias, "Match closest preview's actual chosen key");
  const empty = exportWith(source([noteAt(60)]), { keys: [] });
  assert.equal(empty.bytes, null);
  assert.equal(empty.missing[0].reason, "no-key");
  assert.equal(empty.missing[0].key, undefined);
});

test("out-of-register notes use physical edge addresses and source data stays untouched", () => {
  const layout = { keys: [keyAt("low", 48, 21), keyAt("high", 84, 89)] };
  const score = source([noteAt(10, 0, 1, 1), noteAt(120, 1, 1, 127)], 4);
  const before = structuredClone(score);
  score.notes.forEach(Object.freeze);
  Object.freeze(score.notes);
  Object.freeze(score);
  const result = exportWith(score, layout, { offsetCents: -5.865 });
  assert.deepEqual(score, before);
  assert.deepEqual(parseMidiFile(result.bytes).notes.map((note) => note.midiNote), [21, 89]);
  assert.equal(result.report[0].sourceNote, score.notes[0]);
  assert.equal(result.duration, 4);
});

test("positive sub-tick notes survive and the track extends through their explicit release", () => {
  const layout = { keys: [keyAt("c", 60)] };
  const result = exportWith(source([noteAt(60, 1, 1e-7)], 1.0000001), layout);
  const imported = parseMidiFile(result.bytes);
  assert.equal(imported.notes.length, 1);
  near(imported.notes[0].duration, 1 / 1920, 1e-10);
  near(imported.duration, 1 + 1 / 1920, 1e-10);
  assert.ok(result.warnings.some((warning) => warning.includes("one tick")));
  inspect(result.bytes);
});

test("long gaps use valid four-byte deltas and preserve trailing silence", () => {
  const layout = { keys: [keyAt("c", 60)] };
  const result = exportWith(source([noteAt(60, 10 * 3600, 2)], 24 * 3600), layout);
  const imported = parseMidiFile(result.bytes);
  assert.equal(imported.notes[0].start, 36000);
  assert.equal(imported.duration, 86400);
  inspect(result.bytes);
  const lastTick = exportWith(source([noteAt(60, 86400 - 1e-7, 1e-7)], 86400), layout);
  const lastNote = parseMidiFile(lastTick.bytes);
  assert.equal(lastNote.duration, 86400);
  near(lastNote.notes[0].duration, 1 / 1920, 1e-10);
  assert.ok(lastTick.warnings.some((warning) => warning.includes("one tick")));
  inspect(lastTick.bytes);
});

test("invalid mapping, timing, velocity and non-MuseScore inputs are rejected", () => {
  const layout = { keys: [keyAt("c", 60)] };
  const valid = source([noteAt(60)]);
  for (const id of ["tuned", "closest", "unknown"]) {
    assert.throws(() => exportClosestMidi(valid, layout, { mapping: { id, forKey() {} } }), /without pitch bend/);
  }
  for (const baseChannel of [0, 17, 1.5, "1", NaN]) assert.throws(() => exportWith(valid, layout, { baseChannel }), /base channel/);
  assert.throws(() => exportWith(valid, layout, { offsetCents: Infinity }), /finite/);
  assert.throws(() => exportWith({ ...valid, kind: "midi" }, layout), /MuseScore/);
  assert.throws(() => exportWith(source([]), layout), /playable notes/);
  assert.throws(() => exportWith(null, layout), /playable notes/);
  for (const duration of [NaN, Infinity, -1, 86401]) assert.throws(() => exportWith({ ...valid, duration }, layout), /score duration/);
  for (const patch of [{ pitch: NaN }, { start: -1 }, { start: Infinity }, { duration: 0 }, { duration: -1 }, { duration: Infinity }, { start: 86400, duration: 1 }]) {
    assert.throws(() => exportWith({ ...valid, notes: [{ ...valid.notes[0], ...patch }] }, layout), /pitch or note duration/);
  }
  for (const velocity of [0, 128, -1, 64.5, NaN, undefined]) {
    assert.throws(() => exportWith({ ...valid, notes: [{ ...valid.notes[0], velocity }] }, layout), /velocity/);
  }
});

test("invalid addresses are blocked before serializing malformed MIDI messages", () => {
  const key = keyAt("c", 60);
  for (const address of [{ note: -1, channelOffset: 0 }, { note: 128, channelOffset: 0 }, { note: 60, channelOffset: 16 }, { note: 60.5, channelOffset: 0 }]) {
    const result = exportClosestMidi(source([noteAt(60)]), { keys: [key] }, { mapping: { id: "legacy", forKey: () => address } });
    assert.equal(result.bytes, null);
    assert.equal(result.missing.length, 1);
  }
});
