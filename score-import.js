// MuseScore 3 playback import. Pitches are kept as fractional MIDI values;
// the organ's key inventory never changes the imported tuning.
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_XML_BYTES = 8 * 1024 * 1024;
const MAX_NOTES = 100000;
const EPS = 1e-7;
const durations = { longa: 16, breve: 8, whole: 4, half: 2, quarter: 1,
  eighth: 0.5, '16th': 0.25, '32nd': 0.125, '64th': 0.0625,
  '128th': 0.03125, '256th': 0.015625, '512th': 0.0078125, '1024th': 0.00390625 };
const dynamicValues = { pppppp: 1, ppppp: 5, pppp: 10, ppp: 16, pp: 33, p: 49,
  mp: 64, mf: 80, f: 96, ff: 112, fff: 126, ffff: 127 };
const octaveShifts = { '8va': 12, '8vb': -12, '15ma': 24, '15mb': -24, '22ma': 36, '22mb': -36 };

const children = (node, tag) => [...(node?.children ?? [])].filter((child) => child.tagName === tag);
const child = (node, tag) => children(node, tag)[0];
const value = (node, tag, fallback = '') => child(node, tag)?.textContent.trim() ?? fallback;
const descendants = (node, tag) => [...node.getElementsByTagName(tag)];
function number(text, label) {
  const result = Number(text);
  if (text === '' || !Number.isFinite(result)) throw new Error(`Invalid ${label} in the score.`);
  return result;
}
function numeric(node, tag, fallback) {
  return number(value(node, tag, String(fallback)), tag);
}
function fraction(text) {
  const match = /^(-?\d+)\/(\d+)$/.exec(text);
  if (!match || Number(match[2]) === 0) throw new Error('Invalid score duration.');
  return Number(match[1]) / Number(match[2]);
}
function parseXml(text) {
  if (text.length > MAX_XML_BYTES || /<!DOCTYPE|<!ENTITY/i.test(text)) {
    throw new Error('The score XML is too large or contains unsupported document declarations.');
  }
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('The score XML is not valid.');
  return doc;
}
function durationOf(node, measureLength) {
  const kind = value(node, 'durationType');
  const explicit = value(node, 'duration');
  const base = kind === 'measure' ? (explicit ? fraction(explicit) * 4 : measureLength) : durations[kind];
  const dots = numeric(node, 'dots', 0);
  if (!(base > 0) || !Number.isInteger(dots) || dots < 0 || dots > 4) {
    throw new Error(`Unsupported duration: ${kind || 'unspecified'}.`);
  }
  return base * (2 - 2 ** -dots);
}
function pointKey(staff, voice, measure, offset, noteIndex) {
  return [staff, voice, measure, Math.round(offset * 1e8), noteIndex].join(':');
}
function relativePoint(location, point, measures) {
  const measure = point.measure + numeric(location, 'measures', 0);
  const offset = point.offset + (value(location, 'fractions') ? 4 * fraction(value(location, 'fractions')) : 0);
  if (measure < 0 || measure > measures.length) throw new Error('A score connector points outside the score.');
  return {
    staff: point.staff + numeric(location, 'staves', 0),
    voice: point.voice + numeric(location, 'voices', 0),
    measure, offset, noteIndex: point.noteIndex + numeric(location, 'notes', 0),
    beat: (measure === measures.length ? measures.at(-1).end : measures[measure].start) + offset,
  };
}
function activeValue(events, beat, fallback) {
  let result = fallback;
  for (const event of events) {
    if (event.beat > beat + EPS) break;
    result = event.value;
  }
  return result;
}

