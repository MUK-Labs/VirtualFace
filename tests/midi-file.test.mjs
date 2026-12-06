import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseMidiFile, readMidiFile } from "../midi-file.js";

const uint16 = (value) => [value >> 8 & 255, value & 255];
const uint32 = (value) => [value >>> 24, value >>> 16 & 255, value >>> 8 & 255, value & 255];
const ascii = (value) => [...value].map((letter) => letter.charCodeAt(0));
const chunk = (name, bytes) => [...ascii(name), ...uint32(bytes.length), ...bytes];
const vlq = (value) => {
  const result = [value & 127];
  while (value >>= 7) result.unshift((value & 127) | 128);
  return result;
};
const event = (delta, bytes) => [...vlq(delta), ...bytes];
const end = (delta = 0) => event(delta, [255, 47, 0]);
const tempo = (delta, value) => event(delta, [255, 81, 3, value >> 16 & 255, value >> 8 & 255, value & 255]);
const file = (tracks, division = 480, format = tracks.length === 1 ? 0 : 1) => new Uint8Array([
  ...chunk("MThd", [...uint16(format), ...uint16(tracks.length), ...uint16(division)]),
  ...tracks.flatMap((bytes) => chunk("MTrk", bytes)),
]);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} differs from ${b}`);

test("format 0 preserves addresses, running status and zero-velocity releases", () => {
  const data = file([[...event(0, [0x93, 60, 100]), ...event(240, [64, 80]), ...event(240, [60, 0]), ...event(240, [64, 0]), ...end()]]);
  const score = parseMidiFile(data);
  assert.equal(score.kind, "midi");
  assert.equal(score.notes.length, 2);
  assert.deepEqual(score.notes.map(({ midiNote, pitch, channel, track, velocity }) => ({ midiNote, pitch, channel, track, velocity })), [
    { midiNote: 60, pitch: 60, channel: 4, track: 1, velocity: 100 },
    { midiNote: 64, pitch: 64, channel: 4, track: 1, velocity: 80 },
  ]);
  near(score.notes[0].start, 0);
  near(score.notes[0].duration, 0.5);
  near(score.notes[1].start, 0.25);
  near(score.notes[1].duration, 0.5);
  near(score.duration, 0.75);
});

test("format 1 uses the shared tempo map and preserves track/channel separation", () => {
  const score = parseMidiFile(file([
    [...tempo(0, 500000), ...tempo(480, 1000000), ...end(480)],
    [...event(0, [0x90, 60, 100]), ...event(960, [0x80, 60, 0]), ...end()],
    [...event(480, [0x91, 60, 90]), ...event(480, [0x81, 60, 0]), ...end()],
  ]));
  assert.equal(score.notes.length, 2);
  near(score.duration, 1.5);
  near(score.notes[0].duration, 1.5);
  near(score.notes[1].start, 0.5);
  near(score.notes[1].duration, 1);
  assert.equal(score.notes[1].channel, 2);
  assert.equal(score.notes[1].track, 3);
});

test("sustain extends notes including attacks before pedal-down", () => {
  const score = parseMidiFile(file([[
    ...event(0, [0x90, 60, 100]), ...event(120, [0xb0, 64, 127]),
    ...event(120, [0x80, 60, 0]), ...event(240, [0xb0, 64, 0]), ...end(),
  ]]));
  near(score.notes[0].duration, 0.5);
});

test("overlapping same-address notes release FIFO independently", () => {
  const score = parseMidiFile(file([[
    ...event(0, [0x90, 60, 100]), ...event(120, [0x90, 60, 80]),
    ...event(120, [0x80, 60, 0]), ...event(240, [0x80, 60, 0]), ...end(),
  ]]));
  assert.equal(score.notes.length, 2);
  near(score.notes[0].start, 0);
  near(score.notes[0].duration, 0.25);
  near(score.notes[1].start, 0.125);
  near(score.notes[1].duration, 0.375);
});

test("shared-channel staff tracks release their own overlapping attacks first", () => {
  const score = parseMidiFile(file([
    [...event(480, [0x90, 60, 100]), ...event(480, [0x80, 60, 0]), ...end()],
    [...event(0, [0x90, 60, 80]), ...event(480, [0x80, 60, 0]), ...event(0, [0x90, 60, 90]), ...event(240, [0x80, 60, 0]), ...end(240)],
  ]));
  assert.equal(score.notes.length, 3);
  const firstStaff = score.notes.find((note) => note.track === 1);
  near(firstStaff.start, 0.5);
  near(firstStaff.duration, 0.5);
  const secondStaff = score.notes.filter((note) => note.track === 2);
  near(secondStaff[0].duration, 0.5);
  near(secondStaff[1].duration, 0.25);
});

test("All Notes Off respects sustain; reset releases sustain but retains held notes", () => {
  const score = parseMidiFile(file([[
    ...event(0, [0xb0, 64, 127]), ...event(0, [0x90, 60, 100]),
    ...event(120, [0xb0, 123, 0]), ...event(0, [0x90, 64, 100]),
    ...event(120, [0xb0, 121, 0]), ...event(240, [0x80, 64, 0]), ...end(),
  ]]));
  near(score.notes[0].duration, 0.25);
  near(score.notes[1].duration, 0.375);
});

test("All Sound Off terminates both held and sustained notes immediately", () => {
  const score = parseMidiFile(file([[
    ...event(0, [0xb0, 64, 127]), ...event(0, [0x90, 60, 100]),
    ...event(120, [0x80, 60, 0]), ...event(0, [0x90, 64, 100]),
    ...event(120, [0xb0, 120, 0]), ...end(240),
  ]]));
  near(score.notes[0].duration, 0.25);
  near(score.notes[1].duration, 0.125);
  near(score.duration, 0.5);
});

test("SMPTE uses absolute tick timing, including 29.97 drop-frame", () => {
  const events = [...tempo(0, 1000000), ...event(0, [0x90, 60, 100]), ...event(1000, [0x80, 60, 0]), ...end()];
  near(parseMidiFile(file([events], 0xe728)).duration, 1); // −25 fps × 40 ticks
  near(parseMidiFile(file([events], 0xe364)).duration, 1000 / ((30000 / 1001) * 100));
});

test("bend, SysEx, programs and expression controls are explicit limitations", () => {
  const score = parseMidiFile(file([[
    ...event(0, [0xc0, 1]), ...event(0, [0xe0, 0, 80]), ...event(0, [0xb0, 11, 100]),
    ...event(0, [0xf0, 3, 0x7e, 0x7f, 0xf7]),
    ...event(0, [0x90, 65, 100]), ...event(480, [0x80, 65, 0]), ...end(),
  ]]));
  assert.equal(score.notes[0].pitch, 65);
  for (const word of ["Pitch bends", "System Exclusive", "Program changes", "Controllers"]) {
    assert.ok(score.warnings.some((warning) => warning.includes(word)), `${word} warning missing`);
  }
});

test("dangling notes end at the file end with a warning", () => {
  const score = parseMidiFile(file([[...event(0, [0x90, 60, 100]), ...end(480)]]));
  near(score.notes[0].duration, 0.5);
  assert.ok(score.warnings.some((warning) => warning.includes("still held")));
});

test("native MIDI file reading respects filename and buffer view boundaries", async () => {
  const bytes = file([[...event(0, [0x90, 60, 100]), ...event(480, [0x80, 60, 0]), ...end()]]);
  const padded = new Uint8Array(bytes.length + 20);
  padded.set(bytes, 10);
  near(parseMidiFile(padded.subarray(10, -10)).duration, 0.5);
  const result = await readMidiFile(new File([bytes], "Example.MIDI"));
  assert.equal(result.title, "Example");
  await assert.rejects(() => readMidiFile(new File([bytes], "wrong.txt")), /Standard MIDI File/);
});

test("malformed/truncated files and unsupported independent patterns are rejected", () => {
  const track = [...event(0, [0x90, 60, 100]), ...event(480, [0x80, 60, 0]), ...end()];
  const valid = file([track]);
  assert.throws(() => parseMidiFile(new Uint8Array([0])), /truncated/);
  assert.throws(() => parseMidiFile(valid.subarray(0, -1)), /truncated/);
  assert.throws(() => parseMidiFile(file([track], 480, 2)), /format 2/);
  assert.throws(() => parseMidiFile(file([track], 0)), /resolution/);
  assert.throws(() => parseMidiFile(file([track], 0xe700)), /SMPTE/);
  assert.throws(() => parseMidiFile(file([[0, 60, 100, ...end()]])), /running status/);
  assert.throws(() => parseMidiFile(file([[0x81, 0x81, 0x81, 0x81, 0x00, ...track]])), /four bytes/);
  assert.throws(() => parseMidiFile(file([[...event(0, [0x90, 60, 128]), ...end()]])), /data byte/);
  assert.throws(() => parseMidiFile(file([[...tempo(0, 0), ...track]])), /zero tempo/);
  assert.throws(() => parseMidiFile(file([[...event(0, [0x90, 60, 100]), ...event(0, [0xff, 1, 0]), ...event(480, [60, 0]), ...end()]])), /running status/);
  assert.throws(() => parseMidiFile(file([[...track, 0]])), /End of Track/);
});

test("the local Johnston MIDI is importable without bundling it", async (context) => {
  const path = process.env.JOHNSTON_MIDI || new URL("../../Piano/suite-for-microtonal-piano-1-alarum-ben-johnston.mid", import.meta.url);
  let bytes;
  try { bytes = await readFile(path); }
  catch (error) {
    if (error.code === "ENOENT" && !process.env.JOHNSTON_MIDI) return context.skip("Optional local Johnston fixture is not present.");
    throw error;
  }
  const score = parseMidiFile(bytes);
  // The original file has a same-tick Note On/Off for note83 at tick77700.
  // Preserve its zero duration by omitting it rather than inventing a blip.
  assert.equal(score.noteAttackCount, 713);
  assert.equal(score.notes.length, 712);
  assert.equal(score.omittedNoteCount, 1);
  assert.ok(score.warnings.some((warning) => warning.includes("zero-duration")));
  assert.ok(score.notes.every((note) => note.channel === 1));
  assert.equal(Math.min(...score.notes.map((note) => note.midiNote)), 21);
  assert.equal(Math.max(...score.notes.map((note) => note.midiNote)), 88);
  assert.ok(Math.abs(score.duration - 139.46) < 0.02);
});
