// Run with Puppeteer available in NODE_PATH and a local HTTP server running.
// Optional first argument: path to the Johnston .mscz (not distributed here).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const puppeteer = require('puppeteer');

const scoreXml = (pitch, tuning = 0) => `<museScore version="3.02"><Score><Staff id="1"><Measure><voice>
  <Tempo><tempo>0.25</tempo></Tempo><Chord><durationType>whole</durationType><Articulation><subtype>articTenutoAbove</subtype></Articulation>
  <Note><pitch>${pitch}</pitch><tuning>${tuning}</tuning><veloType>user</veloType><veloOffset>93</veloOffset></Note>
  </Chord></voice></Measure></Staff></Score></museScore>`;
const highPrime = [...Buffer.from(scoreXml(65, 45.4529))];
const collisions = [...Buffer.from(`<museScore version="3.02"><Score><Staff id="1">
  <Measure><voice><Tempo><tempo>2</tempo></Tempo><Chord><durationType>whole</durationType>
    <Note><pitch>0</pitch></Note><Note><pitch>2</pitch></Note></Chord></voice>
    <voice><Rest><durationType>quarter</durationType></Rest><Chord><durationType>half</durationType>
    <Note><pitch>1</pitch></Note></Chord><Rest><durationType>quarter</durationType></Rest></voice></Measure>
  <Measure><voice><Chord><durationType>quarter</durationType><Note><pitch>0</pitch></Note></Chord>
    <Rest><durationType>half</durationType></Rest><Rest><durationType>quarter</durationType></Rest></voice></Measure>
  </Staff></Score></museScore>`.replaceAll('<Chord>', '<Chord><Articulation><subtype>articTenutoAbove</subtype></Articulation>'))];

// Independent wire decoder: validate event boundaries, channel messages, and
// the physical key gate. A raw byte search cannot distinguish status from meta data.
function decode(bytes) {
  const buffer = Buffer.from(bytes);
  assert.equal(buffer.toString('ascii', 0, 4), 'MThd');
  assert.equal(buffer.readUInt32BE(4), 6);
  assert.equal(buffer.readUInt16BE(8), 0, 'Organ export is a format 0 file');
  assert.equal(buffer.readUInt16BE(10), 1);
  const division = buffer.readUInt16BE(12);
  assert.ok(division > 0 && division < 0x8000, 'Export uses PPQN timing');
  assert.equal(buffer.toString('ascii', 14, 18), 'MTrk');
  assert.equal(buffer.readUInt32BE(18), buffer.length - 22);
  let position = 22;
  const vlq = () => {
    let value = 0;
    for (let count = 0; count < 4; count++) {
      assert.ok(position < buffer.length);
      const byte = buffer[position++];
      value = value * 128 + (byte & 127);
      if (!(byte & 128)) return value;
    }
    assert.fail('Overlong delta or meta length');
  };
  let tick = 0;
  let seconds = 0;
  let tempo = 500000;
  let ended = false;
  const notes = [];
  const channelEvents = [];
  const held = new Map();
  while (position < buffer.length) {
    const delta = vlq();
    tick += delta;
    seconds += delta * tempo / division / 1000000;
    const status = buffer[position++];
    assert.ok(status >= 0x80, 'Export uses explicit statuses');
    if (status === 0xff) {
      const type = buffer[position++];
      const length = vlq();
      assert.ok(position + length <= buffer.length);
      if (type === 0x51) {
        assert.equal(length, 3);
        tempo = buffer.readUIntBE(position, 3);
      }
      if (type === 0x2f) {
        assert.equal(length, 0);
        assert.equal(position, buffer.length);
        ended = true;
      }
      position += length;
      continue;
    }
    assert.ok([0x80, 0x90].includes(status & 0xf0), `Unexpected event 0x${status.toString(16)}: no bend, SysEx or controllers`);
    const note = buffer[position++];
    const velocity = buffer[position++];
    assert.ok(note < 128 && velocity < 128);
    const channel = (status & 15) + 1;
    const on = (status & 0xf0) === 0x90 && velocity > 0;
    const key = `${channel}:${note}`;
    channelEvents.push({ tick, seconds, channel, note, velocity, on });
    if (on) {
      assert.equal(held.has(key), false, 'A physical key is not retriggered while held');
      const entry = { channel, midiNote: note, start: seconds, velocity };
      held.set(key, entry);
      notes.push(entry);
    } else {
      assert.ok(held.has(key), `Note Off must release a held key ${key}`);
      held.get(key).duration = seconds - held.get(key).start;
      assert.ok(held.get(key).duration > 0);
      held.delete(key);
    }
  }
  assert.ok(ended, 'End of Track is present');
  assert.equal(held.size, 0, 'Every note releases before the file ends');
  return { notes, channelEvents, duration: seconds, division };
}
const near = (a, b) => assert.ok(Math.abs(a - b) <= 0.0006, `${a} differs from ${b}`);

