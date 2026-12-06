import { readScoreFile } from "./score-import.js";
import { readMidiFile } from "./midi-file.js";
import { mapMidiScore } from "./file-mapping.js";
import { ScorePlayer } from "./score-player.js";
import { matchPitch } from "./midi-mapping.js";

const names = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
const hz = (pitch) => 440 * 2 ** ((pitch - 69) / 12);
const time = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const pitchLabel = (pitch) => {
  const nearest = Math.round(pitch);
  const cents = (pitch - nearest) * 100;
  return `${names[((nearest % 12) + 12) % 12]}${Math.floor(nearest / 12) - 1} ${cents >= 0 ? "+" : "−"}${Math.abs(cents).toFixed(2)}¢`;
};

export class ScorePanel {
  constructor({ sine, getLayout, getMidiInput, onHighlight, onMidiOn, onMidiOff, onReferenceChange }) {
    this.sine = sine;
    this.getLayout = getLayout;
    this.getMidiInput = getMidiInput;
    this.onHighlight = onHighlight;
    this.onMidiOn = onMidiOn;
    this.onMidiOff = onMidiOff;
    this.onReferenceChange = onReferenceChange;
    this.score = null;
    this.referenceOffset = 0;
    this.matches = new Map();
    this.active = new Map();
    this.request = 0;
    const ids = ["panel", "heading", "status", "open", "file", "controls", "play", "stop", "seek", "time", "reference", "reference-info", "coverage", "active", "report-summary", "report-note", "pitch-headings", "warnings", "pitches", "midi"];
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

  refresh() {
    if (!this.score) return;
    this.player.pause();
    if (this.score.kind === "midi") {
      this.refreshMidiFile();
      return;
    }
    this.ui.status.textContent = `${this.fileName} · ${this.score.notes.length} played notes · Original tuning preserved`;
    this.setReportHeadings(["Pitch", "Hz", "First measure", "Organ"]);
    this.ui["report-note"].textContent = "Availability compares the selected layout and register within 0.1 cent. Unavailable MuseScore pitches still sound at the score’s tuning; the MIDI input mapping does not change them. Hardware assignments remain unverified.";
    const layout = this.getLayout();
    const groups = new Map();
    this.matches.clear();
    let available = 0;
    for (const note of this.score.notes) {
      const id = Math.round(note.pitch * 10000);
      if (!groups.has(id)) groups.set(id, { note, count: 0, match: matchPitch(layout, note.pitch, { offsetCents: this.referenceOffset }) });
      const group = groups.get(id);
      group.count++;
      this.matches.set(note.id, group.match);
      if (group.match.available) available++;
    }
    const missing = [...groups.values()].filter((group) => !group.match.available);
    this.ui.coverage.textContent = `${available} of ${this.score.notes.length} notes available on ${layout.name}. ${missing.length} distinct pitches unavailable; all still play at their original tuning.`;
    this.ui["reference-info"].textContent = `Organ C4: ${hz(60 + this.referenceOffset / 100).toFixed(3)} Hz. This sets the virtual organ’s reference and the availability comparison; the score’s pitches never change.`;
    this.ui["report-summary"].textContent = `Pitch availability (${missing.length} unavailable) and playback notes`;
    const fragment = document.createDocumentFragment();
    for (const { note, match } of [...groups.values()].sort((a, b) => a.note.pitch - b.note.pitch)) {
      const tr = document.createElement("tr");
      tr.classList.toggle("pitch-unavailable", !match.available);
      const nearestDelta = Number.isFinite(match.errorCents) ? `; score ${match.errorCents >= 0 ? "+" : ""}${match.errorCents.toFixed(2)}¢ from nearest key` : "";
      const reason = match.reason === "out-of-range" ? "Outside register" : "No matching tuning";
      for (const text of [pitchLabel(note.pitch), hz(note.pitch).toFixed(3), String(note.measure), match.available ? `Available · ${match.keys[0].label}` : `${reason}${nearestDelta}`]) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.append(td);
      }
      fragment.append(tr);
    }
    this.ui.pitches.replaceChildren(fragment);
    this.showWarnings();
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
    chip.textContent = `${this.score.kind === "midi" ? `Ch. ${note.channel} · ${note.midiNote} → ` : ""}${pitchLabel(note.pitch)}${keys.length ? "" : " · unavailable"}`;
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
