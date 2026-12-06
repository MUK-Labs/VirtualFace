// Run with Puppeteer available in NODE_PATH and a local HTTP server running.
// Optional first argument: path to the Johnston .mscz (not distributed here).
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require('puppeteer');

(async () => {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.evaluateOnNewDocument(() => {
      window.testMidiSent = [];
      window.testMidiInput = { id: 'test-in', name: 'Test input', state: 'connected' };
      window.testMidiOutput = { id: 'test-out', name: 'Test output', state: 'connected', send: (data) => window.testMidiSent.push([...data]) };
      Object.defineProperty(navigator, 'requestMIDIAccess', { value: async () => ({
        inputs: new Map([['test-in', window.testMidiInput]]),
        outputs: new Map([['test-out', window.testMidiOutput]]),
      }) });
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
    assert.equal(await page.$$eval('.key', (keys) => keys.length), 746);
    await page.click('#midi-button');
    await page.click('#midi-enable');
    await page.waitForFunction(() => !document.querySelector('#midi-routing').hidden);
    await page.select('#midi-input-mapping', 'layered');
    await page.evaluate(() => window.testMidiInput.onmidimessage({ data: [0x90, 60, 100] }));
    assert.ok(await page.$$eval('.key.is-active', (keys) => keys.length) >= 1);
    const middleC = await page.evaluate(() => window.testFrequencies.at(-1));
    assert.ok(Math.abs(middleC - 261.625565) < 0.00001);
    assert.equal(await page.evaluate(() => window.testMidiSent.length), 0, 'input must not echo');
    await page.select('#midi-input-mapping', 'legacy');
    assert.equal(await page.$$eval('.key.is-active', (keys) => keys.length), 0, 'changing input map releases highlights');
    await page.evaluate(() => window.testMidiInput.onmidimessage({ data: [0x80, 60, 0] }));
    await page.select('#midi-output', 'test-out');
    await page.select('#midi-output-format', 'layered');
    await page.click('#midi-button');
    await page.select('#layout-select', 'vogel');
    const cKey = await page.$('.key[data-midi-note="44"][data-channel-offset="0"]');
    await cKey.click();
    assert.deepEqual(await page.evaluate(() => window.testMidiSent.slice(-2)), [[0x90, 60, 100], [0x80, 60, 0]]);

    if (process.argv[2]) {
      await page.evaluate((bytes) => { window.testScoreBytes = bytes; }, [...fs.readFileSync(process.argv[2])]);
      await page.select('#layout-select', 'stamm');
      await (await page.$('#score-file')).uploadFile(path.resolve(process.argv[2]));
      await page.waitForFunction(() => /Original tuning preserved|Could not open/.test(document.querySelector('#score-status').textContent));
      const status = await page.$eval('#score-status', (node) => node.textContent);
      assert.match(status, /Original tuning preserved/);
      await page.click('#score-reference');
      const coverage = await page.$eval('#score-coverage', (node) => node.textContent);
      assert.ok(parseInt(coverage, 10) > 0);
      assert.ok(await page.$$eval('#score-pitches .pitch-unavailable', (rows) => rows.length) > 0);
      await page.click('#score-play');
      await page.waitForFunction(() => document.querySelectorAll('.score-pitch').length > 0);
      assert.ok(await page.$$eval('.key.is-active', (keys) => keys.length) > 0);
      await page.click('#score-play');
      assert.equal(await page.$$eval('.score-pitch', (notes) => notes.length), 0);
      assert.equal(await page.$$eval('.key.is-active', (keys) => keys.length), 0);
      // Seek into a high-prime section: audio must use the score's pitch even
      // when no organ key can be highlighted. Check the first unavailable event.
      const note = await page.evaluate(async () => {
        const { readScoreFile } = await import('./score-import.js');
        const { matchPitch } = await import('./midi-mapping.js');
        const { stammLayout } = await import('./layouts/stamm.js');
        const input = document.querySelector('#organ-reference');
        const file = new File([new Uint8Array(window.testScoreBytes)], 'score.mscz');
        const score = await readScoreFile(file);
        return score.notes.find((event) => !matchPitch(stammLayout, event.pitch, { offsetCents: Number(input.value) }).available);
      });
      assert.ok(note, 'fixture contains unavailable pitches');
      const performance = await page.evaluate(async () => {
        const { readScoreFile } = await import('./score-import.js');
        const { ScorePlayer } = await import('./score-player.js');
        const score = await readScoreFile(new File([new Uint8Array(window.testScoreBytes)], 'score.mscz'));
        let now = 0;
        let callback;
        let played = 0;
        let peak = 0;
        const held = new Set();
        const player = new ScorePlayer({
          clock: () => now,
          setTimer: (fn) => { callback = fn; return 1; },
          clearTimer: () => { callback = null; },
          onNoteOn: (event) => { played++; held.add(event.id); peak = Math.max(peak, held.size); },
          onNoteOff: (event) => held.delete(event.id),
        });
        player.load(score);
        player.play();
        while (now <= score.duration + 0.02) { now += 0.005; callback?.(); }
        return { played, expected: score.notes.length, peak, held: held.size, state: player.state };
      });
      assert.equal(performance.played, performance.expected, 'full score plays every attack');
      assert.equal(performance.held, 0, 'full score releases every voice');
      assert.equal(performance.state, 'ended');
      assert.ok(performance.peak <= 256, 'score fits synthesizer polyphony');
      await page.evaluate((position) => {
        window.testFrequencies = [];
        const seek = document.querySelector('#score-seek');
        seek.value = position;
        seek.dispatchEvent(new Event('input'));
      }, note.start + Math.min(note.duration / 2, 0.01));
      await page.click('#score-play');
      const expected = 440 * 2 ** ((note.pitch - 69) / 12);
      assert.ok(await page.evaluate((frequency) => window.testFrequencies.some((f) => Math.abs(f - frequency) < 1e-8), expected), 'unavailable note uses exact score frequency');
      assert.ok(await page.$('.score-pitch.is-unavailable'));
      await page.click('#score-stop');
      await page.screenshot({ path: process.env.SCREENSHOT_PATH || '/tmp/virtualface-desktop.png' });
      console.log(status);
      console.log(coverage);
      console.log(`Full score transport: ${performance.played} attacks, peak ${performance.peak} held voices, all released.`);
    }
    await page.setViewport({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile page must fit viewport');
    await page.screenshot({ path: '/tmp/virtualface-mobile.png' });
    // Drop a native score, rather than using the file picker. With MIDI enabled,
    // an unavailable tuning must stay audible locally without sending a key.
    await page.evaluate(() => {
      const xml = '<museScore version="3.02"><Score><Staff id="1"><Measure><voice><Chord><durationType>whole</durationType><Note><pitch>65</pitch><tuning>45.4529</tuning></Note></Chord></voice></Measure></Staff></Score></museScore>';
      const transfer = new DataTransfer();
      transfer.items.add(new File([xml], 'unavailable-test.mscx'));
      document.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true }));
    });
    await page.waitForFunction(() => /unavailable-test.mscx.*Original tuning preserved/.test(document.querySelector('#score-status').textContent));
    await page.click('#score-midi');
    await page.evaluate(() => { window.testMidiSent = []; window.testFrequencies = []; });
    await page.click('#score-play');
    assert.ok(await page.$('.score-pitch.is-unavailable'));
    assert.equal(await page.evaluate(() => window.testMidiSent.length), 0);
    assert.ok(await page.evaluate(() => window.testFrequencies.length) > 0);
    await page.click('#score-stop');
    await page.click('#sine-button');
    await page.click('#score-play');
    assert.equal(await page.$eval('#score-play', (button) => button.textContent), 'Pause', 'muted audio does not prevent visual/MIDI playback');
    await page.click('#score-stop');
    assert.deepEqual(errors, []);
    console.log('Browser smoke checks passed: layout, mapping, audio, release, optional score, mobile.');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