(async () => {
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.evaluateOnNewDocument(() => {
      window.testMidiRequests = 0;
      Object.defineProperty(navigator, 'requestMIDIAccess', { value: async () => {
        window.testMidiRequests++;
        throw new Error('Export must not request a MIDI device');
      } });
      window.testDownloads = [];
      const blobs = new Map();
      const createUrl = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        const url = createUrl(blob);
        blobs.set(url, blob);
        return url;
      };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        const blob = blobs.get(this.href);
        if (blob && /\.mid$/i.test(this.download)) {
          window.testDownloads.push({ name: this.download, mime: blob.type,
            data: blob.arrayBuffer().then((buffer) => [...new Uint8Array(buffer)]) });
        } else click.call(this);
      };
      window.testFrequencies = [];
      const createOscillator = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = function () {
        const oscillator = createOscillator.call(this);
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
    const download = async () => {
      assert.equal(await page.$eval('#score-export-midi', (button) => button.disabled), false);
      const before = await page.evaluate(() => window.testDownloads.length);
      await page.click('#score-export-midi');
      await page.waitForFunction((count) => window.testDownloads.length > count, {}, before);
      const result = await page.evaluate(async () => {
        const last = window.testDownloads.at(-1);
        return { name: last.name, mime: last.mime, bytes: await last.data };
      });
      assert.match(result.name, /\.mid$/i);
      assert.match(result.name.toLowerCase(), /closest/);
      assert.match(result.mime, /midi/);
      return { ...result, ...decode(result.bytes) };
    };
    // Choose pitches from actual physical ratios, then resolve only their
    // address via the selected output catalog (not via the export engine).
    const addressFor = (pitch, profile, base, offset = 0, layoutId = 'vogel') => page.evaluate(async ({ pitch, profile, base, offset, layoutId }) => {
      const layouts = await import(`./layouts/${layoutId}.js`);
      const { createMidiMapping } = await import('./midi-mapping.js');
      const layout = layouts[`${layoutId}Layout`];
      const candidates = layout.keys.map((key) => ({ key, pitch: 60 + 12 * Math.log2(key.ratio) }))
        .sort((a, b) => a.pitch - b.pitch || a.key.id.localeCompare(b.key.id));
      let best = candidates[0];
      for (const candidate of candidates) {
        if (Math.abs(candidate.pitch + offset / 100 - pitch) < Math.abs(best.pitch + offset / 100 - pitch) - 1e-10) best = candidate;
      }
      const entry = createMidiMapping(layout, profile).forKey(best.key);
      return entry && { midiNote: entry.note, channel: (base - 1 + entry.channelOffset) % 16 + 1, key: best.key.id };
    }, { pitch, profile, base, offset, layoutId });
    const assertAddress = (note, expected) => {
      assert.equal(note.midiNote, expected.midiNote);
      assert.equal(note.channel, expected.channel);
    };
    const setReference = (value) => page.$eval('#organ-reference', (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('change'));
    }, value);

    await page.select('#layout-select', 'vogel');
    await page.click('#midi-button');
    for (const selector of ['#midi-output-format', '#midi-output-channel']) {
      assert.ok(await page.$eval(selector, (select) => !select.disabled && select.offsetParent !== null), 'Output settings work without device permission');
    }
    await page.click('#midi-button');
    await drop(highPrime, 'high-prime-export.mscx');
    assert.equal(await page.$eval('#score-export-section', (section) => section.hidden), false);
    assert.equal(await page.$eval('#score-playback-mode', (select) => select.value), 'original');
    const original = await download();
    assert.equal(original.notes.length, 1);
    assertAddress(original.notes[0], await addressFor(65.454529, 'legacy', 1));
    assert.equal(original.notes[0].velocity, 93);
    near(original.notes[0].start, 0);
    near(original.notes[0].duration, 16);
    near(original.duration, 16);

    await page.click('#score-play');
    await page.$eval('#score-seek', (seek) => { seek.value = '1.2'; seek.dispatchEvent(new Event('input')); });
    const positionBefore = await page.$eval('#score-seek', (seek) => Number(seek.value));
    const playedBefore = await page.evaluate(() => window.testFrequencies.length);
    const playingExport = await download();
    assert.deepEqual(playingExport.bytes, original.bytes, 'Export uses the complete performance regardless of playhead');
    assert.equal(await page.$eval('#score-play', (button) => button.textContent), 'Pause');
    assert.equal(await page.$eval('#score-playback-mode', (select) => select.value), 'original');
    assert.equal(await page.evaluate(() => window.testFrequencies.length), playedBefore, 'Export does not restart or retune audio');
    const positionAfter = await page.$eval('#score-seek', (seek) => Number(seek.value));
    assert.ok(positionAfter >= positionBefore && positionAfter < positionBefore + 1);
    await page.click('#score-stop');
    await page.select('#score-playback-mode', 'closest');
    assert.deepEqual((await download()).bytes, original.bytes, 'Export is closest-key in either playback mode');

    await page.select('#midi-output-format', 'layered');
    await page.select('#midi-output-channel', '16');
    const layered = await download();
    assertAddress(layered.notes[0], await addressFor(65.454529, 'layered', 16));
    assert.notDeepEqual(layered.bytes, original.bytes, 'Selected output mapping/base channel affects exported addresses');
    await setReference(20);
    const shifted = await download();
    assertAddress(shifted.notes[0], await addressFor(65.454529, 'layered', 16, 20));
    await page.select('#layout-select', 'stamm');
    const stamm = await download();
    assertAddress(stamm.notes[0], await addressFor(65.454529, 'layered', 16, 20, 'stamm'));

    await page.select('#midi-output-format', 'tuned');
    assert.equal(await page.$eval('#score-export-midi', (button) => button.disabled), true);
    assert.match(await page.$eval('#score-export-status', (node) => node.textContent), /Legacy|Layered/i);
    await page.select('#midi-output-format', 'layered');
    await setReference(0);
    await page.select('#layout-select', 'vogel');
    await drop([...Buffer.from(scoreXml(60, 48.7703814))], 'unaddressable-layer.mscx');
    assert.equal(await page.$eval('#score-export-midi', (button) => button.disabled), true, 'Missing output addresses block partial downloads');
    assert.ok(await page.$$eval('#score-export-missing li', (items) => items.length > 0), 'Unavailable output keys are listed');
    await page.select('#midi-output-format', 'raw');
    assert.equal((await download()).notes.length, 1, 'Legacy mapping resolves the unaddressable layer');

    await drop(collisions, 'overlapping-keys.mscx');
    const merged = await download();
    assert.equal(merged.notes.length, 2, 'Coincident and nested uses of one physical key coalesce');
    near(merged.notes[0].start, 0);
    near(merged.notes[0].duration, 2);
    near(merged.notes[1].start, 2);
    near(merged.notes[1].duration, 0.5);
    near(merged.duration, 4, 'Trailing rest is retained');
    assert.match(await page.$eval('#score-export-status', (node) => node.textContent), /merg|overlap/i);
    await drop(merged.bytes, 'round-trip.mid');
    assert.equal(await page.$eval('#score-export-section', (section) => section.hidden), true, 'Closest-score export stays scoped to MuseScore');

    if (process.argv[2]) {
      await page.select('#layout-select', 'stamm');
      await page.select('#midi-output-channel', '1');
      const sourceBytes = [...fs.readFileSync(process.argv[2])];
      await drop(sourceBytes, 'johnston-export.mscz');
      await page.click('#score-reference');
      const exported = await download();
      const imported = await page.evaluate(async ({ bytes, sourceBytes }) => {
        const { parseMidiFile } = await import('./midi-file.js');
        const { readScoreFile } = await import('./score-import.js');
        const { stammLayout } = await import('./layouts/stamm.js');
        const score = parseMidiFile(new Uint8Array(bytes));
        const source = await readScoreFile(new File([new Uint8Array(sourceBytes)], 'johnston.mscz'));
        const shift = Number(document.querySelector('#organ-reference').value) / 100;
        const candidates = stammLayout.keys.map((key) => ({ key, pitch: 60 + 12 * Math.log2(key.ratio) + shift }))
          .sort((a, b) => a.pitch - b.pitch || a.key.id.localeCompare(b.key.id));
        const expected = source.notes.map((note) => {
          let best = candidates[0];
          for (const candidate of candidates) {
            if (Math.abs(candidate.pitch - note.pitch) < Math.abs(best.pitch - note.pitch) - 1e-10) best = candidate;
          }
          return { midiNote: best.key.midiNote, channel: (best.key.channelOffset ?? 0) + 1,
            start: note.start, duration: note.duration, velocity: note.velocity };
        });
        return { duration: score.duration, notes: score.notes.length, warnings: score.warnings, expected };
      }, { bytes: exported.bytes, sourceBytes });
      near(imported.duration, 143.484866);
      assert.equal(imported.notes, exported.notes.length);
      assert.deepEqual(imported.warnings, []);
      assert.ok(exported.notes.length > 0 && exported.notes.length <= 713);
      assert.equal(imported.expected.length, 713);
      for (const expected of imported.expected) {
        assert.ok(exported.notes.some((note) => note.channel === expected.channel && note.midiNote === expected.midiNote
          && note.start <= expected.start + 0.0006
          && note.start + note.duration >= expected.start + expected.duration - 0.0006), 'Every Johnston event selects the nearest physical key for its full duration');
      }
      for (const note of exported.notes) {
        assert.ok(imported.expected.some((expected) => note.channel === expected.channel && note.midiNote === expected.midiNote
          && Math.abs(note.start - expected.start) < 0.0006 && note.velocity === expected.velocity), 'Each physical attack retains a source attack and its velocity');
      }
      fs.writeFileSync('/tmp/virtualface-johnston-closest.mid', Buffer.from(exported.bytes));
      await page.screenshot({ path: '/tmp/virtualface-midi-export.png' });
      console.log(`Johnston MIDI export: ${exported.notes.length} physical-key attacks, ${exported.duration.toFixed(3)} seconds, no bends or held keys at end.`);
    }
    assert.equal(await page.evaluate(() => window.testMidiRequests), 0, 'Export never requires Web MIDI');
    await page.setViewport({ width: 390, height: 844 });
    if (await page.$eval('#score-export-section', (section) => section.hidden)) await drop(highPrime, 'mobile-export.mscx');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Export controls fit mobile width');
    await page.$eval('#score-export-midi', (button) => button.scrollIntoView({ block: 'nearest' }));
    assert.ok(await page.$eval('#score-export-midi', (button) => {
      const rect = button.getBoundingClientRect();
      const panel = document.querySelector('#score-panel').getBoundingClientRect();
      return rect.top >= Math.max(0, panel.top) && rect.bottom <= Math.min(innerHeight, panel.bottom);
    }), 'Export remains reachable by scrolling the mobile score panel');
    assert.deepEqual(errors, []);
    console.log('MIDI export browser checks passed: actual download bytes, output mappings/channels, fractional pitches, reference/layout, held-key merges, no bends, blocked exports, transport independence and mobile.');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
