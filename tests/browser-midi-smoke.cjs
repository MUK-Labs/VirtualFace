// Run with Puppeteer available in NODE_PATH and a local HTTP server running.
// Optional first argument: path to the Johnston .mid (not distributed here).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const puppeteer = require('puppeteer');

const word = (value) => [value >> 8 & 255, value & 255];
const long = (value) => [value >>> 24, value >>> 16 & 255, value >>> 8 & 255, value & 255];
function vlq(value) {
  const bytes = [value & 127];
  while (value >>= 7) bytes.unshift((value & 127) | 128);
  return bytes;
}
function midi(events, endTick) {
  let tick = 0;
  const track = [];
  for (const [at, ...bytes] of events) {
    track.push(...vlq(at - tick), ...bytes);
    tick = at;
  }
  track.push(...vlq(endTick - tick), 0xff, 0x2f, 0);
  return [...Buffer.from('MThd'), ...long(6), ...word(0), ...word(1), ...word(480),
    ...Buffer.from('MTrk'), ...long(track.length), ...track];
}
const heldC = midi([[0, 0x90, 60, 100], [3840, 0x80, 60, 0]], 3840);
const edgeNotes = midi([[0, 0x90, 0, 100], [0, 0x9f, 127, 100],
  [3840, 0x80, 0, 0], [3840, 0x8f, 127, 0]], 3840);
const collisions = midi([[0, 0x90, 0, 100], [0, 0x91, 1, 100],
  [240, 0x80, 0, 0], [960, 0x81, 1, 0]], 960);

