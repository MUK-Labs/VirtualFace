// Layered JI v1 is a fixed address table, shared by both built-in layouts.
// Columns are conventional chromatic note names; +12 always means an octave.
// The first layer is Pythagorean C, C#, D, Eb, E, F, F#, G, Ab, A, Bb, B.
// Further layers are ranked by distance from that reference, lower first on
// ties. A layer is NOT a uniform cents transposition across the keyboard.
// These offsets were enumerated from the original Vogel/Stamm pitch catalogs.
// Keep existing positions fixed if the catalog is extended in a later version.
// C +48.7703814 cents is the seventeenth C variant and has no v1 address.
export const LAYERED_MAPPING_VERSION = 1;
export const LAYER_CENTS = Object.freeze([
  [0, -5.7578022, 5.7578022, -7.71152299, 7.71152299, -19.55256881, 19.55256881, -21.5062896, 21.5062896, -27.2640918, 27.2640918, -29.21781259, 29.21781259, -43.01257919, 43.01257919, -48.7703814],
  [13.68500606, 11.73128527, 19.44280826, 5.97348307, -2.06348134, 33.23757487, -7.82128354, -9.77500433, 38.99537707, 40.94909786, -15.53280653, -29.32757314, -35.08537534, -37.03909613, -58.54538572],
  [3.91000173, 1.95628094, 9.66780393, -3.80152126, 11.62152472, -15.64256708, 23.46257054, -17.59628787, 25.41629133, -23.35409007, 31.17409353, -25.30781086, -39.10257746, -44.86037967, 52.68038313],
  [-5.8650026, -3.91128181, -11.6228048, -13.57652559, 1.8465204, 9.8834848, -25.4175714, -27.37129219, 15.641287, -33.1290944, 21.3990892, 23.35280999, 37.1475766, -54.63538399, 42.9053788, 44.85909959],
  [7.82000346, 5.86628267, 13.57780566, 0.10848047, 15.53152645, -7.92848393, 27.37257227, -13.68628614, 33.13037447, -19.44408834, 35.08409526, -21.39780913, -35.19257573, -40.95037794, 56.59038486, -42.90409872],
  [-1.95500087, -7.71280307, 3.80280134, -9.66652386, 5.75652213, -21.50756967, 17.59756794, -23.46129046, 19.55128873, -29.21909267, 25.30909093, 27.26281172, 41.05757833, -50.72538226, 46.81538053],
  [11.73000519, 9.7762844, 17.4878074, 4.0184822, -4.0184822, 31.282574, -9.7762844, -11.73000519, 37.0403762, 38.99409699, -17.4878074, -31.282574, -37.0403762, -38.99409699],
  [1.95500087, -3.80280134, 7.71280307, -5.75652213, 9.66652386, -17.59756794, 21.50756967, -19.55128873, 23.46129046, -25.30909093, 29.21909267, -27.26281172, -41.05757833, -46.81538053, 50.72538226],
  [-7.82000346, -5.86628267, -13.57780566, -15.53152645, -0.10848047, 7.92848393, -27.37257227, 13.68628614, -35.08409526, 19.44408834, 21.39780913, 35.19257573, -56.59038486, 40.95037794, 42.90409872],
  [5.8650026, 3.91128181, 11.6228048, -1.8465204, 13.57652559, -9.8834848, 25.4175714, -15.641287, 27.37129219, -21.3990892, 33.1290944, -23.35280999, -37.1475766, -42.9053788, 54.63538399, -44.85909959],
  [-3.91000173, -1.95628094, -9.66780393, -11.62152472, 3.80152126, 11.83848566, -23.46257054, 15.64256708, -25.41629133, 17.59628787, -31.17409353, 23.35409007, 25.30781086, 39.10257746, -52.68038313, 44.86037967],
  [9.77500433, 7.82128354, 15.53280653, 2.06348134, -5.97348307, 29.32757314, -11.73128527, -13.68500606, 35.08537534, 37.03909613, -19.44280826, -33.23757487, -38.99537707, 58.54538572, -40.94909786],
].map((row) => Object.freeze(row)));

const ADDRESS_TOLERANCE_CENTS = 0.00001;
const addressId = (note, offset) => `${offset}:${note}`;

