import { createClosestPitchResolver, matchPitch } from "./midi-mapping.js";

// Always rebuild from the imported tuning, so comparison can be switched back
// to the original without accumulating pitch shifts or losing unavailable notes.
export function mapMuseScore(sourceScore, layout, { mode = "original", offsetCents = 0 } = {}) {
  if (!sourceScore || !Array.isArray(sourceScore.notes)) {
    throw new Error("The MuseScore file has no note timeline.");
  }
  if (mode !== "original" && mode !== "closest") throw new Error(`Unknown score tuning mode: ${mode}`);
  if (!Number.isFinite(offsetCents)) throw new Error("The organ reference offset must be finite.");
  const resolvePitch = createClosestPitchResolver(layout, { offsetCents });
  const notes = [];
  const report = sourceScore.notes.map((sourceNote) => {
    const originalMatch = matchPitch(layout, sourceNote.pitch, { offsetCents });
    const entry = resolvePitch(sourceNote.pitch);
    if (mode === "closest" && !entry) {
      return { sourceNote, originalMatch, entry: undefined, pitch: undefined,
        shiftCents: undefined, reason: "unmapped" };
    }
    const pitch = mode === "original" ? sourceNote.pitch : entry.pitch + offsetCents / 100;
    notes.push({ ...sourceNote, originalPitch: sourceNote.pitch, pitch });
    return { sourceNote, originalMatch, entry, pitch,
      shiftCents: (pitch - sourceNote.pitch) * 100,
      reason: mode === "original" ? "original" : "mapped" };
  });
  return { score: { ...sourceScore, notes }, report };
}
