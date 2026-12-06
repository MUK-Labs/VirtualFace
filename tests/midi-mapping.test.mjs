import test from "node:test";
import assert from "node:assert/strict";
import { createMidiMapping, resolveMidiInput, matchPitch, pitchForKey, LAYER_CENTS } from "../midi-mapping.js";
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

const keyAt = (id, pitch) => ({ id, ratio: 2 ** ((pitch - 60) / 12), midiNote: Math.round(pitch) });

test("closest mapping uses cents distance and lower-pitch midpoint ties", () => {
  // At MIDI 60, 59 and 61 are equally distant in cents. In Hz, 59 would
  // misleadingly remain nearer even when the upper pitch is less than 61.
  const lower = keyAt("lower", 59);
  const upper = keyAt("upper", 60.98);
  const map = createMidiMapping({ keys: [lower, upper] }, "closest");
  assert.equal(map.lookup(60, 0).keys[0], upper);
  assert.ok(Math.abs(map.lookup(60, 0).errorCents + 98) < 1e-8);
  const equalUpper = keyAt("equal-upper", 61);
  for (const keys of [[lower, equalUpper], [equalUpper, lower]]) {
    assert.equal(createMidiMapping({ keys }, "closest").lookup(60, 0).keys[0], lower);
  }
});

test("closest mapping covers all MIDI notes and clamps to the available register", () => {
  const low = keyAt("low", 48.25);
  const high = keyAt("high", 72.25);
  const map = createMidiMapping({ keys: [low, high] }, "closest");
  assert.equal(map.id, "closest");
  assert.equal(map.banks, 1);
  assert.equal(map.entries.length, 128);
  assert.equal(map.lookup(0, 0).keys[0], low);
  assert.equal(map.lookup(127, 0).keys[0], high);
  assert.equal(map.lookup(48, 0).pitch, pitchForKey(low));
  assert.equal(map.lookup(48, 0).targetPitch, 48);
  assert.equal(map.lookup(48, 0).approximate, true);
  assert.equal(map.forKey(low).note, 48);
  assert.equal(map.forKey(high).note, 72);
});

test("closest mapping applies the organ reference before choosing a key", () => {
  const c = keyAt("c", 60);
  const upper = keyAt("upper", 60.8);
  const layout = { keys: [c, upper] };
  assert.equal(createMidiMapping(layout, "closest").lookup(60, 0).keys[0], c);
  const map = createMidiMapping(layout, "closest", { offsetCents: -70 });
  const entry = map.lookup(60, 0);
  assert.equal(entry.keys[0], upper);
  assert.equal(entry.pitch, pitchForKey(upper), "reference must not be baked into entry.pitch");
  assert.ok(Math.abs(entry.errorCents + 10) < 1e-8);
});

test("closest mapping keeps equal-pitch aliases and marks unreachable keys", () => {
  const c = keyAt("c", 60);
  const alias = keyAt("c-alias", 60);
  const nearby = keyAt("nearby", 60.1);
  const cSharp = keyAt("c-sharp", 61);
  const map = createMidiMapping({ keys: [alias, nearby, cSharp, c] }, "closest");
  assert.deepEqual(map.lookup(60, 0).keys, [c, alias]);
  assert.equal(map.lookup(60, 0).approximate, false);
  assert.equal(map.forKey(c), map.forKey(alias));
  assert.equal(map.forKey(nearby), undefined);
  assert.deepEqual(map.unmappedKeys, [nearby]);
});

test("closest mapping rejects invalid inputs and handles empty layouts", () => {
  const map = createMidiMapping(stammLayout, "closest");
  for (const note of [-1, 128, 60.5, NaN, Infinity, "60"]) assert.equal(map.lookup(note, 0), undefined);
  assert.equal(map.lookup(60, 1), undefined);
  assert.equal(map.lookup(60, -1), undefined);
  assert.throws(() => createMidiMapping(stammLayout, "closest", { offsetCents: NaN }), /finite/);
  const empty = createMidiMapping({ keys: [] }, "closest");
  assert.equal(empty.entries.length, 0);
  assert.equal(empty.lookup(60, 0), undefined);
  assert.equal(empty.warnings.length, 1);
});

test("live and file input share channel filters and wrapped base-channel banks", () => {
  const closest = createMidiMapping(stammLayout, "closest");
  assert.equal(resolveMidiInput(closest, 60, 16), closest.lookup(60, 0));
  assert.equal(resolveMidiInput(closest, 60, 8, "8"), closest.lookup(60, 0));
  assert.equal(resolveMidiInput(closest, 60, 9, "8"), undefined);
  const legacy = createMidiMapping(stammLayout, "legacy");
  const secondBank = legacy.entries.find((entry) => entry.channelOffset === 1);
  assert.equal(resolveMidiInput(legacy, secondBank.note, 1, "16"), secondBank);
  assert.equal(resolveMidiInput(legacy, secondBank.note, 1, "any"), undefined);
  for (const channel of [0, 17, 1.5, "1", NaN]) assert.equal(resolveMidiInput(closest, 60, channel), undefined);
  for (const base of ["", null, 0, 17, "bad", 1.5]) assert.equal(resolveMidiInput(closest, 60, 1, base), undefined);
  assert.equal(resolveMidiInput(closest, "60", 1), undefined);
});
