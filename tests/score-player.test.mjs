import test from "node:test";
import assert from "node:assert/strict";
import { ScorePlayer } from "../score-player.js";

function fixture(notes, duration) {
  let time = 0;
  let timerId = 0;
  const timers = new Map();
  const events = [];
  const states = [];
  const positions = [];
  const player = new ScorePlayer({
    onNoteOn: (note) => events.push(["on", note.id, note.pitch]),
    onNoteOff: (note) => events.push(["off", note.id]),
    onState: (state) => states.push(state),
    onPosition: (position) => positions.push(position),
    clock: () => time,
    setTimer: (callback, delay) => {
      const id = timerId++;
      timers.set(id, { callback, at: time + delay / 1000 });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  });
  player.load({ notes, duration });
  return {
    player, events, states, positions, timers,
    advance(seconds) {
      time += seconds;
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= time);
      for (const [id, timer] of due) {
        timers.delete(id);
        timer.callback();
      }
    },
  };
}

const note = (id, start, duration, pitch = 60) => ({ id, start, duration, pitch, velocity: 80 });

test("plays fractional pitches unchanged and releases at the end", () => {
  const f = fixture([note("c", 0, 0.5, 59.94135), note("f", 0.5, 0.5, 65.454529)], 1);
  assert.equal(f.player.state, "paused");
  f.player.play();
  assert.deepEqual(f.events, [["on", "c", 59.94135]]);
  f.advance(0.5);
  assert.deepEqual(f.events.slice(1), [["off", "c"], ["on", "f", 65.454529]]);
  f.advance(0.5);
  assert.deepEqual(f.events.at(-1), ["off", "f"]);
  assert.equal(f.player.state, "ended");
  assert.equal(f.player.position, 1);
  assert.equal(f.timers.size, 0);
});

test("pause and resume retrigger the remaining duration of sustained notes", () => {
  const f = fixture([note("held", 0, 8), note("later", 6, 1)], 9);
  f.player.play();
  f.advance(3);
  f.player.pause();
  assert.equal(f.player.position, 3);
  assert.deepEqual(f.events, [["on", "held", 60], ["off", "held"]]);
  assert.equal(f.timers.size, 0);
  f.advance(20);
  assert.equal(f.player.position, 3);
  f.player.play();
  assert.deepEqual(f.events.at(-1), ["on", "held", 60]);
  f.advance(3);
  assert.deepEqual(f.events.at(-1), ["on", "later", 60]);
  f.advance(2);
  assert.equal(f.player.position, 8);
  assert.deepEqual(f.events.slice(-2), [["off", "later"], ["off", "held"]]);
});

test("seek while playing releases old notes and activates notes at the destination", () => {
  const f = fixture([note("long", 0, 10), note("early", 0, 2), note("middle", 4, 2)], 10);
  f.player.play();
  f.player.seek(5);
  assert.deepEqual(f.events.slice(2), [
    ["off", "long"], ["off", "early"], ["on", "long", 60], ["on", "middle", 60],
  ]);
  assert.equal(f.timers.size, 1);
  f.advance(1);
  assert.deepEqual(f.events.at(-1), ["off", "middle"]);
  f.player.seek(10);
  assert.equal(f.player.state, "ended");
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.events.at(-1), ["off", "long"]);
});

test("seek while paused stays silent; playback at the end starts again", () => {
  const f = fixture([note("held", 0, 3)], 3);
  f.player.seek(1);
  assert.deepEqual(f.events, []);
  f.player.play();
  assert.deepEqual(f.events, [["on", "held", 60]]);
  f.advance(2);
  assert.equal(f.player.state, "ended");
  f.player.play();
  assert.equal(f.player.position, 0);
  assert.deepEqual(f.events.at(-1), ["on", "held", 60]);
});

test("large clock jumps skip elapsed notes instead of playing a burst", () => {
  const f = fixture([note("old", 0, 1), note("skipped", 1, 1), note("current", 3, 5)], 8);
  f.player.play();
  f.advance(5);
  assert.deepEqual(f.events, [["on", "old", 60], ["off", "old"], ["on", "current", 60]]);
  f.advance(20);
  assert.equal(f.player.state, "ended");
  assert.equal(f.player.position, 8);
});

test("same-pitch overlapping notes have independent lifetimes", () => {
  const f = fixture([note("first", 0, 2), note("second", 1, 2)], 3);
  f.player.play();
  f.advance(1);
  f.advance(1);
  assert.deepEqual(f.events, [["on", "first", 60], ["on", "second", 60], ["off", "first"]]);
  f.player.stop();
  assert.deepEqual(f.events.at(-1), ["off", "second"]);
  assert.equal(f.player.position, 0);
  assert.equal(f.player.state, "paused");
  assert.equal(f.timers.size, 0);
});

test("loading a score clears old playback; invalid replacement leaves it intact", () => {
  const f = fixture([note("first", 0, 5)], 5);
  f.player.play();
  assert.throws(() => f.player.load({ notes: [note("bad", -1, 1)] }), /invalid/);
  assert.equal(f.player.state, "playing");
  f.player.load({ notes: [note("new", 0, 1)], duration: 1 });
  assert.equal(f.player.state, "paused");
  assert.equal(f.player.duration, 1);
  assert.deepEqual(f.events.at(-1), ["off", "first"]);
  assert.equal(f.timers.size, 0);
});

test("empty transport and invalid seeking are well defined", () => {
  const player = new ScorePlayer();
  assert.equal(player.state, "empty");
  assert.equal(player.play(), false);
  player.stop();
  assert.equal(player.state, "empty");
  assert.throws(() => player.seek(NaN), /invalid/);
  player.load({ notes: [], duration: 0 });
  assert.equal(player.play(), false);
});

test("sine synth keeps a dense cluster and normalizes its combined gain", async () => {
  const oscillators = [];
  const gains = [];
  const parameter = () => ({
    setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {},
    setTargetAtTime(value) { this.target = value; },
  });
  class AudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    createGain() {
      const node = { gain: parameter(), connect() {}, disconnect() {} };
      gains.push(node);
      return node;
    }
    createOscillator() {
      const node = {
        frequency: parameter(), connect() {}, disconnect() {}, start() {},
        stop() { this.stopped = true; },
      };
      oscillators.push(node);
      return node;
    }
  }
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = AudioContext;
  try {
    const { SineSynth } = await import("../sine.js");
    const sine = new SineSynth();
    for (let i = 0; i < 200; i++) assert.equal(sine.press(`voice-${i}`, 100 + i), true);
    assert.equal(oscillators.filter((osc) => osc.stopped).length, 0);
    assert.equal(gains[0].gain.target, 16 / 200);
    sine.panic();
    assert.equal(oscillators.filter((osc) => osc.stopped).length, 200);
    for (const osc of oscillators) osc.onended();
    assert.equal(gains[0].gain.target, 1);
  } finally {
    if (previous === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = previous;
  }
});