(async () => {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.evaluateOnNewDocument(() => {
      window.testMidiRequests = 0;
      window.testMidiSent = [];
      window.testMidiInput = { id: 'test-in', name: 'Test input', state: 'connected' };
      window.testMidiOutput = { id: 'test-out', name: 'Test output', state: 'connected',
        send: (bytes) => window.testMidiSent.push([...bytes]) };
      Object.defineProperty(navigator, 'requestMIDIAccess', { value: async () => {
        window.testMidiRequests++;
        return { inputs: new Map([['test-in', window.testMidiInput]]), outputs: new Map([['test-out', window.testMidiOutput]]) };
      } });
      window.testFrequencies = [];
      const create = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = function () {
        const oscillator = create.call(this);
        const set = oscillator.frequency.setValueAtTime.bind(oscillator.frequency);
        oscillator.frequency.setValueAtTime = (frequency, time) => {
          window.testFrequencies.push(frequency);
          return set(frequency, time);
        };
        return oscillator;
      };
    });
    await page.goto(process.env.VIRTUALFACE_URL || 'http://127.0.0.1:8765/VirtualFace/');
    await page.waitForSelector('.key');
    const drop = async (bytes, name) => {
      await page.evaluate(({ bytes, name }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(bytes)], name));
        document.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true }));
      }, { bytes, name });
      await page.waitForFunction((name) => {
        const text = document.querySelector('#score-status').textContent;
        return text.startsWith('Could not open') || (text.includes(name) && !text.startsWith('Reading'));
      }, {}, name);
      assert.doesNotMatch(await page.$eval('#score-status', (node) => node.textContent), /Could not open/);
    };
    const stop = () => page.click('#score-stop');
    const clearAudio = () => page.evaluate(() => { window.testFrequencies = []; });
    const played = () => page.evaluate(() => window.testFrequencies);
    const activeKeys = () => page.$$eval('.key.is-active', (keys) => keys.map((key) => key.dataset.key).sort());
    const expectFrequency = async (frequency) => {
      assert.ok((await played()).some((actual) => Math.abs(actual - frequency) < 1e-8), `Missing frequency ${frequency}`);
    };
    const mappingEntry = (profile, note, channel = 1, inputChannel = '1', offsetCents = 0) => page.evaluate(async (options) => {
      const { createMidiMapping, resolveMidiInput } = await import('./midi-mapping.js');
      const { vogelLayout } = await import('./layouts/vogel.js');
      const entry = resolveMidiInput(createMidiMapping(vogelLayout, options.profile, { offsetCents: options.offsetCents }), options.note, options.channel, options.inputChannel);
      return entry && { frequency: 440 * 2 ** ((entry.pitch + options.offsetCents / 100 - 69) / 12), keys: entry.keys.map((key) => key.id).sort() };
    }, { profile, note, channel, inputChannel, offsetCents });

    await page.select('#layout-select', 'vogel');
    await page.click('#midi-button');
    assert.ok(await page.$eval('#midi-input-channel', (select) => !select.disabled && select.offsetParent !== null), 'File mapping channel is usable before MIDI permission');
    await page.click('#midi-button');
    await drop(heldC, 'address-test.mid');
    assert.equal(await page.evaluate(() => window.testMidiRequests), 0);
    assert.equal(await page.$eval('#score-reference', (button) => button.hidden), true, 'MIDI addresses do not infer a score C');
    const legacy = await mappingEntry('legacy', 60);
    await clearAudio();
    await page.click('#score-play');
    await expectFrequency(legacy.frequency);
    assert.deepEqual(await activeKeys(), legacy.keys);

    // Re-map a running file after seeking. Transport pauses and keeps its time.
    await page.evaluate(() => {
      const seek = document.querySelector('#score-seek');
      seek.value = '1.2';
      seek.dispatchEvent(new Event('input'));
    });
    await page.select('#midi-input-mapping', 'layered');
    assert.equal(await page.$eval('#score-play', (button) => button.textContent), 'Play');
    assert.equal((await activeKeys()).length, 0);
    const remappedTime = await page.$eval('#score-seek', (seek) => Number(seek.value));
    assert.ok(remappedTime >= 1.2 && remappedTime < 1.5, 'Mapping changes preserve playhead');
    const layered = await mappingEntry('layered', 60);
    assert.notEqual(layered.frequency, legacy.frequency);
    await clearAudio();
    await page.click('#score-play');
    await expectFrequency(layered.frequency);
    await page.select('#midi-input-channel', '2');
    const channelTime = await page.$eval('#score-seek', (seek) => Number(seek.value));
    assert.ok(channelTime >= remappedTime && channelTime < remappedTime + 0.3);
    assert.equal((await activeKeys()).length, 0);
    await clearAudio();
    await page.click('#score-play');
    await expectFrequency((await mappingEntry('layered', 60, 1, '2')).frequency);
    await stop();

    await page.select('#midi-input-mapping', 'closest');
    assert.equal(await page.$eval('#midi-input-channel', (select) => select.value), 'any');
    await drop(edgeNotes, 'range-edges.midi');
    await clearAudio();
    await page.click('#score-play');
    const low = await mappingEntry('closest', 0, 1, 'any');
    const high = await mappingEntry('closest', 127, 16, 'any');
    await expectFrequency(low.frequency);
    await expectFrequency(high.frequency);
    assert.deepEqual(await activeKeys(), [...new Set([...low.keys, ...high.keys])].sort());
    await stop();
    assert.equal(await page.evaluate(() => window.testMidiRequests), 0, 'File playback never requested hardware MIDI');

    // A reference shift changes the nearest candidate, not merely its frequency.
    await drop(heldC, 'reference-test.mid');
    const beforeReference = await mappingEntry('closest', 60, 1, 'any');
    await page.evaluate(() => {
      const input = document.querySelector('#organ-reference');
      input.value = '35';
      input.dispatchEvent(new Event('change'));
    });
    const shifted = await mappingEntry('closest', 60, 1, 'any', 35);
    assert.notDeepEqual(shifted.keys, beforeReference.keys);
    await clearAudio();
    await page.click('#score-play');
    await expectFrequency(shifted.frequency);
    assert.deepEqual(await activeKeys(), shifted.keys);
    await stop();
    await page.evaluate(() => {
      const input = document.querySelector('#organ-reference');
      input.value = '0';
      input.dispatchEvent(new Event('change'));
    });

    // Live and file input share the closest mapping. Different incoming notes
    // that land on one key must retain independent release lifetimes.
    await page.click('#midi-button');
    await page.click('#midi-enable');
    await page.waitForFunction(() => !document.querySelector('#midi-routing').hidden);
    await page.select('#midi-output', 'test-out');
    await page.click('#midi-button');
    await page.evaluate(() => {
      window.testMidiInput.onmidimessage({ data: [0x90, 0, 100] });
      window.testMidiInput.onmidimessage({ data: [0x91, 1, 100] });
    });
    assert.deepEqual(await activeKeys(), low.keys);
    await page.evaluate(() => window.testMidiInput.onmidimessage({ data: [0x80, 0, 0] }));
    assert.deepEqual(await activeKeys(), low.keys, 'First source release does not release another source');
    await page.evaluate(() => window.testMidiInput.onmidimessage({ data: [0x81, 1, 0] }));
    assert.equal((await activeKeys()).length, 0);
    assert.equal(await page.evaluate(() => window.testMidiSent.length), 0, 'Live input is not echoed');

    await drop(collisions, 'overlapping-keys.mid');
    await page.click('#score-midi');
    await page.evaluate(() => { window.testMidiSent = []; });
    await page.click('#score-play');
    await page.waitForFunction(() => document.querySelectorAll('.score-pitch').length === 1);
    assert.deepEqual(await activeKeys(), low.keys);
    assert.equal(await page.evaluate(() => window.testMidiSent.filter((message) => (message[0] & 0xf0) === 0x90).length), 1);
    assert.equal(await page.evaluate(() => window.testMidiSent.filter((message) => (message[0] & 0xf0) === 0x80).length), 0);
    await page.waitForFunction(() => document.querySelector('#score-play').textContent === 'Replay');
    assert.equal((await activeKeys()).length, 0);
    assert.equal(await page.evaluate(() => window.testMidiSent.filter((message) => (message[0] & 0xf0) === 0x80).length), 1);
    await stop();

    if (process.argv[2]) {
      const bytes = [...fs.readFileSync(process.argv[2])];
      await page.select('#layout-select', 'stamm');
      await drop(bytes, 'johnston-test.mid');
      const stats = await page.evaluate(async (bytes) => {
        const { parseMidiFile } = await import('./midi-file.js');
        const { createMidiMapping } = await import('./midi-mapping.js');
        const { mapMidiScore } = await import('./file-mapping.js');
        const { stammLayout } = await import('./layouts/stamm.js');
        const source = parseMidiFile(new Uint8Array(bytes));
        const { score } = mapMidiScore(source, createMidiMapping(stammLayout, 'closest'), { inputChannel: 'any' });
        return { imported: source.notes.length, mapped: score.notes.length, duration: score.duration };
      }, bytes);
      assert.equal(stats.imported, 712, 'Johnston has 713 Note Ons, one with zero duration');
      assert.equal(stats.mapped, stats.imported);
      assert.ok(Math.abs(stats.duration - 139.4631829) < 0.01);
      await clearAudio();
      await page.click('#score-play');
      await page.waitForFunction(() => document.querySelectorAll('.score-pitch').length > 0);
      assert.ok((await played()).length > 0);
      await stop();
      await page.$eval('#score-report', (details) => { details.open = true; });
      await page.screenshot({ path: '/tmp/virtualface-midi.png' });
      await page.$eval('#score-report', (details) => { details.open = false; });
      console.log(`Johnston MIDI: ${stats.imported} notes, all mapped, ${stats.duration.toFixed(3)} seconds.`);
    }

    // A subsequent MuseScore file ignores closest input and preserves cents.
    const xml = '<museScore version="3.02"><Score><Staff id="1"><Measure><voice><Chord><durationType>whole</durationType><Note><pitch>65</pitch><tuning>45.4529</tuning></Note></Chord></voice></Measure></Staff></Score></museScore>';
    await drop([...Buffer.from(xml)], 'exact-after-midi.mscx');
    await clearAudio();
    await page.evaluate(() => { window.testMidiSent = []; });
    await page.click('#score-play');
    await expectFrequency(440 * 2 ** ((65.454529 - 69) / 12));
    assert.ok(await page.$('.score-pitch.is-unavailable'));
    assert.equal(await page.evaluate(() => window.testMidiSent.length), 0);
    await page.select('#midi-input-mapping', 'legacy');
    assert.equal(await page.$eval('#score-play', (button) => button.textContent), 'Pause', 'MIDI mapping does not disturb MuseScore playback');
    await stop();
    await page.setViewport({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    console.log('MIDI browser checks passed: permission-free file playback, mapping/channel changes, approximation, reference, collisions, exact MuseScore and mobile layout.');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