function performanceOrder(measures, firstStaff) {
  const markers = new Map([['start', { index: 0, end: false }], ['end', { index: measures.length - 1, end: true }]]);
  const jumps = new Map();
  firstStaff.forEach((element, index) => {
    for (const marker of children(element, 'Marker')) {
      const label = value(marker, 'label');
      if (!label || markers.has(label)) throw new Error('Duplicate or unnamed repeat marker.');
      markers.set(label, { index, end: /Right$/.test(value(marker, 'style')) || label === 'fine' });
    }
    const jump = child(element, 'Jump');
    if (jump) jumps.set(index, { to: value(jump, 'jumpTo'), until: value(jump, 'playUntil'), resume: value(jump, 'continueAt') });
  });
  for (const jump of jumps.values()) {
    if (![jump.to, jump.until, jump.resume].filter(Boolean).every((label) => markers.has(label))) {
      throw new Error('A repeat jump references an unknown marker.');
    }
  }
  const order = [];
  const used = new Set();
  let index = 0;
  let following = null;
  let beat = 0;
  while (index < measures.length) {
    if (order.length > 10000) throw new Error('The score has too many repeated measures.');
    const until = following && markers.get(following.until);
    if (until?.index === index && !until.end) {
      index = following.resume ? markers.get(following.resume).index : measures.length;
      following = null;
      continue;
    }
    order.push({ index, start: beat, end: beat + measures[index].length });
    beat += measures[index].length;
    if (until?.index === index && until.end) {
      index = following.resume ? markers.get(following.resume).index : measures.length;
      following = null;
      continue;
    }
    if (jumps.has(index) && !used.has(index)) {
      used.add(index);
      following = jumps.get(index);
      index = markers.get(following.to).index;
    } else index++;
  }
  return order;
}

