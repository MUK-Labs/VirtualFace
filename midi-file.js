// Standard MIDI Files carry timed addresses. The selected input mapping, not
// this parser, decides which organ key and frequency each address will play.
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_EVENTS = 500000;
const MAX_NOTES = 100000;
const MAX_SECONDS = 24 * 60 * 60;
const textDecoder = new TextDecoder();

function dataBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new Error("MIDI data must be an ArrayBuffer or Uint8Array.");
}

class Reader {
  constructor(bytes, start = 0, end = bytes.length) {
    this.bytes = bytes;
    this.position = start;
    this.end = end;
  }
  need(length) {
    if (!Number.isInteger(length) || length < 0 || this.position + length > this.end) {
      throw new Error("The MIDI file is truncated or has an invalid event length.");
    }
  }
  byte() { this.need(1); return this.bytes[this.position++]; }
  word() { return this.byte() * 256 + this.byte(); }
  uint32() { return this.word() * 65536 + this.word(); }
  take(length) {
    this.need(length);
    const result = this.bytes.subarray(this.position, this.position + length);
    this.position += length;
    return result;
  }
  vlq() {
    let value = 0;
    for (let count = 0; count < 4; count++) {
      const byte = this.byte();
      value = value * 128 + (byte & 0x7f);
      if (!(byte & 0x80)) return value;
    }
    throw new Error("A MIDI variable-length value exceeds four bytes.");
  }
  chunkName() { return String.fromCharCode(...this.take(4)); }
}

function timeConverter(division, tempos) {
  if (division & 0x8000) {
    const format = (division >> 8) - 256;
    const resolution = division & 0xff;
    if (![-24, -25, -29, -30].includes(format) || !resolution) {
      throw new Error("The MIDI file has an invalid SMPTE time division.");
    }
    const frames = format === -29 ? 30000 / 1001 : -format;
    return (tick) => tick / (frames * resolution);
  }
  if (!division) throw new Error("The MIDI file has no ticks-per-quarter-note resolution.");
  const segments = [{ tick: 0, seconds: 0, tempo: 500000 }];
  for (const event of tempos) {
    const previous = segments.at(-1);
    const seconds = previous.seconds + (event.tick - previous.tick) * previous.tempo / division / 1000000;
    if (event.tick === previous.tick) previous.tempo = event.tempo;
    else segments.push({ tick: event.tick, seconds, tempo: event.tempo });
  }
  return (tick) => {
    let low = 0;
    let high = segments.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (segments[mid].tick <= tick) low = mid;
      else high = mid;
    }
    const segment = segments[low];
    return segment.seconds + (tick - segment.tick) * segment.tempo / division / 1000000;
  };
}

