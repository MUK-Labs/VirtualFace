import { resolveMidiInput } from "./midi-mapping.js";

// Rebuild from the imported addresses whenever the input profile changes.
// The source timeline stays intact, including unmapped notes and trailing rests.
export function mapMidiScore(sourceScore, mapping, { inputChannel = "1", offsetCents = 0 } = {}) {
  if (!sourceScore || !Array.isArray(sourceScore.notes)) {
    throw new Error("The MIDI file has no note timeline.");
  }
  if (!Number.isFinite(offsetCents)) throw new Error("The organ reference offset is invalid.");
  const notes = [];
  const report = sourceScore.notes.map((sourceNote) => {
    const entry = resolveMidiInput(mapping, sourceNote.midiNote, sourceNote.channel, inputChannel);
    if (!entry || !Number.isFinite(entry.pitch)) {
      return { sourceNote, entry: undefined, pitch: undefined, reason: "unmapped" };
    }
    const pitch = entry.pitch + offsetCents / 100;
    notes.push({ ...sourceNote, pitch, sourcePitch: sourceNote.midiNote, mappingEntry: entry });
    return { sourceNote, entry, pitch, reason: "mapped" };
  });
  return { score: { ...sourceScore, notes }, report };
}
