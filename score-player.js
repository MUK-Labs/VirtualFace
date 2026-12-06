// The clock returns monotonic seconds; timer delays are milliseconds.
// Scheduling is independent of audio/MIDI so every destination shares a timeline.
export class ScorePlayer {
  #onNoteOn;
  #onNoteOff;
  #onPosition;
  #onState;
  #clock;
  #setTimer;
  #clearTimer;
  #timer = null;
  #notes = [];
  #events = [];
  #active = new Map();
  #cursor = 0;
  #position = 0;
  #startedAt = 0;
  #duration = 0;
  #state = "empty";
  #loaded = false;

  constructor({
    onNoteOn = () => {},
    onNoteOff = () => {},
    onPosition = () => {},
    onState = () => {},
    clock = () => performance.now() / 1000,
    setTimer = (callback, delay) => setTimeout(callback, delay),
    clearTimer = (timer) => clearTimeout(timer),
  } = {}) {
    this.#onNoteOn = onNoteOn;
    this.#onNoteOff = onNoteOff;
    this.#onPosition = onPosition;
    this.#onState = onState;
    this.#clock = clock;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
  }

  get state() { return this.#state; }
  get duration() { return this.#duration; }
  get position() {
    const elapsed = this.#state === "playing" ? Math.max(0, this.#clock() - this.#startedAt) : 0;
    return Math.min(this.#duration, this.#position + elapsed);
  }

  load(score) {
    if (!score || !Array.isArray(score.notes)) throw new Error("The score has no note timeline.");
    const ids = new Set();
    let duration = Number(score.duration ?? 0);
    if (!Number.isFinite(duration) || duration < 0) throw new Error("The score duration is invalid.");
    const notes = score.notes.map((note) => {
      if (!Number.isFinite(note.start) || note.start < 0
        || !Number.isFinite(note.duration) || note.duration <= 0
        || !Number.isFinite(note.pitch) || note.id === undefined || ids.has(note.id)) {
        throw new Error("The score contains an invalid or duplicate note event.");
      }
      ids.add(note.id);
      duration = Math.max(duration, note.start + note.duration);
      return { note, end: note.start + note.duration };
    });
    this.#cancelTimer();
    this.#releaseAll();
    this.#notes = notes;
    this.#events = notes.flatMap(({ note, end }, index) => [
      { time: note.start, on: true, index },
      { time: end, on: false, index },
    ]).sort((a, b) => a.time - b.time || Number(a.on) - Number(b.on) || a.index - b.index);
    this.#duration = duration;
    this.#position = 0;
    this.#cursor = 0;
    this.#loaded = true;
    this.#setState("paused");
    this.#onPosition(0);
  }

  play() {
    if (!this.#loaded || this.#duration <= 0 || this.#state === "playing") return false;
    if (this.#position >= this.#duration) this.#position = 0;
    this.#startedAt = this.#clock();
    this.#setState("playing");
    this.#activateAt(this.#position);
    this.#onPosition(this.#position);
    this.#schedule();
    return true;
  }

  pause() {
    if (this.#state !== "playing") return;
    this.#position = this.position;
    this.#cancelTimer();
    this.#releaseAll();
    this.#setState(this.#position >= this.#duration ? "ended" : "paused");
    this.#onPosition(this.#position);
  }

  stop() {
    this.#cancelTimer();
    this.#releaseAll();
    this.#position = 0;
    this.#cursor = 0;
    this.#setState(this.#loaded ? "paused" : "empty");
    this.#onPosition(0);
  }

  seek(seconds) {
    if (!Number.isFinite(seconds)) throw new Error("The playback position is invalid.");
    if (!this.#loaded) return;
    const wasPlaying = this.#state === "playing";
    this.#cancelTimer();
    this.#releaseAll();
    this.#position = Math.max(0, Math.min(this.#duration, seconds));
    if (this.#position >= this.#duration) {
      this.#setState("ended");
    } else if (wasPlaying) {
      this.#startedAt = this.#clock();
      this.#activateAt(this.#position);
      this.#schedule();
    } else {
      this.#setState("paused");
    }
    this.#onPosition(this.#position);
  }

  #activateAt(position) {
    // A seek/resume may start in the middle of a tied or sustained note.
    // This scan only runs on transport actions, never on a playback tick.
    for (const [index, { note, end }] of this.#notes.entries()) {
      if (note.start <= position && end > position) this.#press(index);
    }
    let low = 0;
    let high = this.#events.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.#events[mid].time <= position) low = mid + 1;
      else high = mid;
    }
    this.#cursor = low;
  }

  #tick() {
    if (this.#state !== "playing") return;
    const position = this.position;
    // Release first, including across a large timer jump. Never play a burst of
    // notes whose entire lifetime elapsed while the tab was suspended.
    const due = [];
    while (this.#cursor < this.#events.length && this.#events[this.#cursor].time <= position) {
      const event = this.#events[this.#cursor++];
      if (event.on) due.push(event.index);
      else this.#release(event.index);
    }
    for (const index of due) {
      if (this.#notes[index].end > position) this.#press(index);
    }
    this.#onPosition(position);
    if (position >= this.#duration) {
      this.#releaseAll();
      this.#position = this.#duration;
      this.#setState("ended");
    } else {
      this.#schedule();
    }
  }

  #press(index) {
    if (this.#active.has(index)) return;
    const { note } = this.#notes[index];
    this.#active.set(index, note);
    this.#onNoteOn(note);
  }

  #release(index) {
    const note = this.#active.get(index);
    if (!note) return;
    this.#active.delete(index);
    this.#onNoteOff(note);
  }

  #releaseAll() {
    for (const index of this.#active.keys()) this.#release(index);
  }

  #setState(state) {
    if (state === this.#state) return;
    this.#state = state;
    this.#onState(state);
  }

  #schedule() {
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      this.#tick();
    }, 20);
  }

  #cancelTimer() {
    if (this.#timer !== null) this.#clearTimer(this.#timer);
    this.#timer = null;
  }
}