export function pitchForKey(key) {
  return Number.isFinite(key.ratio) && key.ratio > 0
    ? 60 + 12 * Math.log2(key.ratio)
    : Number(key.midiNote);
}

function layeredAddress(pitch) {
  // Some spelled variants cross the nearest semitone boundary. Try adjacent
  // note names as well so, for example, D+ remains a D in the piano roll.
  const nearest = Math.round(pitch);
  for (const note of [nearest, nearest - 1, nearest + 1]) {
    if (note < 0 || note > 127) continue;
    const cents = (pitch - note) * 100;
    const channelOffset = LAYER_CENTS[note % 12]
      .findIndex((offset) => Math.abs(offset - cents) <= ADDRESS_TOLERANCE_CENTS);
    if (channelOffset !== -1) return { note, channelOffset };
  }
  return null;
}

// Reuse the physical pitch inventory for both integer MIDI addresses and
// fractional score pitches. The reference offset affects comparison only.
export function createClosestPitchResolver(layout, { offsetCents = 0 } = {}) {
  if (!Number.isFinite(offsetCents)) throw new Error("The organ reference offset must be finite.");
  // Compare logarithmic pitches, not frequency differences. Sorting first
  // makes equal-distance ties consistently choose the lower sounding key.
  const candidates = layout.keys.map((key) => ({ key, pitch: pitchForKey(key) }))
    .filter(({ pitch }) => Number.isFinite(pitch))
    .sort((a, b) => a.pitch - b.pitch || String(a.key.id ?? "").localeCompare(String(b.key.id ?? "")));
  const groups = [];
  for (const { key, pitch } of candidates) {
    const previous = groups.at(-1);
    if (previous && Math.abs(previous.pitch - pitch) * 100 <= ADDRESS_TOLERANCE_CENTS) previous.keys.push(key);
    else groups.push({ pitch, keys: [key] });
  }
  const shift = offsetCents / 100;
  return (targetPitch) => {
    if (!Number.isFinite(targetPitch) || !groups.length) return undefined;
    let best = groups[0];
    let distance = Math.abs(targetPitch - best.pitch - shift);
    for (const group of groups.slice(1)) {
      const nextDistance = Math.abs(targetPitch - group.pitch - shift);
      // Permit floating-point roundoff at an exact midpoint, while retaining
      // the lower key selected first. No octave folding at the range edges.
      if (nextDistance < distance - 1e-10) {
        best = group;
        distance = nextDistance;
      }
    }
    const errorCents = (targetPitch - best.pitch - shift) * 100;
    return {
      pitch: best.pitch, keys: best.keys, nearestKey: best.keys[0],
      targetPitch, errorCents,
      approximate: Math.abs(errorCents) > ADDRESS_TOLERANCE_CENTS,
    };
  };
}

function closestMidiMapping(layout, offsetCents) {
  const resolvePitch = createClosestPitchResolver(layout, { offsetCents });
  const entries = [];
  const byKey = new Map();
  for (let note = 0; note < 128; note++) {
    const resolved = resolvePitch(note);
    if (!resolved) break;
    const entry = { ...resolved, note, channelOffset: 0 };
    const { errorCents } = entry;
    entries.push(entry);
    for (const key of entry.keys) {
      const previous = byKey.get(key);
      if (!previous || Math.abs(errorCents) < Math.abs(previous.errorCents) - 1e-8) byKey.set(key, entry);
    }
  }
  return {
    id: "closest",
    name: "Closest organ key",
    banks: 1,
    entries,
    unmappedKeys: layout.keys.filter((key) => !byKey.has(key)),
    warnings: entries.length ? [] : ["This layout has no playable pitches to approximate."],
    lookup: (note, channelOffset) => Number.isInteger(note) && note >= 0 && note <= 127 && channelOffset === 0
      ? entries[note] : undefined,
    forKey: (key) => byKey.get(key),
  };
}