/** Parse a format 0/1 Standard MIDI File without changing channel/note addresses. */
export function parseMidiFile(input) {
  const bytes = dataBytes(input);
  if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error("Choose a MIDI file smaller than 20 MB.");
  const reader = new Reader(bytes);
  if (reader.chunkName() !== "MThd") throw new Error("This is not a Standard MIDI File (.mid or .midi).");
  const headerSize = reader.uint32();
  if (headerSize < 6) throw new Error("The MIDI header is incomplete.");
  reader.need(headerSize);
  const format = reader.word();
  const trackCount = reader.word();
  const division = reader.word();
  reader.take(headerSize - 6);
  if (format === 2) throw new Error("MIDI format 2 contains independent patterns. Export a format 0 or 1 file to play them as one performance.");
  if (![0, 1].includes(format) || !trackCount || trackCount > 256 || (format === 0 && trackCount !== 1)) {
    throw new Error("The MIDI file has an unsupported format or track count.");
  }
  // Validate time division even when the file contains no notes or tempos.
  timeConverter(division, []);
  const warnings = new Set();
  const events = [];
  const tempos = [];
  const ports = new Set();
  let totalEvents = 0;
  let tracks = 0;
  let lastTick = 0;
  let title = "";
  let fallbackTitle = "";
  while (reader.position < reader.end) {
    const chunk = reader.chunkName();
    const size = reader.uint32();
    reader.need(size);
    const end = reader.position + size;
    if (chunk !== "MTrk") {
      if (chunk === "MThd") throw new Error("The MIDI file contains more than one header.");
      warnings.add("Unrecognized MIDI file chunks were ignored.");
      reader.position = end;
      continue;
    }
    if (++tracks > trackCount) throw new Error("The MIDI file contains more tracks than its header declares.");
    const track = new Reader(bytes, reader.position, end);
    let tick = 0;
    let runningStatus = 0;
    let ended = false;
    let port = 0;
    while (track.position < end) {
      if (++totalEvents > MAX_EVENTS) throw new Error("The MIDI file contains too many events.");
      tick += track.vlq();
      if (!Number.isSafeInteger(tick)) throw new Error("The MIDI timeline is too long.");
      lastTick = Math.max(lastTick, tick);
      let status = track.byte();
      let firstData;
      if (status < 0x80) {
        if (!runningStatus) throw new Error("A MIDI event uses running status before a channel message.");
        firstData = status;
        status = runningStatus;
      }
      if (status === 0xff || status === 0xf0 || status === 0xf7) {
        runningStatus = 0;
        const type = status === 0xff ? track.byte() : null;
        if (type !== null && type >= 0x80) throw new Error("A MIDI meta event has an invalid type.");
        const payload = track.take(track.vlq());
        if (status !== 0xff) {
          warnings.add("System Exclusive messages, including MIDI tuning tables, are not applied. The selected input mapping supplies the tuning.");
        } else if (type === 0x2f) {
          if (payload.length) throw new Error("The MIDI End of Track event has invalid data.");
          if (track.position !== end) throw new Error("Unexpected MIDI events follow End of Track.");
          ended = true;
          break;
        } else if (type === 0x51) {
          if (payload.length < 3) throw new Error("A MIDI tempo event is incomplete.");
          const tempo = payload[0] * 65536 + payload[1] * 256 + payload[2];
          if (!tempo) throw new Error("A MIDI tempo event has a zero tempo.");
          tempos.push({ tick, tempo, order: totalEvents });
        } else if (type === 0x03) {
          const name = textDecoder.decode(payload).replaceAll("\0", "").trim();
          if (name && !fallbackTitle) fallbackTitle = name;
          if (tracks === 1 && name && !title) title = name;
        } else if (type === 0x21) {
          if (!payload.length) throw new Error("A MIDI port event is incomplete.");
          port = payload[0];
        }
        continue;
      }
      if (status < 0x80 || status >= 0xf0) throw new Error("The MIDI track contains an unsupported system event.");
      runningStatus = status;
      const type = status >> 4;
      const a = firstData ?? track.byte();
      const b = type === 0xc || type === 0xd ? 0 : track.byte();
      if (a >= 0x80 || b >= 0x80) throw new Error("A MIDI event contains an invalid data byte.");
      ports.add(port);
      if (ports.size > 1) throw new Error("This MIDI file routes to multiple ports. Export a single-port file for VirtualFace.");
      const event = { tick, type, a, b, channel: (status & 0xf) + 1, track: tracks, order: totalEvents };
      if (type === 0x8 || type === 0x9 || type === 0xb) events.push(event);
      else if (type === 0xe) warnings.add("Pitch bends are ignored; MIDI note numbers are interpreted through the selected input mapping.");
      else if (type === 0xc) warnings.add("Program changes are ignored; playback uses VirtualFace’s sine tone and the selected MIDI output.");
      else warnings.add("Aftertouch messages are ignored.");
    }
    if (!ended) warnings.add("A track has no End of Track marker; its last event is used as the track end.");
    reader.position = end;
  }
  if (tracks !== trackCount) throw new Error("The MIDI file is missing one or more tracks.");
  const byTime = (a, b) => a.tick - b.tick || a.order - b.order;
  events.sort(byTime);
  tempos.sort(byTime);
  const secondsAt = timeConverter(division, tempos);
  const duration = secondsAt(lastTick);
  if (!Number.isFinite(duration) || duration > MAX_SECONDS) throw new Error("The MIDI timeline exceeds 24 hours.");
  const channels = Array.from({ length: 16 }, () => ({ pedal: false, held: new Map(), sustained: new Set() }));
  const notes = [];
  let serial = 0;
  let omittedNoteCount = 0;
  const finish = (note, tick) => {
    if (note.endTick !== undefined) return;
    note.endTick = tick;
    if (tick <= note.startTick) {
      omittedNoteCount++;
      return;
    }
    notes.push({ id: note.id, midiNote: note.midiNote, pitch: note.midiNote, channel: note.channel,
      track: note.track, start: secondsAt(note.startTick), duration: secondsAt(tick) - secondsAt(note.startTick), velocity: note.velocity });
  };
  const release = (state, note, tick) => {
    if (state.pedal) state.sustained.add(note);
    else finish(note, tick);
  };
  const releaseSustain = (state, tick) => {
    for (const note of state.sustained) finish(note, tick);
    state.sustained.clear();
  };
  for (const event of events) {
    const state = channels[event.channel - 1];
    if (event.type === 0x9 && event.b > 0) {
      if (++serial > MAX_NOTES) throw new Error("The MIDI file contains too many note attacks.");
      const note = { id: `midi-${serial}`, midiNote: event.a, channel: event.channel, track: event.track,
        startTick: event.tick, velocity: event.b };
      if (!state.held.has(event.a)) state.held.set(event.a, []);
      state.held.get(event.a).push(note);
    } else if (event.type === 0x8 || event.type === 0x9) {
      const queue = state.held.get(event.a);
      if (!queue?.length) continue;
      // Separate score staves often share a MIDI channel. Prefer the attack in
      // this track so one staff's release cannot cut another staff's new note.
      // Cross-track Note Off routing still works when no local attack exists.
      const local = queue.findIndex((note) => note.track === event.track);
      release(state, queue.splice(Math.max(0, local), 1)[0], event.tick);
      if (!queue.length) state.held.delete(event.a);
    } else if (event.a === 64) {
      state.pedal = event.b >= 64;
      if (!state.pedal) releaseSustain(state, event.tick);
    } else if (event.a === 120) {
      for (const queue of state.held.values()) for (const note of queue) finish(note, event.tick);
      state.held.clear();
      releaseSustain(state, event.tick);
    } else if (event.a === 121) {
      state.pedal = false;
      releaseSustain(state, event.tick);
    } else if (event.a >= 123 && event.a <= 127) {
      for (const queue of state.held.values()) for (const note of queue) release(state, note, event.tick);
      state.held.clear();
    } else {
      warnings.add("Controllers other than sustain, all-notes-off and reset messages are ignored; note velocities are preserved.");
    }
  }
  let unfinished = false;
  for (const state of channels) {
    for (const queue of state.held.values()) for (const note of queue) { unfinished = true; finish(note, lastTick); }
    if (state.sustained.size) unfinished = true;
    releaseSustain(state, lastTick);
  }
  if (unfinished) warnings.add("Notes still held or sustained at the end of the file are released at the file end.");
  if (omittedNoteCount) warnings.add(`${omittedNoteCount} zero-duration MIDI note${omittedNoteCount === 1 ? " is" : "s are"} omitted.`);
  if (!notes.length) throw new Error("The MIDI file has no playable note durations.");
  notes.sort((a, b) => a.start - b.start || Number(a.id.slice(5)) - Number(b.id.slice(5)));
  return { kind: "midi", title: title || fallbackTitle || "Imported MIDI", notes, duration, warnings: [...warnings], format, trackCount,
    noteAttackCount: serial, omittedNoteCount };
}

/** Read a local MIDI file; no score data is uploaded or fetched. */
export async function readMidiFile(file) {
  if (!file || file.size > MAX_FILE_BYTES) throw new Error("Choose a MIDI file smaller than 20 MB.");
  if (!/\.(mid|midi)$/i.test(file.name ?? "")) throw new Error("Choose a Standard MIDI File (.mid or .midi).");
  const result = parseMidiFile(await file.arrayBuffer());
  if (result.title === "Imported MIDI") result.title = file.name.replace(/\.(mid|midi)$/i, "");
  return result;
}
