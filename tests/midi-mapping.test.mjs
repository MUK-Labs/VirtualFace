import test from "node:test";
import assert from "node:assert/strict";
import { createMidiMapping, matchPitch, pitchForKey, LAYER_CENTS } from "../midi-mapping.js";
import { stammLayout } from "../layouts/stamm.js";
import { vogelLayout } from "../layouts/vogel.js";

test("legacy addresses are unchanged for every built-in physical key", () => {
  for (const layout of [stammLayout, vogelLayout]) {
    const map = createMidiMapping(layout, "legacy");
    assert.equal(map.unmappedKeys.length, 0);
    assert.equal(map.entries.length, layout.keys.length);
    for (const key of layout.keys) {
      const entry = map.lookup(key.midiNote, key.channelOffset ?? 0);
      assert.deepEqual(entry.keys, [key]);
      assert.equal(map.forKey(key), entry);
      assert.equal(entry.pitch, pitchForKey(key));
    }
  }
});

test("layered addresses are stable across layouts, registers and key order", () => {
  const seen = new Map();
  for (const layout of [stammLayout, vogelLayout]) {
    const map = createMidiMapping(layout, "layered");
    const reversed = createMidiMapping({ keys: [...layout.keys].reverse() }, "layered");
    assert.equal(map.banks, 16);
    for (const entry of map.entries) {
      assert.ok(entry.channelOffset >= 0 && entry.channelOffset <= 15);
      assert.ok(entry.note >= 0 && entry.note <= 127);
      const identity = Math.round(((entry.pitch % 12) + 12) % 12 * 1e7);
      const address = `${entry.channelOffset}:${entry.note % 12}`;
      if (seen.has(identity)) assert.equal(seen.get(identity), address);
      seen.set(identity, address);
      for (const key of entry.keys) {
        assert.ok(Math.abs(entry.pitch - pitchForKey(key)) < 1e-9);
        assert.equal(reversed.forKey(key).note, entry.note);
        assert.equal(reversed.forKey(key).channelOffset, entry.channelOffset);
      }
    }
  }
  assert.equal(LAYER_CENTS.flat().length, 184);
});

test("channel 1 retains Pythagorean reference and aliases identical physical keys", () => {
  const map = createMidiMapping(stammLayout, "layered");
  const c = map.lookup(60, 0);
  assert.ok(c.keys.length >= 2);
  assert.equal(c.pitch, 60);
  const e = map.lookup(64, 0);
  assert.ok(Math.abs(e.pitch - (60 + 12 * Math.log2(81 / 64))) < 1e-9);
  const ePure = map.entries.find((entry) => Math.abs(entry.pitch - (60 + 12 * Math.log2(5 / 4))) < 1e-9);
  assert.equal(ePure.note, 64);
  assert.notEqual(ePure.channelOffset, 0);
  assert.equal(map.lookup(72, 0).pitch - c.pitch, 12);
});

test("the seventeenth C variant is reported rather than silently colliding", () => {
  const keys = [0, 12].map((octave) => ({
    id: String(octave), ratio: 2 ** (octave / 12) * (81 / 80) * (64 / 63), midiNote: 60 + octave,
  }));
  const map = createMidiMapping({ keys }, "layered");
  assert.deepEqual(map.unmappedKeys, keys);
  assert.equal(map.entries.length, 0);
  assert.equal(map.warnings.length, 1);
});

test("unknown custom tunings stay unmapped, with explicit reference comparison", () => {
  const c = { id: "c", ratio: 1, midiNote: 60 };
  const cAlias = { ...c, id: "c-alias" };
  const g = { id: "g", ratio: 1.5, midiNote: 67 };
  const layout = { keys: [c, cAlias, g] };
  const target = 60 - 5.865 / 100;
  assert.equal(matchPitch(layout, target).available, false);
  const aligned = matchPitch(layout, target, { offsetCents: -5.865 });
  assert.equal(aligned.available, true);
  assert.deepEqual(aligned.keys, [c, cAlias]);
  assert.equal(aligned.errorCents, 0);
  assert.equal(matchPitch(layout, 40).reason, "out-of-range");
  const eleven = 60 + 12 * Math.log2(11 / 8);
  const missing = matchPitch(layout, eleven);
  assert.equal(missing.available, false);
  assert.equal(missing.reason, "unavailable");
  assert.equal(createMidiMapping({ keys: [{ ratio: 11 / 8, midiNote: 65 }] }, "layered").unmappedKeys.length, 1);
});

test("invalid inputs cannot yield a valid matching address", () => {
  assert.throws(() => createMidiMapping(stammLayout, "unknown"), /Unknown MIDI mapping/);
  assert.equal(matchPitch(stammLayout, Infinity).available, false);
  assert.equal(matchPitch({ keys: [] }, 60).reason, "empty-layout");
});