export function createMidiMapping(layout, profile = "legacy", { offsetCents = 0 } = {}) {
  if (profile === "closest") return closestMidiMapping(layout, offsetCents);
  if (profile !== "legacy" && profile !== "layered") {
    throw new Error(`Unknown MIDI mapping: ${profile}`);
  }
  const byAddress = new Map();
  const byKey = new Map();
  const unmappedKeys = [];
  for (const key of layout.keys) {
    const pitch = pitchForKey(key);
    const address = profile === "legacy"
      ? { note: key.midiNote, channelOffset: key.channelOffset ?? 0 }
      : layeredAddress(pitch);
    if (!address || !Number.isInteger(address.note) || address.note < 0 || address.note > 127
      || !Number.isInteger(address.channelOffset) || address.channelOffset < 0 || address.channelOffset > 15) {
      unmappedKeys.push(key);
      continue;
    }
    const id = addressId(address.note, address.channelOffset);
    let entry = byAddress.get(id);
    if (entry && Math.abs(entry.pitch - pitch) * 100 > ADDRESS_TOLERANCE_CENTS) {
      throw new Error(`Conflicting pitches at MIDI channel offset ${address.channelOffset}, note ${address.note}.`);
    }
    if (!entry) {
      entry = { ...address, pitch, keys: [] };
      byAddress.set(id, entry);
    }
    entry.keys.push(key);
    byKey.set(key, entry);
  }
  const entries = [...byAddress.values()]
    .sort((a, b) => a.channelOffset - b.channelOffset || a.note - b.note);
  return {
    id: profile,
    name: profile === "legacy" ? "VirtualFace legacy" : "Layered JI v1",
    banks: profile === "layered" ? 16 : Math.max(1, ...entries.map((entry) => entry.channelOffset + 1)),
    entries,
    unmappedKeys,
    warnings: unmappedKeys.length
      ? [`${unmappedKeys.length} key positions have no ${profile === "layered" ? "Layered JI v1" : "legacy"} address. Use the legacy mapping to address all built-in positions.`]
      : [],
    lookup: (note, channelOffset) => byAddress.get(addressId(note, channelOffset)),
    forKey: (key) => byKey.get(key),
  };
}

// Live messages and MIDI-file notes use identical channel/base-channel rules.
export function resolveMidiInput(mapping, note, channel, inputChannel = "any") {
  if (!mapping || !Number.isInteger(note) || note < 0 || note > 127
    || !Number.isInteger(channel) || channel < 1 || channel > 16) return undefined;
  if (inputChannel === "any") return mapping.banks === 1 ? mapping.lookup(note, 0) : undefined;
  if (inputChannel === "" || inputChannel === null || inputChannel === undefined) return undefined;
  const base = Number(inputChannel);
  if (!Number.isInteger(base) || base < 1 || base > 16) return undefined;
  return mapping.lookup(note, (channel - base + 16) % 16);
}

// offsetCents shifts the organ reference for comparison only; the score pitch
// is never changed. errorCents is positive when the target is above the key.
export function matchPitch(layout, pitch, { offsetCents = 0, toleranceCents = 0.1 } = {}) {
  const empty = { available: false, keys: [], errorCents: null, nearestKey: null, reason: "invalid-pitch" };
  if (!Number.isFinite(pitch) || !Number.isFinite(offsetCents)
    || !Number.isFinite(toleranceCents) || toleranceCents < 0) return empty;
  let nearestKey = null;
  let errorCents = Infinity;
  let lowest = Infinity;
  let highest = -Infinity;
  const keys = [];
  for (const key of layout.keys) {
    const keyPitch = pitchForKey(key) + offsetCents / 100;
    if (!Number.isFinite(keyPitch)) continue;
    lowest = Math.min(lowest, keyPitch);
    highest = Math.max(highest, keyPitch);
    const error = (pitch - keyPitch) * 100;
    if (Math.abs(error) < Math.abs(errorCents)) {
      errorCents = error;
      nearestKey = key;
    }
    if (Math.abs(error) <= toleranceCents + 1e-8) keys.push(key);
  }
  if (!nearestKey) return { ...empty, reason: "empty-layout" };
  const available = keys.length > 0;
  return {
    available,
    keys,
    errorCents,
    nearestKey,
    reason: available ? "available"
      : pitch < lowest || pitch > highest ? "out-of-range" : "unavailable",
  };
}