/** Read the playback subset of MuseScore 3 XML; reject unsupported timing constructs. */
export function parseMuseScore(xml) {
  const doc = parseXml(xml);
  const root = doc.documentElement;
  if (root.tagName !== 'museScore' || !/^3\./.test(root.getAttribute('version') ?? '')) {
    throw new Error('This importer supports MuseScore 3 .mscz and .mscx scores.');
  }
  const score = child(root, 'Score');
  if (!score) throw new Error('No score was found in the file.');
  for (const tag of ['Tuplet', 'startRepeat', 'endRepeat', 'RepeatMeasure', 'Tremolo', 'acciaccatura', 'appoggiatura', 'grace4', 'grace16', 'grace32', 'grace8after', 'grace16after', 'grace32after']) {
    if (descendants(score, tag).length) throw new Error(`${tag} playback is not supported in this first importer.`);
  }
  for (const span of descendants(score, 'Spanner')) {
    if (['Volta', 'Glissando'].includes(span.getAttribute('type'))) {
      throw new Error(`${span.getAttribute('type')} playback is not supported in this first importer.`);
    }
  }
  const staffNodes = children(score, 'Staff');
  if (!staffNodes.length || staffNodes.length > 64) throw new Error('Unsupported number of staves.');
  const staffMeasures = staffNodes.map((staff) => children(staff, 'Measure'));
  if (!staffMeasures[0].length || staffMeasures.some((list) => list.length !== staffMeasures[0].length)) {
    throw new Error('The score has missing or inconsistent measures.');
  }
  const staffParts = new Map();
  children(score, 'Part').forEach((part, partIndex) => {
    children(part, 'Staff').forEach((staff) => staffParts.set(staff.getAttribute('id'), partIndex));
    if (numeric(child(part, 'Instrument'), 'useDrumset', 0)) throw new Error('Drum mappings are not supported.');
    if (numeric(child(part, 'Instrument'), 'transposeChromatic', 0) || numeric(child(part, 'Instrument'), 'transposeDiatonic', 0)) {
      throw new Error('Transposing instruments are not supported in this first importer.');
    }
  });
  const partFor = (index) => staffParts.get(staffNodes[index].getAttribute('id')) ?? index;
  const measures = [];
  let meter = 4;
  let beat = 0;
  staffMeasures[0].forEach((node, index) => {
    const signature = descendants(node, 'TimeSig')[0];
    if (signature) meter = numeric(signature, 'sigN', 4) * 4 / numeric(signature, 'sigD', 4);
    const length = node.hasAttribute('len') ? fraction(node.getAttribute('len')) * 4 : meter;
    if (!(length > 0 && length <= 128)) throw new Error('Unsupported measure length.');
    measures.push({ index, start: beat, length, end: beat + length });
    beat += length;
  });
  const warnings = new Set();
  const tempos = [{ beat: 0, value: 2 }];
  const dynamics = [];
  const spans = [];
  const fermatas = [];
  const rawNotes = [];
  const division = numeric(score, 'Division', 480);
  let serial = 0;
  staffMeasures.forEach((list, staff) => list.forEach((measureNode, measureIndex) => {
    const measure = measures[measureIndex];
    children(measureNode, 'voice').forEach((voiceNode, voice) => {
      let offset = 0;
      let pendingFermata = 1;
      for (const node of voiceNode.children) {
        const tag = node.tagName;
        const point = { staff, voice, measure: measureIndex, offset, noteIndex: 0 };
        const at = measure.start + offset;
        if (tag === 'location') {
          const next = relativePoint(node, point, measures);
          offset = next.beat - measure.start;
        } else if (tag === 'tick') {
          offset = number(node.textContent.trim(), 'tick') / division - measure.start;
        } else if (tag === 'Tempo') {
          const tempo = numeric(node, 'tempo', 2);
          if (!(tempo > 0 && tempo <= 30)) throw new Error('Unsupported tempo.');
          tempos.push({ beat: at, value: tempo });
        } else if (tag === 'Dynamic') {
          let velocity = numeric(node, 'velocity', -1);
          if (velocity <= 0) velocity = dynamicValues[value(node, 'subtype')];
          if (velocity) dynamics.push({ beat: at, value: Math.min(127, velocity), part: partFor(staff) });
        } else if (tag === 'Fermata') {
          pendingFermata = Math.max(pendingFermata, numeric(node, 'timeStretch', 1));
          if (pendingFermata > 20) throw new Error('Unsupported fermata duration.');
        } else if (tag === 'Spanner' && child(node, 'next')) {
          const type = node.getAttribute('type');
          const details = child(node, type);
          const location = child(child(node, 'next'), 'location');
          if (['Ottava', 'Pedal', 'HairPin'].includes(type)) {
            const end = relativePoint(location, point, measures).beat;
            if (end < at) throw new Error('A score span has a negative duration.');
            const subtype = value(details, 'subtype');
            if (type === 'Ottava' && !(subtype in octaveShifts)) throw new Error('Unsupported octave indication.');
            spans.push({ type, start: at, end, staff, part: partFor(staff), subtype,
              change: numeric(details, 'veloChange', 0) });
          } else if (type === 'Trill' && numeric(details, 'play', 1) !== 0) {
            warnings.add('Trill ornaments are played as their written principal notes.');
          }
        } else if (tag === 'StaffText') {
          if (/ped\.?|pedal|sost\./i.test(value(node, 'text'))) {
            warnings.add('Text-only pedal and sostenuto instructions are not interpreted; encoded pedal spans are applied.');
          }
        } else if (tag === 'Chord' || tag === 'Rest') {
          const length = durationOf(node, measure.length);
          if (pendingFermata > 1) fermatas.push({ start: at, end: at + length, factor: pendingFermata });
          pendingFermata = 1;
          if (tag === 'Chord') {
            const articulations = children(node, 'Articulation').map((item) => value(item, 'subtype'));
            const gate = articulations.some((a) => /Staccatissimo/.test(a)) ? 0.33
              : articulations.some((a) => /Staccato/.test(a)) ? 0.5
                : articulations.some((a) => /Tenuto/.test(a)) ? 1 : 0.95;
            const accent = articulations.some((a) => /Accent/.test(a)) ? 1.5 : 1;
            children(node, 'Note').forEach((note, noteIndex) => {
              const pitch = numeric(note, 'pitch', -1);
              const tuning = numeric(note, 'tuning', 0);
              if (!Number.isInteger(pitch) || pitch < 0 || pitch > 127 || Math.abs(tuning) > 12000) {
                throw new Error('A note has an invalid pitch or tuning.');
              }
              const position = { ...point, noteIndex };
              const tie = children(note, 'Spanner').find((item) => item.getAttribute('type') === 'Tie' && child(item, 'next'));
              const target = tie && relativePoint(child(child(tie, 'next'), 'location'), position, measures);
              const eventNode = child(note, 'Events');
              const events = eventNode ? children(eventNode, 'Event').map((event) => ({
                pitch: numeric(event, 'pitch', 0), on: numeric(event, 'ontime', 0) / 1000,
                length: numeric(event, 'len', 1000) / 1000,
              })) : [{ pitch: 0, on: 0, length: gate }];
              if (events.some((event) => event.on < -4 || event.on > 4 || !(event.length > 0 && event.length <= 100) || Math.abs(event.pitch) > 127)) {
                throw new Error('Unsupported per-note playback event.');
              }
              rawNotes.push({ id: ++serial, ...position, start: at, length, pitch, tuning, events,
                play: numeric(note, 'play', 1) !== 0, accent,
                veloType: value(note, 'veloType', 'offset'), veloOffset: numeric(note, 'veloOffset', 0),
                tieTarget: target && pointKey(target.staff, target.voice, target.measure, target.offset, target.noteIndex),
              });
            });
          }
          offset += length;
          if (offset > measure.length + EPS || offset < -EPS) {
            throw new Error(`Unsupported rhythm in measure ${measureIndex + 1}; the voice exceeds its measure.`);
          }
        }
      }
    });
  }));
  if (!rawNotes.length || rawNotes.length > MAX_NOTES) throw new Error('The score has no notes or too many notes.');
  tempos.sort((a, b) => a.beat - b.beat);
  dynamics.sort((a, b) => a.beat - b.beat);
  const notesByPoint = new Map(rawNotes.map((note) => [pointKey(note.staff, note.voice, note.measure, note.offset, note.noteIndex), note]));
  const incomingTies = new Set();
  for (const note of rawNotes) {
    if (!note.tieTarget) continue;
    const target = notesByPoint.get(note.tieTarget);
    if (!target || target.start <= note.start || target.pitch !== note.pitch) {
      throw new Error(`Unsupported or broken tie in measure ${note.measure + 1}.`);
    }
    if (Math.abs(target.tuning - note.tuning) > 0.001) {
      warnings.add('Some tied continuations store a different tuning. A tied note sustains the pitch of its initial attack.');
    }
    incomingTies.add(target.id);
  }
  const velocityAt = (note) => {
    const part = partFor(note.staff);
    const partDynamics = dynamics.filter((event) => event.part === part);
    let velocity = activeValue(partDynamics, note.start, 80);
    for (const span of spans.filter((span) => span.type === 'HairPin' && span.part === part && span.start <= note.start && span.end > note.start)) {
      const initial = activeValue(partDynamics, span.start, 80);
      const ending = partDynamics.find((event) => Math.abs(event.beat - span.end) < EPS);
      const delta = span.change || (ending ? ending.value - initial : span.subtype === '1' ? -16 : 16);
      velocity = initial + delta * (note.start - span.start) / (span.end - span.start);
    }
    if (note.veloType === 'user' || note.veloType === '1') velocity = note.veloOffset;
    else velocity *= (100 + note.veloOffset) / 100;
    return Math.max(1, Math.min(127, Math.round(velocity * note.accent)));
  };
  const sourceNotes = [];
  for (const note of rawNotes) {
    if (!note.play || incomingTies.has(note.id)) continue;
    let last = note;
    let count = 0;
    while (last.tieTarget) {
      last = notesByPoint.get(last.tieTarget);
      if (++count > rawNotes.length) throw new Error('Cyclic note tie.');
    }
    const shift = spans.filter((span) => span.type === 'Ottava' && span.staff === note.staff && span.start <= note.start + EPS && span.end > note.start + EPS)
      .reduce((sum, span) => sum + octaveShifts[span.subtype], 0);
    note.events.forEach((event, eventIndex) => {
      const start = note.start + note.length * event.on;
      let end = last === note ? start + note.length * event.length
        : last.start + last.length * (last.events[0].on + last.events[0].length);
      for (const span of spans.filter((span) => span.type === 'Pedal' && span.part === partFor(note.staff))) {
        if (end > span.start && end < span.end) end = span.end;
      }
      if (end <= start) throw new Error('A note has a negative playback duration.');
      sourceNotes.push({ sourceId: note.id, eventIndex, sourcePitch: note.pitch, tuning: note.tuning,
        pitch: note.pitch + shift + event.pitch + note.tuning / 100, start, end,
        velocity: velocityAt(note), measure: note.measure + 1, staff: note.staff + 1 });
    });
  }
  const order = performanceOrder(measures, staffMeasures[0]);
  const performedTempos = [{ beat: 0, value: 2 }];
  const performedFermatas = [];
  const performedNotes = [];
  for (let occurrence = 0; occurrence < order.length; occurrence++) {
    const visit = order[occurrence];
    const measure = measures[visit.index];
    const shift = visit.start - measure.start;
    for (const tempo of tempos.filter((tempo) => tempo.beat >= measure.start && tempo.beat < measure.end)) {
      performedTempos.push({ beat: tempo.beat + shift, value: tempo.value });
    }
    for (const fermata of fermatas.filter((item) => item.start >= measure.start && item.start < measure.end)) {
      performedFermatas.push({ ...fermata, start: fermata.start + shift, end: Math.min(fermata.end, measure.end) + shift });
    }
    // At a jump, release ties and pedal tails rather than carrying them into
    // an unrelated passage. Contiguous measure visits retain their tails.
    let runEnd = measure.end;
    for (let next = occurrence + 1; next < order.length && order[next].index === order[next - 1].index + 1; next++) {
      runEnd = measures[order[next].index].end;
    }
    for (const note of sourceNotes.filter((note) => note.measure === visit.index + 1)) {
      if (note.start < measure.start - EPS) throw new Error('Playback events before their measure are not supported.');
      performedNotes.push({ ...note, id: `score-${occurrence}-${note.sourceId}-${note.eventIndex}`,
        startBeat: note.start + shift, endBeat: Math.min(note.end, runEnd) + shift });
    }
  }
  if (performedNotes.length > MAX_NOTES) throw new Error('The repeated score has too many notes.');
  const totalBeats = order.at(-1).end;
  const boundaries = [...new Set([0, totalBeats, ...performedTempos.map((item) => item.beat),
    ...performedFermatas.flatMap((item) => [item.start, item.end])])].sort((a, b) => a - b);
  performedTempos.sort((a, b) => a.beat - b.beat);
  const segments = [];
  let seconds = 0;
  boundaries.slice(0, -1).forEach((start, index) => {
    const end = boundaries[index + 1];
    const factor = Math.max(1, ...performedFermatas.filter((item) => item.start <= start + EPS && item.end > start + EPS).map((item) => item.factor));
    const secondsPerBeat = factor / activeValue(performedTempos, start, 2);
    segments.push({ start, end, seconds, secondsPerBeat });
    seconds += (end - start) * secondsPerBeat;
  });
  const timeAt = (position) => {
    const segment = segments.find((segment) => position >= segment.start - EPS && position < segment.end - EPS) ?? segments.at(-1);
    return segment.seconds + (position - segment.start) * segment.secondsPerBeat;
  };
  const notes = performedNotes.map((note) => ({ id: note.id, pitch: note.pitch, sourcePitch: note.sourcePitch,
    tuning: note.tuning, start: timeAt(note.startBeat), duration: timeAt(note.endBeat) - timeAt(note.startBeat),
    velocity: note.velocity, measure: note.measure, staff: note.staff })).sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  if (notes.some((note) => !Number.isFinite(note.duration) || note.duration <= 0 || note.start < -EPS || note.pitch < 0 || note.pitch > 127)) {
    throw new Error('A playback note is outside the supported MIDI pitch or time range.');
  }
  if (spans.some((span) => span.type === 'HairPin')) {
    warnings.add('Crescendos and diminuendos change note attacks; held sine tones do not reproduce piano dynamics.');
  }
  const titleNode = descendants(score, 'Text').find((text) => value(text, 'style') === 'Title');
  const subtitleNodes = descendants(score, 'Text').filter((text) => value(text, 'style') === 'Subtitle');
  const movement = subtitleNodes.map((node) => value(node, 'text')).find((text) => /^\d+[.\s]/.test(text));
  const title = [value(titleNode, 'text'), movement].filter(Boolean).join(' — ') || 'Imported score';
  return { title, notes, duration: Math.max(seconds, ...notes.map((note) => note.start + note.duration)),
    warnings: [...warnings], measureCount: measures.length, performedMeasureCount: order.length };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function zipEntries(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let end = bytes.length - 22;
  const limit = Math.max(0, end - 65535);
  while (end >= limit && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < limit || end < 0) throw new Error('This is not a valid .mscz archive.');
  if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true)) throw new Error('Split ZIP archives are not supported.');
  const count = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  let cursor = view.getUint32(end + 16, true);
  if (count > 2048 || cursor + directorySize > end) throw new Error('Unsupported score archive directory.');
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || view.getUint32(cursor, true) !== 0x02014b50) throw new Error('Damaged score archive directory.');
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressed = view.getUint32(cursor + 20, true);
    const size = view.getUint32(cursor + 24, true);
    const nameSize = view.getUint16(cursor + 28, true);
    const extraSize = view.getUint16(cursor + 30, true);
    const commentSize = view.getUint16(cursor + 32, true);
    const offset = view.getUint32(cursor + 42, true);
    const next = cursor + 46 + nameSize + extraSize + commentSize;
    if (next > end) throw new Error('Damaged score archive entry.');
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameSize));
    if (entries.has(name)) throw new Error('Duplicate entries in the score archive.');
    entries.set(name, { flags, method, crc, compressed, size, offset });
    cursor = next;
  }
  return async (name) => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`The score archive does not contain ${name}.`);
    const { flags, method, crc, compressed, size, offset } = entry;
    if (flags & 1 || ![0, 8].includes(method) || size > MAX_XML_BYTES || offset + 30 > bytes.length) {
      throw new Error('Unsupported or oversized score archive entry.');
    }
    if (view.getUint32(offset, true) !== 0x04034b50) throw new Error('Damaged score archive entry.');
    const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    if (start + compressed > bytes.length) throw new Error('Truncated score archive.');
    let output = bytes.subarray(start, start + compressed);
    if (method === 8) {
      let decompressor;
      try { decompressor = new DecompressionStream('deflate-raw'); }
      catch { throw new Error('This browser cannot open compressed scores. Use a current browser or an uncompressed .mscx file.'); }
      const reader = new Blob([output]).stream().pipeThrough(decompressor).getReader();
      const chunks = [];
      let length = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.length;
        if (length > size || length > MAX_XML_BYTES) {
          await reader.cancel();
          throw new Error('The decompressed score exceeds its size limit.');
        }
        chunks.push(part.value);
      }
      output = new Uint8Array(length);
      let position = 0;
      for (const chunk of chunks) { output.set(chunk, position); position += chunk.length; }
    }
    if (output.length !== size || crc32(output) !== crc) throw new Error('The score archive failed its integrity check.');
    return decoder.decode(output);
  };
}

/** Files stay in this browser tab; imported XML never executes or fetches URLs. */
export async function readScoreFile(file) {
  if (!file || file.size > MAX_FILE_BYTES) throw new Error('Choose a MuseScore file smaller than 20 MB.');
  const extension = file.name?.split('.').at(-1).toLowerCase();
  if (!['mscz', 'mscx'].includes(extension)) throw new Error('Choose a MuseScore 3 .mscz or .mscx file.');
  let xml;
  if (extension === 'mscx') xml = await file.text();
  else {
    const buffer = await file.arrayBuffer();
    if (buffer.byteLength < 22) throw new Error('This score archive is incomplete.');
    const readEntry = await zipEntries(buffer);
    const container = parseXml(await readEntry('META-INF/container.xml'));
    const candidates = descendants(container, 'rootfile').map((node) => node.getAttribute('full-path')).filter((name) => name?.endsWith('.mscx'));
    if (candidates.length !== 1) throw new Error('The score archive must contain one main MuseScore score.');
    xml = await readEntry(candidates[0]);
  }
  const result = parseMuseScore(xml);
  if (result.title === 'Imported score') result.title = file.name.replace(/\.mscx?z?$/i, '');
  return result;
}
