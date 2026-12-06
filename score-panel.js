import { readScoreFile } from "./score-import.js";
import { readMidiFile } from "./midi-file.js";
import { mapMidiScore } from "./file-mapping.js";
import { mapMuseScore } from "./score-mapping.js";
import { exportClosestMidi } from "./midi-export.js";
import { ScorePlayer } from "./score-player.js";

const names = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
const hz = (pitch) => 440 * 2 ** ((pitch - 69) / 12);
const time = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const pitchLabel = (pitch) => {
  const nearest = Math.round(pitch);
  const cents = (pitch - nearest) * 100;
  return `${names[((nearest % 12) + 12) % 12]}${Math.floor(nearest / 12) - 1} ${cents >= 0 ? "+" : "−"}${Math.abs(cents).toFixed(2)}¢`;
};

export class ScorePanel {
  constructor({ sine, getLayout, getMidiInput, getMidiOutput, onOutputSettings, onHighlight, onMidiOn, onMidiOff, onReferenceChange }) {
    this.sine = sine;
    this.getLayout = getLayout;
    this.getMidiInput = getMidiInput;
    this.getMidiOutput = getMidiOutput;
    this.onHighlight = onHighlight;
    this.onMidiOn = onMidiOn;
    this.onMidiOff = onMidiOff;
    this.onReferenceChange = onReferenceChange;
    this.score = null;
    this.referenceOffset = 0;
    this.matches = new Map();
    this.active = new Map();
    this.request = 0;
    const ids = ["panel", "heading", "status", "open", "file", "controls", "play", "stop", "seek", "time", "reference", "reference-info", "coverage", "active", "report-summary", "report-note", "pitch-headings", "warnings", "pitches", "midi", "playback-choice", "playback-mode", "input-hint", "use-closest", "export-section", "export-midi", "export-settings", "export-status", "export-missing"];
    this.ui = Object.fromEntries(ids.map((id) => [id, document.getElementById(`score-${id}`)]));
    this.ui.organReference = document.getElementById("organ-reference");
    this.player = new ScorePlayer({
      onNoteOn: (note) => this.startNote(note),
      onNoteOff: (note) => this.endNote(note),
      onPosition: (position) => {
        this.ui.seek.value = position;
        this.ui.time.textContent = `${time(position)} / ${time(this.player.duration)}`;
      },
      onState: (state) => {
        this.ui.play.textContent = state === "playing" ? "Pause" : state === "ended" ? "Replay" : "Play";
        this.ui.play.setAttribute("aria-pressed", String(state === "playing"));
      },
    });
    this.ui.open.addEventListener("click", () => this.ui.file.click());
    this.ui.file.addEventListener("change", () => {
      const file = this.ui.file.files[0];
      this.ui.file.value = "";
      if (file) this.open(file);
    });
    this.ui.play.addEventListener("click", () => {
      if (this.player.state === "playing") this.player.pause();
      else {
        this.sine.unlock();
        this.player.play();
      }
    });
    this.ui.stop.addEventListener("click", () => this.stop());
    this.ui.seek.addEventListener("input", () => this.player.seek(Number(this.ui.seek.value)));
    this.ui.organReference.addEventListener("change", () => {
      const value = Number(this.ui.organReference.value);
      if (!Number.isFinite(value) || Math.abs(value) > 1200) {
        this.ui.organReference.value = this.referenceOffset;
        return;
      }
      this.setReference(value);
    });
    this.ui.reference.addEventListener("click", () => this.setReference(this.scoreC));
    this.ui.midi.addEventListener("change", () => this.player.pause());
    this.ui["playback-mode"].addEventListener("change", () => {
      if (this.score?.kind !== "midi") this.refresh({ resume: true });
    });
    this.ui["use-closest"].addEventListener("click", () => {
      this.ui["playback-mode"].value = "closest";
      this.refresh({ resume: true });
      this.ui["playback-mode"].focus();
    });
    this.ui["export-midi"].addEventListener("click", () => this.downloadMidi());
    this.ui["export-settings"].addEventListener("click", onOutputSettings);
    let dragDepth = 0;
    document.addEventListener("dragenter", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      dragDepth++;
      this.ui.panel.classList.add("is-dragging");
    });
    document.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });
    document.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) this.ui.panel.classList.remove("is-dragging");
    });
    document.addEventListener("drop", (event) => {
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      dragDepth = 0;
      this.ui.panel.classList.remove("is-dragging");
      if (event.dataTransfer.files.length !== 1) {
        this.ui.status.textContent = "Drop one .mid, .midi, .mscz or .mscx file at a time.";
        return;
      }
      this.open(event.dataTransfer.files[0]);
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.player.pause();
    });
    window.addEventListener("pagehide", () => this.stop());
  }

  async open(file) {
    const request = ++this.request;
    this.player.pause();
    this.sine.unlock();
    this.ui.status.textContent = `Reading ${file.name}…`;
    try {
      if (!/\.(mid|midi|mscz|mscx)$/i.test(file.name)) throw new Error("Choose a .mid, .midi, .mscz or .mscx file.");
      const score = /\.midi?$/i.test(file.name) ? await readMidiFile(file) : await readScoreFile(file);
      if (request !== this.request) return;
      this.player.load(score);
      this.score = score;
      this.fileName = file.name;
      this.ui["playback-choice"].hidden = score.kind === "midi";
      this.ui["playback-mode"].value = "original";
      this.ui.heading.textContent = score.title || file.name;
      this.ui.controls.hidden = false;
      this.ui.seek.max = score.duration;
      this.ui.seek.value = 0;
      this.ui.time.textContent = `0:00 / ${time(score.duration)}`;
      const offsets = new Map();
      for (const note of score.kind === "midi" ? [] : score.notes) {
        const nominal = Math.round(note.pitch);
        if (((nominal % 12) + 12) % 12 !== 0) continue;
        const cents = Math.round((note.pitch - nominal) * 100000) / 1000;
        offsets.set(cents, (offsets.get(cents) || 0) + 1);
      }
      this.scoreC = [...offsets].sort((a, b) => b[1] - a[1])[0]?.[0];
      this.ui.reference.hidden = this.scoreC === undefined;
      this.ui.reference.textContent = `Use score’s C (${this.scoreC >= 0 ? "+" : ""}${this.scoreC}¢)`;
      this.refresh();
    } catch (error) {
      if (request === this.request) this.ui.status.textContent = `Could not open file: ${error.message}`;
    }
  }

  setReference(cents) {
    this.player.pause();
    this.referenceOffset = cents;
    this.ui.organReference.value = cents;
    this.onReferenceChange();
    this.refresh();
  }

  refresh({ resume = false } = {}) {
    if (!this.score) return;
    this.refreshPlaybackHint();
    const wasPlaying = this.player.state === "playing";
    this.player.pause();
    if (this.score.kind === "midi") {
      this.refreshMidiFile();
      return;
    }
    const position = this.player.position;
    const layout = this.getLayout();
    const mode = this.ui["playback-mode"].value;
    const closest = mode === "closest";
    const { score, report } = mapMuseScore(this.score, layout, { mode, offsetCents: this.referenceOffset });
    this.player.load(score);
    this.player.seek(position);
    this.ui.status.textContent = `${this.fileName} · ${score.notes.length} played notes · ${closest ? "Closest organ key" : "Original tuning preserved"}`;
    this.setReportHeadings(["Score pitch / Hz", "Closest organ key / Hz", "Organ shift", "First measure"]);
    this.ui["report-note"].textContent = `The table compares the stored score pitch with its nearest organ key; positive shifts raise the pitch. ${closest ? "Playback uses those organ keys, including range-edge keys for notes outside the register." : "Playback uses the score’s original pitches, including unavailable ones."} Matching is reported within 0.1 cent. Hardware assignments remain unverified.`;
    const groups = new Map();
    this.matches.clear();
    let available = 0;
    let outside = 0;
    for (const item of report) {
      const { sourceNote, originalMatch, entry } = item;
      const id = Math.round(sourceNote.pitch * 10000);
      if (!groups.has(id)) groups.set(id, item);
      this.matches.set(sourceNote.id, closest
        ? { available: Boolean(entry), keys: entry?.keys ?? [], nearestKey: entry?.keys[0] }
        : originalMatch);
      if (originalMatch.available) available++;
      if (originalMatch.reason === "out-of-range") outside++;
    }
    const missing = [...groups.values()].filter((item) => !item.originalMatch.available);
    this.ui.coverage.textContent = closest
      ? `${score.notes.length} of ${this.score.notes.length} notes played on ${layout.name}. ${available} already match within 0.1 cent; ${score.notes.length - available} approximated. ${outside} notes use range-edge keys.${score.notes.length < this.score.notes.length ? " Notes without an organ key are skipped." : ""}`
      : `${available} of ${this.score.notes.length} notes available on ${layout.name}. ${missing.length} distinct pitches unavailable; all still play at their original tuning.`;
    this.ui["reference-info"].textContent = `Organ C4: ${hz(60 + this.referenceOffset / 100).toFixed(3)} Hz. This sets the organ side of the comparison. Original tuning always returns to the score’s stored pitches.`;
    this.ui["report-summary"].textContent = `Original / organ pitch comparison (${missing.length} unavailable on organ) and playback notes`;
    const fragment = document.createDocumentFragment();
    for (const { sourceNote: note, originalMatch, entry } of [...groups.values()].sort((a, b) => a.sourceNote.pitch - b.sourceNote.pitch)) {
      const tr = document.createElement("tr");
      tr.classList.toggle("pitch-unavailable", !originalMatch.available);
      const organPitch = entry ? entry.pitch + this.referenceOffset / 100 : null;
      const shift = entry ? (organPitch - note.pitch) * 100 : null;
      const edge = originalMatch.reason === "out-of-range" ? " · range edge" : "";
      for (const text of [
        `${pitchLabel(note.pitch)} · ${hz(note.pitch).toFixed(3)} Hz${originalMatch.available ? "" : " · unavailable"}`,
        entry ? `${entry.keys[0].label} · ${pitchLabel(organPitch)} · ${hz(organPitch).toFixed(3)} Hz${edge}` : "No organ key",
        shift === null ? "—" : `${shift >= 0 ? "+" : ""}${shift.toFixed(2)}¢`, String(note.measure),
      ]) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.append(td);
      }
      fragment.append(tr);
    }
    this.ui.pitches.replaceChildren(fragment);
    this.showWarnings();
    this.refreshExport();
    if (resume && wasPlaying && this.player.position < this.player.duration) this.player.play();
  }

  refreshExport() {
    this.exportResult = null;
    this.ui["export-midi"].disabled = true;
    this.ui["export-missing"].replaceChildren();
    this.ui["export-missing"].hidden = true;
    this.ui["export-section"].hidden = !this.score || this.score.kind === "midi";
    if (this.ui["export-section"].hidden) return;
    const { mapping, format, baseChannel } = this.getMidiOutput();
    if (format === "tuned") {
      this.ui["export-status"].textContent = "Choose Legacy key addresses or Layered JI in Output settings to export without pitch bend.";
      return;
    }
    try {
      const layout = this.getLayout();
      const result = exportClosestMidi(this.score, layout, { mapping, baseChannel, offsetCents: this.referenceOffset });
      const destination = `${mapping.name}, base channel ${baseChannel}`;
      if (result.missing.length) {
        const groups = new Map();
        for (const { sourceNote, key } of result.missing) {
          const id = key?.id ?? "no-key";
          if (!groups.has(id)) groups.set(id, { key, sourceNote, count: 0 });
          groups.get(id).count++;
        }
        this.ui["export-status"].textContent = `Cannot export ${destination}: ${result.missing.length} notes have no output address. Choose a mapping that addresses the keys below; no notes will be omitted.`;
        this.ui["export-missing"].replaceChildren(...[...groups.values()].map(({ key, sourceNote, count }) => {
          const item = document.createElement("li");
          item.textContent = `${key?.label ?? key?.id ?? "No playable organ key"} · ${count} notes · first measure ${sourceNote.measure ?? "—"}`;
          return item;
        }));
        this.ui["export-missing"].hidden = false;
        return;
      }
      const stem = this.fileName.replace(/\.[^.]+$/, "").replace(/[^\p{L}\p{N}._-]+/gu, "-") || "score";
      this.exportName = `${stem}-closest-${layout.id}-${mapping.id}-ch${baseChannel}.mid`;
      this.exportResult = result;
      this.ui["export-midi"].disabled = !result.bytes;
      this.ui["export-status"].textContent = `${destination} · ${result.noteCount} key attacks from ${this.score.notes.length} score notes · no pitch bend. Exports the closest-key version in either playback mode. ${result.warnings.join(" ")} The organ must use this mapping and reference tuning; the file selects keys without retuning them.`;
    } catch (error) {
      this.ui["export-status"].textContent = `Cannot export MIDI: ${error.message}`;
    }
  }

  downloadMidi() {
    // Recompute from the source and current settings, without changing playback.
    this.refreshExport();
    if (!this.exportResult?.bytes) return;
    const url = URL.createObjectURL(new Blob([this.exportResult.bytes], { type: "audio/midi" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = this.exportName;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.ui["export-status"].textContent = `Downloaded ${this.exportName}. ${this.ui["export-status"].textContent}`;
  }

  setReportHeadings(labels) {
    this.ui["pitch-headings"].replaceChildren(...labels.map((label) => {
      const th = document.createElement("th");
      th.textContent = label;
      return th;
    }));
  }

  showWarnings() {
    this.ui.warnings.replaceChildren(...this.score.warnings.map((message) => {
      const li = document.createElement("li");
      li.textContent = message;
      return li;
    }));
  }

  refreshMidiFile() {
    this.refreshExport();
    const { mapping, inputChannel } = this.getMidiInput();
    const position = this.player.position;
    const { score, report } = mapMidiScore(this.score, mapping, { inputChannel, offsetCents: this.referenceOffset });
    this.player.load(score);
    this.player.seek(position);
    this.matches.clear();
    for (const note of score.notes) this.matches.set(note.id, {
      available: true, keys: note.mappingEntry.keys, nearestKey: note.mappingEntry.keys[0],
    });
    this.ui.status.textContent = `${this.fileName} · ${this.score.notes.length} MIDI notes · ${mapping.name}`;
    this.ui.coverage.textContent = `${score.notes.length} of ${this.score.notes.length} notes mapped to ${this.getLayout().name}. ${report.length - score.notes.length} unmapped or filtered notes skipped.${mapping.id === "closest" ? " Nearest keys play at the organ’s tuning, including range-edge notes." : ""}`;
    this.ui["reference-info"].textContent = `Organ C4: ${hz(60 + this.referenceOffset / 100).toFixed(3)} Hz. MIDI file playback uses the Input mapping and channel settings in the MIDI panel; no device connection is needed.`;
    this.ui["report-summary"].textContent = "MIDI addresses, mapped pitches and playback notes";
    this.ui["report-note"].textContent = mapping.id === "closest"
      ? "Standard MIDI note pitches are approximated to the nearest organ key in cents. Notes beyond the organ’s range use its lowest or highest key. The table shows the played pitch and its difference from the incoming note."
      : "Each channel/note address selects a key through the current input mapping. Unmapped or filtered addresses are silent. MIDI note numbers in this mode identify keys and need not describe their sounding pitch.";
    this.setReportHeadings(["MIDI input", "Played Hz", "First time", "Organ key"]);
    const groups = new Map();
    for (const item of report) {
      const key = `${item.sourceNote.channel}:${item.sourceNote.midiNote}`;
      if (!groups.has(key)) groups.set(key, item);
    }
    const fragment = document.createDocumentFragment();
    for (const { sourceNote, entry, pitch } of [...groups.values()].sort((a, b) => a.sourceNote.channel - b.sourceNote.channel || a.sourceNote.midiNote - b.sourceNote.midiNote)) {
      const row = document.createElement("tr");
      row.classList.toggle("pitch-unavailable", !entry);
      const cents = entry ? (pitch - sourceNote.midiNote) * 100 : 0;
      const delta = mapping.id === "closest" && entry ? ` · shift ${cents >= 0 ? "+" : ""}${cents.toFixed(2)}¢` : "";
      for (const text of [
        `Ch. ${sourceNote.channel} · note ${sourceNote.midiNote}`,
        entry ? hz(pitch).toFixed(3) : "—", time(sourceNote.start),
        entry ? `${entry.keys[0].label} · ${pitchLabel(pitch)}${delta}` : "Unmapped / filtered · skipped",
      ]) {
        const cell = document.createElement("td");
        cell.textContent = text;
        row.append(cell);
      }
      fragment.append(row);
    }
    this.ui.pitches.replaceChildren(fragment);
    this.showWarnings();
  }

  mappingChanged() {
    if (this.score?.kind === "midi") this.refresh();
    else this.refreshPlaybackHint();
  }

  refreshPlaybackHint() {
    this.ui["input-hint"].hidden = !this.score || this.score.kind === "midi"
      || this.ui["playback-mode"].value !== "original"
      || this.getMidiInput().mapping.id !== "closest";
  }

  startNote(note) {
    const match = this.matches.get(note.id);
    const id = `score:${note.id}`;
    this.sine.press(id, hz(note.pitch), note.velocity);
    const keys = match?.available ? match.keys : [];
    this.onHighlight(id, keys, true);
    if (this.ui.midi.checked && keys.length) this.onMidiOn(id, note, keys, match.nearestKey);
    const chip = document.createElement("span");
    chip.className = `score-pitch ${keys.length ? "" : "is-unavailable"}`;
    const comparison = this.score.kind !== "midi" && this.ui["playback-mode"].value === "closest";
    const shift = comparison ? (note.pitch - note.originalPitch) * 100 : 0;
    chip.classList.toggle("is-approximate", Math.abs(shift) > 0.1);
    chip.textContent = comparison
      ? `${pitchLabel(note.originalPitch)} → ${pitchLabel(note.pitch)} (${shift >= 0 ? "+" : ""}${shift.toFixed(2)}¢)`
      : `${this.score.kind === "midi" ? `Ch. ${note.channel} · ${note.midiNote} → ` : ""}${pitchLabel(note.pitch)}${keys.length ? "" : " · unavailable"}`;
    this.ui.active.append(chip);
    this.active.set(note.id, { keys, chip });
  }

  endNote(note) {
    const id = `score:${note.id}`;
    this.sine.release(id);
    this.onMidiOff(id);
    const active = this.active.get(note.id);
    if (active) {
      this.onHighlight(id, active.keys, false);
      active.chip.remove();
      this.active.delete(note.id);
    }
  }

  pause() { this.player.pause(); }
  stop() { this.player.stop(); }
}
