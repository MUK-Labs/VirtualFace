import { mapMuseScore } from "./score-mapping.js";

const PPQN = 960;
const TEMPO = 500000;
const TICKS_PER_SECOND = PPQN * 1000000 / TEMPO;
const MAX_SECONDS = 24 * 60 * 60;
const MAX_NOTES = 100000;
const encoder = new TextEncoder();

function vlq(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0x0fffffff) {
    throw new Error("The MIDI event spacing exceeds the file format’s limit.");
  }
  const bytes = [value & 0x7f];
  while (value = Math.floor(value / 128)) bytes.unshift((value & 0x7f) | 0x80);
  return bytes;
}

function textEvent(type, value) {
  const bytes = encoder.encode(String(value).replaceAll("\0", "").slice(0, 2048));
  return [0, 0xff, type, ...vlq(bytes.length), ...bytes];
}

function validateSource(score) {
  if (!score || !Array.isArray(score.notes) || !score.notes.length) {
    throw new Error("Open a MuseScore file with playable notes before exporting.");
  }
  if (score.kind === "midi") throw new Error("Closest-key export requires a MuseScore file’s stored tuning.");
  if (score.notes.length > MAX_NOTES) throw new Error("The score contains too many notes to export.");
  if (!Number.isFinite(score.duration) || score.duration < 0 || score.duration > MAX_SECONDS) {
    throw new Error("The score duration must be between zero and 24 hours.");
  }
  let duration = score.duration;
  for (const note of score.notes) {
    if (!Number.isFinite(note.pitch) || !Number.isFinite(note.start) || note.start < 0
      || !Number.isFinite(note.duration) || note.duration <= 0
      || !Number.isFinite(note.start + note.duration) || note.start + note.duration > MAX_SECONDS) {
      throw new Error("The score contains an invalid pitch or note duration.");
    }
    if (!Number.isInteger(note.velocity) || note.velocity < 1 || note.velocity > 127) {
      throw new Error("The score contains an invalid MIDI note velocity (expected 1–127).");
    }
    duration = Math.max(duration, note.start + note.duration);
  }
  return duration;
}

/** Export physical key addresses, never equal-tempered notes or pitch bends. */
export function exportClosestMidi(sourceScore, layout, { mapping, baseChannel = 1, offsetCents = 0 } = {}) {
  if (!mapping || !["legacy", "layered"].includes(mapping.id) || typeof mapping.forKey !== "function") {
    throw new Error("Choose Legacy key addresses or Layered JI output to export without pitch bend.");
  }
  if (!Number.isInteger(baseChannel) || baseChannel < 1 || baseChannel > 16) {
    throw new Error("The output base channel must be between 1 and 16.");
  }
  const sourceDuration = validateSource(sourceScore);
  const closest = mapMuseScore(sourceScore, layout, { mode: "closest", offsetCents });
  const report = closest.report.map(({ sourceNote, entry, pitch, shiftCents }) => {
    const key = entry?.nearestKey;
    const output = key ? mapping.forKey(key) : undefined;
    const valid = output && Number.isInteger(output.note) && output.note >= 0 && output.note <= 127
      && Number.isInteger(output.channelOffset) && output.channelOffset >= 0 && output.channelOffset <= 15;
    const address = valid ? {
      note: output.note, channel: (baseChannel - 1 + output.channelOffset) % 16 + 1,
      channelOffset: output.channelOffset,
    } : undefined;
    return { sourceNote, key, pitch, shiftCents, address, reason: address ? "mapped" : key ? "no-address" : "no-key" };
  });
  const missing = report.filter((item) => !item.address);
  const warnings = [];
  if (missing.length) {
    warnings.push(`${missing.length} score notes have no closest key or no address in the selected output mapping. No MIDI file was created.`);
    return { bytes: null, report, noteCount: 0, mergedCount: 0, missing, warnings, duration: sourceDuration };
  }

  const events = [];
  let endTick = Math.round(sourceDuration * TICKS_PER_SECOND);
  let shortNotes = 0;
  report.forEach(({ sourceNote, address }, index) => {
    const roundedStart = Math.round(sourceNote.start * TICKS_PER_SECOND);
    // Keep a positive note ending at the maximum timeline inside that limit,
    // even if its sub-tick attack would round to the same tick as its release.
    const start = Math.min(MAX_SECONDS * TICKS_PER_SECOND - 1, roundedStart);
    const roundedEnd = Math.round((sourceNote.start + sourceNote.duration) * TICKS_PER_SECOND);
    const end = Math.max(start + 1, roundedEnd);
    if (start !== roundedStart || end !== roundedEnd) shortNotes++;
    endTick = Math.max(endTick, end);
    events.push({ tick: start, on: true, index, address, velocity: sourceNote.velocity },
      { tick: end, on: false, index, address });
  });
  events.sort((a, b) => a.tick - b.tick || Number(a.on) - Number(b.on) || a.index - b.index);
  const track = [
    ...textEvent(0x03, sourceScore.title || "VirtualFace closest organ keys"),
    ...textEvent(0x01, `VirtualFace closest organ keys; mapping=${mapping.id}; layout=${layout.id ?? layout.name ?? "custom"}; baseChannel=${baseChannel}; organReferenceOffsetCents=${offsetCents}. Receiver must use the same key mapping and organ tuning.`),
    0, 0xff, 0x51, 3, TEMPO >> 16 & 0xff, TEMPO >> 8 & 0xff, TEMPO & 0xff,
  ];
  const held = new Map();
  let lastTick = 0;
  let noteCount = 0;
  let mergedCount = 0;
  for (const event of events) {
    const { note, channel } = event.address;
    const id = (channel - 1) * 128 + note;
    const count = held.get(id) || 0;
    if (event.on) {
      held.set(id, count + 1);
      if (count) { mergedCount++; continue; }
      noteCount++;
    } else {
      if (count > 1) { held.set(id, count - 1); continue; }
      held.delete(id);
    }
    track.push(...vlq(event.tick - lastTick), (event.on ? 0x90 : 0x80) | (channel - 1), note, event.on ? event.velocity : 0);
    lastTick = event.tick;
  }
  track.push(...vlq(endTick - lastTick), 0xff, 0x2f, 0);
  if (mergedCount) warnings.push(`${mergedCount} overlapping notes share an output address and are held as one organ note until the final release; their later attacks and velocities cannot be reproduced separately.`);
  if (shortNotes) warnings.push(`${shortNotes} notes shorter than the MIDI time resolution were extended to one tick (${(1000 / TICKS_PER_SECOND).toFixed(3)} ms).`);

  const bytes = new Uint8Array(22 + track.length);
  bytes.set([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, PPQN >> 8, PPQN & 0xff,
    0x4d, 0x54, 0x72, 0x6b, track.length >>> 24, track.length >>> 16 & 0xff, track.length >>> 8 & 0xff, track.length & 0xff]);
  bytes.set(track, 22);
  return { bytes, report, noteCount, mergedCount, missing, warnings, duration: endTick / TICKS_PER_SECOND };
}
