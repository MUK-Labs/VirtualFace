// Run with Puppeteer available in NODE_PATH and a local HTTP server running.
// Optional first argument: path to the Johnston .mscz (not distributed here).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const puppeteer = require('puppeteer');

const originalPitch = 65.454529;
const hz = (pitch) => 440 * 2 ** ((pitch - 69) / 12);
const scoreXml = (notes) => `<museScore version="3.02"><Score><Staff id="1"><Measure><voice>
  <Tempo><tempo>0.25</tempo></Tempo><Chord><durationType>whole</durationType>
  ${notes.map(([pitch, tuning = 0]) => `<Note><pitch>${pitch}</pitch><tuning>${tuning}</tuning></Note>`).join('')}
  </Chord></voice></Measure></Staff></Score></museScore>`;
const highPrime = [...Buffer.from(scoreXml([[65, 45.4529]]))];
const rangeEdges = [...Buffer.from(scoreXml([[0], [127]]))];
// Format 0, 480 ticks per quarter: hold C4 for four seconds.
const heldMidi = [
  ...Buffer.from('MThd'), 0, 0, 0, 6, 0, 0, 0, 1, 1, 224,
  ...Buffer.from('MTrk'), 0, 0, 0, 13,
  0, 0x90, 60, 100, 0x9e, 0, 0x80, 60, 0, 0, 0xff, 0x2f, 0,
];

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
      window.testOscillators = new Set();
      const create = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = function () {
        const oscillator = create.call(this);
        const set = oscillator.frequency.setValueAtTime.bind(oscillator.frequency);
        oscillator.frequency.setValueAtTime = (frequency, time) => {
          window.testFrequencies.push(frequency);
          return set(frequency, time);
        };
        window.testOscillators.add(oscillator);
        oscillator.addEventListener('ended', () => window.testOscillators.delete(oscillator));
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
    const mode = () => page.$eval('#score-playback-mode', (select) => select.value);
    const state = () => page.$eval('#score-play', (button) => button.textContent);
    const position = () => page.$eval('#score-seek', (seek) => Number(seek.value));
    const activeKeys = () => page.$$eval('.key.is-active', (keys) => keys.map((key) => key.dataset.key).sort());
    const clearObserved = () => page.evaluate(() => { window.testFrequencies = []; window.testMidiSent = []; });
    const expectFrequency = async (frequency) => {
      const played = await page.evaluate(() => window.testFrequencies);
      assert.ok(played.some((actual) => Math.abs(actual - frequency) < 1e-8), `Missing frequency ${frequency}; played ${played}`);
    };
    const seek = (value) => page.$eval('#score-seek', (input, value) => {
      input.value = value === 'end' ? input.max : value;
      input.dispatchEvent(new Event('input'));
    }, value);
    const setReference = (value) => page.$eval('#organ-reference', (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('change'));
    }, value);
    const expectSilent = async () => {
      assert.equal((await activeKeys()).length, 0, 'No keys remain highlighted');
      assert.equal(await page.$$eval('.score-pitch', (chips) => chips.length), 0, 'No active pitch chips remain');
      await page.waitForFunction(() => window.testOscillators.size === 0, { timeout: 3000 });
    };
    const stop = async () => { await page.click('#score-stop'); await expectSilent(); };
    // Independent oracle: use the layout's physical pitch ratios, never the
    // closest mapping implementation or rounded MIDI note numbers.
    const nearest = (pitch, offsetCents = 0, layoutId = 'vogel') => page.evaluate(async ({ pitch, offsetCents, layoutId }) => {
      const layouts = await import(`./layouts/${layoutId}.js`);
      const layout = layouts[`${layoutId}Layout`];
      const candidates = layout.keys.map((key) => ({ key, pitch: 60 + 12 * Math.log2(key.ratio) + offsetCents / 100 }))
        .sort((a, b) => a.pitch - b.pitch || a.key.id.localeCompare(b.key.id));
      let best = candidates[0];
      for (const candidate of candidates) {
        if (Math.abs(candidate.pitch - pitch) < Math.abs(best.pitch - pitch) - 1e-10) best = candidate;
      }
      return {
        pitch: best.pitch,
        keys: candidates.filter((candidate) => Math.abs(candidate.pitch - best.pitch) < 1e-7).map(({ key }) => key.id).sort(),
        representative: best.key.id,
        shiftCents: (best.pitch - pitch) * 100,
      };
    }, { pitch, offsetCents, layoutId });
    const assertPlayingSwitch = async (nextMode, expectedPitch, keys, shortcut = false) => {
      const before = await position();
      await clearObserved();
      if (shortcut) await page.click('#score-use-closest');
      else await page.select('#score-playback-mode', nextMode);
      assert.equal(await mode(), nextMode);
      assert.equal(await state(), 'Pause', 'Comparison switch keeps playback running');
      const after = await position();
      assert.ok(after >= before - 0.02 && after < before + 0.6, `Comparison preserves position (${before} → ${after})`);
      await expectFrequency(hz(expectedPitch));
      assert.deepEqual(await activeKeys(), keys);
      await page.waitForFunction(() => window.testOscillators.size === 1, { timeout: 3000 });
    };

    await page.select('#layout-select', 'vogel');
    await page.select('#midi-input-mapping', 'closest');
    await drop(highPrime, 'high-prime-comparison.mscx');
    assert.equal(await mode(), 'original', 'New MuseScore files default to Original');
    assert.equal(await page.$eval('#score-playback-choice', (element) => element.hidden), false);
    assert.equal(await page.evaluate(() => window.testMidiRequests), 0);
    assert.match(await page.$eval('#score-status', (node) => node.textContent), /Original tuning preserved/);
    assert.equal(await page.$eval('#score-input-hint', (element) => element.hidden), false);
    await clearObserved();
    await page.click('#score-use-closest');
    assert.equal(await mode(), 'closest');
    assert.equal(await state(), 'Play', 'Closest-key shortcut preserves paused playback');
    assert.equal(await page.evaluate(() => window.testFrequencies.length), 0);
    assert.equal(await page.$eval('#score-input-hint', (element) => element.hidden), true);
    await page.select('#score-playback-mode', 'original');
    const closest = await nearest(originalPitch);
    const roundedClosest = await nearest(Math.round(originalPitch));
    assert.notEqual(closest.pitch, roundedClosest.pitch, 'Fixture distinguishes fractional nearest from rounded MIDI input');
    await clearObserved();
    await page.click('#score-play');
    await expectFrequency(hz(originalPitch));
    assert.ok(await page.$('.score-pitch.is-unavailable'), 'Original high-prime pitch is unavailable');
    assert.equal((await activeKeys()).length, 0);
    await seek(1.2);
    await assertPlayingSwitch('closest', closest.pitch, closest.keys, true);
    assert.equal(await page.$('.score-pitch.is-unavailable'), null, 'Approximation lights available keys');
    const report = await page.$eval('#score-pitches', (node) => node.textContent);
    assert.match(await page.$eval('#score-pitch-headings', (node) => node.textContent.toLowerCase()), /shift/);
    assert.ok(report.replaceAll('−', '-').includes(closest.shiftCents.toFixed(2)), 'Report includes signed cents displacement');
    await assertPlayingSwitch('original', originalPitch, []);
    await assertPlayingSwitch('closest', closest.pitch, closest.keys);

    // MIDI address selection is independent of the MuseScore comparison mode.
    await clearObserved();
    await page.select('#midi-input-mapping', 'legacy');
    assert.equal(await mode(), 'closest');
    assert.equal(await state(), 'Pause');
    assert.deepEqual(await activeKeys(), closest.keys);
    assert.equal(await page.evaluate(() => window.testFrequencies.length), 0, 'Input mapping does not retrigger MuseScore voices');
    await page.click('#score-play');
    await expectSilent();
    const pausedAt = await position();
    await clearObserved();
    await page.select('#score-playback-mode', 'original');
    assert.equal(await page.$eval('#score-input-hint', (element) => element.hidden), true, 'Legacy MIDI input needs no closest-key hint');
    assert.equal(await state(), 'Play', 'Paused comparison remains paused');
    assert.ok(Math.abs((await position()) - pausedAt) < 0.02);
    assert.equal(await page.evaluate(() => window.testFrequencies.length), 0);
    await expectSilent();
    await page.click('#score-play');
    await expectFrequency(hz(originalPitch));
    await stop();

    // Optional hardware output follows the selected output address mapping,
    // while unavailable Original pitches remain audible only in the browser.
    await page.click('#midi-button');
    await page.click('#midi-enable');
    await page.waitForFunction(() => !document.querySelector('#midi-routing').hidden);
    await page.select('#midi-output', 'test-out');
    await page.select('#midi-output-format', 'layered');
    await page.click('#midi-button');
    await page.click('#score-midi');
    await clearObserved();
    await page.click('#score-play');
    await expectFrequency(hz(originalPitch));
    assert.equal(await page.evaluate(() => window.testMidiSent.length), 0);
    const outputAddress = await page.evaluate(async (keyId) => {
      const { createMidiMapping } = await import('./midi-mapping.js');
      const { vogelLayout } = await import('./layouts/vogel.js');
      const key = vogelLayout.keys.find((item) => item.id === keyId);
      const entry = createMidiMapping(vogelLayout, 'layered').forKey(key);
      return { note: entry.note, channel: entry.channelOffset };
    }, closest.representative);
    await assertPlayingSwitch('closest', closest.pitch, closest.keys);
    assert.deepEqual(await page.evaluate(() => window.testMidiSent.filter((message) => (message[0] & 0xf0) === 0x90).map((message) => message.slice(0, 2))),
      [[0x90 | outputAddress.channel, outputAddress.note]], 'Closest playback uses the output mapping address');
    assert.equal(await page.evaluate(() => window.testMidiSent.some((message) => (message[0] & 0xf0) === 0xe0)), false, 'Layered output needs no pitch bend');
    await assertPlayingSwitch('original', originalPitch, []);
    assert.deepEqual(await page.evaluate(() => window.testMidiSent.filter((message) => (message[0] & 0xf0) === 0x80).map((message) => message.slice(0, 2))),
      [[0x80 | outputAddress.channel, outputAddress.note]], 'Returning Original releases the approximated hardware note');
    assert.equal(await page.evaluate(() => window.testMidiSent.some((message) => (message[0] & 0xf0) === 0x90)), false);
    await stop();
    await page.click('#score-midi');

    // Reference changes must reselect a candidate, not just transpose an old
    // approximation. Layout changes likewise use the newly selected inventory.
    await page.select('#score-playback-mode', 'closest');
    await setReference(35);
    const shifted = await nearest(originalPitch, 35);
    assert.notDeepEqual(shifted.keys, closest.keys);
    await clearObserved();
    await page.click('#score-play');
    await expectFrequency(hz(shifted.pitch));
    assert.deepEqual(await activeKeys(), shifted.keys);
    await stop();
    await setReference(0);
    await page.select('#layout-select', 'stamm');
    const stamm = await nearest(originalPitch, 0, 'stamm');
    await clearObserved();
    await page.click('#score-play');
    await expectFrequency(hz(stamm.pitch));
    assert.deepEqual(await activeKeys(), stamm.keys);
    await stop();

    await drop(rangeEdges, 'comparison-range-edges.mscx');
    assert.equal(await mode(), 'original', 'Every new MuseScore file resets the comparison');
    await page.select('#score-playback-mode', 'closest');
    const low = await nearest(0, 0, 'stamm');
    const high = await nearest(127, 0, 'stamm');
    await clearObserved();
    await page.click('#score-play');
    await expectFrequency(hz(low.pitch));
    await expectFrequency(hz(high.pitch));
    assert.deepEqual(await activeKeys(), [...new Set([...low.keys, ...high.keys])].sort());
    await seek('end');
    await expectSilent();
    const endedAt = await position();
    assert.equal(await state(), 'Replay');
    await clearObserved();
    await page.select('#score-playback-mode', 'original');
    assert.equal(await state(), 'Replay', 'Ended comparison stays ended');
    assert.equal(await position(), endedAt);
    assert.equal(await page.evaluate(() => window.testFrequencies.length), 0);
    await expectSilent();

    // A MIDI file retains its selected input mapping and hides the MuseScore
    // controls, even when the previous score was set to Closest.
    await page.select('#score-playback-mode', 'closest');
    await page.select('#layout-select', 'vogel');
    await page.select('#midi-input-mapping', 'layered');
    await page.select('#midi-input-channel', '1');
    await drop(heldMidi, 'comparison-independent.mid');
    assert.equal(await page.$eval('#score-playback-choice', (element) => element.hidden), true);
    assert.equal(await page.$eval('#score-input-hint', (element) => element.hidden), true);
    assert.equal(await page.$eval('#midi-input-mapping', (select) => select.value), 'layered');
    await clearObserved();
    await page.click('#score-play');
    await expectFrequency(hz(60));
    await stop();
    await drop(highPrime, 'after-midi-comparison.mscx');
    assert.equal(await mode(), 'original');
    await clearObserved();
    await page.click('#score-play');
    await expectFrequency(hz(originalPitch));
    await stop();

    if (process.argv[2]) {
      const bytes = [...fs.readFileSync(process.argv[2])];
      await page.select('#layout-select', 'stamm');
      await drop(bytes, 'johnston-comparison.mscz');
      const stats = await page.evaluate(async (bytes) => {
        const { readScoreFile } = await import('./score-import.js');
        const { mapMuseScore } = await import('./score-mapping.js');
        const { stammLayout } = await import('./layouts/stamm.js');
        const source = await readScoreFile(new File([new Uint8Array(bytes)], 'johnston.mscz'));
        const before = JSON.stringify(source);
        const approximate = mapMuseScore(source, stammLayout, { mode: 'closest' }).score;
        const restored = mapMuseScore(source, stammLayout, { mode: 'original' }).score;
        const pitches = stammLayout.keys.map((key) => 60 + 12 * Math.log2(key.ratio));
        return {
          source: source.notes.length, closest: approximate.notes.length, duration: source.duration,
          unchanged: JSON.stringify(source) === before,
          restored: source.notes.every((note, index) => note.pitch === restored.notes[index].pitch),
          nearest: source.notes.every((note, index) => Math.abs(approximate.notes[index].pitch - note.pitch)
            <= Math.min(...pitches.map((pitch) => Math.abs(pitch - note.pitch))) + 1e-10),
          timing: source.notes.every((note, index) => note.start === approximate.notes[index].start && note.duration === approximate.notes[index].duration),
        };
      }, bytes);
      assert.equal(stats.source, 713);
      assert.equal(stats.closest, stats.source);
      assert.ok(stats.unchanged && stats.restored && stats.nearest && stats.timing, 'All Johnston notes preserve source/timing and use the true nearest key');
      assert.ok(Math.abs(stats.duration - 143.484866) < 0.01);
      await page.select('#score-playback-mode', 'closest');
      await page.click('#score-play');
      await page.waitForFunction(() => document.querySelectorAll('.score-pitch').length > 0);
      assert.equal(await page.$$eval('.score-pitch.is-unavailable', (chips) => chips.length), 0);
      await stop();
      await page.$eval('#score-report', (details) => { details.open = true; });
      await page.screenshot({ path: '/tmp/virtualface-comparison.png' });
      await page.$eval('#score-report', (details) => { details.open = false; });
      console.log(`Johnston comparison: all ${stats.source} notes approximated, exact source pitches and timing preserved, ${stats.duration.toFixed(3)} seconds.`);
    }
    await page.setViewport({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Comparison controls fit mobile width');
    assert.deepEqual(errors, []);
    console.log('MuseScore comparison browser checks passed: original/closest audio, held-note transitions, MIDI output, pause/end, reference/layout, range edges, file independence and mobile.');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
