import { stammLayout } from "./layouts/stamm.js";
import { vogelLayout } from "./layouts/vogel.js";
import { readControllerFile, readControllerSnapshot, readControllerUrl } from "./layouts/import.js";
import { renderArtwork, setArtworkActive } from "./layouts/artwork.js";
import { WebMidi } from "./midi.js";
import { TunedMidi } from "./tuned-midi.js";
import { SineSynth } from "./sine.js";
import { createMidiMapping, resolveMidiInput } from "./midi-mapping.js";
import { ScorePanel } from "./score-panel.js";

const app = document.querySelector(".app");
const layoutSelect = document.querySelector("#layout-select");
const instrumentName = document.querySelector("#instrument-name");
const keyLegend = document.querySelector(".legend");
const sineButton = document.querySelector("#sine-button");
const sourceLink = document.querySelector(".source-link");
const keyboard = document.querySelector("#keyboard");
const stage = document.querySelector(".stage");
const panel = document.querySelector("#midi-panel");
const midiButton = document.querySelector("#midi-button");
const enableMidi = document.querySelector("#midi-enable");
const midiStatus = document.querySelector("#midi-status");
const midiDot = document.querySelector("#midi-dot");
const routing = document.querySelector("#midi-routing");
const inputDevice = document.querySelector("#midi-input");
const inputChannel = document.querySelector("#midi-input-channel");
const inputMappingSelect = document.querySelector("#midi-input-mapping");
const outputDevice = document.querySelector("#midi-output");
const outputChannel = document.querySelector("#midi-output-channel");
const outputFormat = document.querySelector("#midi-output-format");
const voiceRouting = document.querySelector("#midi-voice-routing");
const bendRange = document.querySelector("#midi-bend-range");
const tunedOptions = document.querySelectorAll(".tuned-option");
const midiMapping = document.querySelector("#midi-mapping");
const midiWarning = document.querySelector("#midi-warning");
const fullscreen = document.querySelector("#fullscreen");
const fullscreenLabel = document.querySelector("#fullscreen-label");
const keyInfo = document.querySelector("#key-info");

const layouts = new Map([stammLayout, vogelLayout].map((layout) => [layout.id, layout]));
const importedLayoutId = "imported";
const organName = instrumentName.textContent;
const keysById = new Map();
let layout;
const buttons = new Map();
const localSources = new Map();
const localCounts = new Map();
const inboundSources = new Map();
const inboundNotes = new Map();
const outputSources = new Map();
const rawOutputCounts = new Map();
let inputMap;
let outputMap;
let scorePanel = null;
const defaultHint = keyInfo.textContent;
let banks = 1;
let outputConnected = false;
let inspectedKey = null;

function channelOffset(key) {
  return key.channelOffset ?? 0;
}

function address(channel, note) {
  return `${channel}:${note}`;
}

function setOptions(select, options, value) {
  select.replaceChildren(...options.map(({ id, name }) => new Option(name, id)));
  select.value = value;
}

const channels = Array.from({ length: 16 }, (_, index) => {
  const id = String(index + 1);
  return { id, name: id };
});
const none = { id: "none", name: "None" };
const all = { id: "all", name: "All devices" };
const anyChannel = { id: "any", name: "Any channel" };

setOptions(outputChannel, channels, "1");

function tunedOutput() {
  return outputFormat.value === "tuned";
}

function pitchFor(key) {
  return 60 + 12 * Math.log2(key.ratio) + (scorePanel?.referenceOffset ?? 0) / 100;
}

function noteAddress(key) {
  const describe = (entry, base) => entry
    ? `note ${entry.note}, ${base === "any" ? "any channel" : `ch. ${((Number(base) - 1 + entry.channelOffset) % 16) + 1}`}`
    : "unmapped in this profile";
  const input = describe(inputMap?.forKey(key), inputChannel.value);
  const output = tunedOutput() ? "note + pitch bend" : describe(outputMap?.forKey(key), outputChannel.value);
  const frequency = 440 * 2 ** ((pitchFor(key) - 69) / 12);
  return `${frequency.toFixed(2)} Hz · in ${input} · out ${output}`;
}

function showKey(key) {
  inspectedKey = key;
  const hint = layout?.artworkUrl ? "Press a painted region to light it" : defaultHint;
  keyInfo.textContent = key ? `${key.label} · ${noteAddress(key)}` : hint;
}

function refreshKeyAddresses() {
  for (const [key, button] of buttons) button.title = `${key.label} · ${noteAddress(key)}`;
  showKey(inspectedKey);
}

function refreshKey(key) {
  const active = localCounts.has(key) || inboundSources.has(key);
  const button = buttons.get(key);
  if (!button) return;
  button.classList.toggle("is-active", active);
  button.setAttribute("aria-pressed", String(active));
  setArtworkActive(button, active);
}

function setHighlights(id, keys, on) {
  for (const key of keys) {
    if (on) {
      if (!inboundSources.has(key)) inboundSources.set(key, new Set());
      inboundSources.get(key).add(id);
    } else {
      const sources = inboundSources.get(key);
      sources?.delete(id);
      if (sources?.size === 0) inboundSources.delete(key);
    }
    refreshKey(key);
  }
}

function routeInput({ note, on, channel, source, velocity }) {
  const id = `midi:${source}:${note}`;
  if (!on) {
    const active = inboundNotes.get(id);
    if (!active) return;
    sine.release(id);
    setHighlights(id, active.keys, false);
    inboundNotes.delete(id);
    return;
  }
  if (inboundNotes.has(id)) return;
  const entry = resolveMidiInput(inputMap, note, channel, inputChannel.value);
  if (!entry) {
    showMidiWarning(`Channel ${channel}, note ${note} has no key in the selected input mapping.`);
    return;
  }
  inboundNotes.set(id, entry);
  setHighlights(id, entry.keys, true);
  sine.press(id, 440 * 2 ** ((entry.pitch + (scorePanel?.referenceOffset ?? 0) / 100 - 69) / 12), velocity);
}

function sendOutput(id, key, pitch, velocity) {
  if (!outputConnected || outputSources.has(id)) return;
  if (tunedOutput()) {
    if (tunedMidi.press(id, pitch, velocity)) outputSources.set(id, { tuned: true });
    return;
  }
  const entry = outputMap?.forKey(key);
  if (!entry) {
    showMidiWarning(`${key.label} has no address in this output mapping. Use legacy addresses for this key.`);
    return;
  }
  const addressId = address(entry.channelOffset, entry.note);
  const count = rawOutputCounts.get(addressId) || 0;
  if (!count && !midi.press(entry.note, velocity, entry.channelOffset)) return;
  rawOutputCounts.set(addressId, count + 1);
  outputSources.set(id, { entry, addressId });
}

function releaseOutput(id) {
  const sent = outputSources.get(id);
  if (!sent) return;
  outputSources.delete(id);
  if (sent.tuned) {
    tunedMidi.release(id);
    return;
  }
  const count = (rawOutputCounts.get(sent.addressId) || 1) - 1;
  if (count) rawOutputCounts.set(sent.addressId, count);
  else {
    rawOutputCounts.delete(sent.addressId);
    midi.release(sent.entry.note, sent.entry.channelOffset);
  }
}

function clearOutputs() {
  for (const id of outputSources.keys()) releaseOutput(id);
  tunedMidi.panic();
}

function renderMidi(state) {
  const connected = state.status === "connected";
  midiDot.classList.toggle("connected", connected);
  routing.hidden = !connected;
  enableMidi.hidden = connected || state.status === "unavailable";
  enableMidi.disabled = state.status === "connecting";
  enableMidi.textContent = state.status === "error" ? "Retry MIDI" : "Enable MIDI";
  const messages = {
    idle: "Enable MIDI to connect a controller or a sound source.",
    connecting: "Waiting for MIDI permission…",
    connected: state.inputs.length || state.outputs.length
      ? "Choose the input and output ports for this keyboard."
      : "MIDI enabled. Connect a device to see its ports.",
    error: state.error || "MIDI access failed.",
    unavailable: "Web MIDI is unavailable here. Try a supported browser over HTTPS or localhost.",
  };
  midiStatus.textContent = state.error || messages[state.status];
  setOptions(inputDevice, [all, none, ...state.inputs], state.inputId);
  setOptions(outputDevice, [none, ...state.outputs], state.outputId);
  outputChannel.value = String(state.outputChannel);
  outputConnected = connected && state.outputId !== none.id;
  refreshKeyAddresses();
}

function showMidiWarning(message = "") {
  midiWarning.textContent = message;
  midiWarning.hidden = !message;
  if (panel.hidden && message) keyInfo.textContent = message;
}

const sine = new SineSynth();
let sineEnabled = sine.supported;
sineButton.hidden = !sine.supported;
sineButton.addEventListener("click", () => {
  sineEnabled = !sineEnabled;
  sine.setEnabled(sineEnabled);
  sineButton.setAttribute("aria-pressed", String(sineEnabled));
  if (sineEnabled) sine.unlock();
  else scorePanel?.pause();
});
const midi = new WebMidi({
  onNote: routeInput,
  onState: renderMidi,
  onOutputChange: clearOutputs,
});
const tunedMidi = new TunedMidi({
  send: (message) => midi.sendMessage(message),
  onVoiceLimit: () => showMidiWarning(voiceRouting.value === "single"
    ? "Single-channel output can hold one tuned note at a time."
    : "All tuned MIDI channels are in use."),
});
enableMidi.addEventListener("click", () => {
  sine.unlock();
  midi.connect();
});

function rebuildMappings() {
  if (!layout) return;
  const previousProfile = inputMap?.id;
  inputMap = createMidiMapping(layout, inputMappingSelect.value, { offsetCents: scorePanel?.referenceOffset ?? 0 });
  outputMap = createMidiMapping(layout, outputFormat.value === "layered" ? "layered" : "legacy");
  banks = inputMap.banks;
  const previous = inputMap.id === "closest" && previousProfile !== "closest" ? anyChannel.id : inputChannel.value;
  setOptions(inputChannel, banks === 1 ? [anyChannel, ...channels] : channels,
    previous !== anyChannel.id && Number(previous) ? previous : banks === 1 ? anyChannel.id : "1");
  inputChannel.labels[0].firstChild.textContent = banks > 1 ? "Input base channel" : "Input channel";
}

function updateInput() {
  // The Web MIDI port filter is fixed only when the layout fits on one channel.
  const selection = inputChannel.value;
  midi.setInput(inputDevice.value || all.id, banks === 1 && selection !== anyChannel.id ? Number(selection) : null);
}

inputDevice.addEventListener("change", () => {
  clearInputHighlights();
  updateInput();
});
inputChannel.addEventListener("change", () => {
  clearInputHighlights();
  updateInput();
  refreshKeyAddresses();
  refreshMidiMapping();
  scorePanel?.mappingChanged();
});
inputMappingSelect.addEventListener("change", () => {
  clearInputHighlights();
  rebuildMappings();
  updateInput();
  refreshMidiMapping();
  refreshKeyAddresses();
  scorePanel?.mappingChanged();
});

document.querySelector("#download-mapping").addEventListener("click", () => {
  const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
  const base = Number(inputChannel.value) || 1;
  const rows = [["profile", "channel", "note", "key_ids", "labels", "frequency_hz"]];
  for (const entry of inputMap.entries) rows.push([
    inputMap.id, inputChannel.value === anyChannel.id ? "any" : ((base - 1 + entry.channelOffset) % 16) + 1, entry.note,
    entry.keys.map((key) => key.id).join(" | "), entry.keys.map((key) => key.label).join(" | "),
    440 * 2 ** ((entry.pitch + (scorePanel?.referenceOffset ?? 0) / 100 - 69) / 12),
  ]);
  const url = URL.createObjectURL(new Blob([rows.map((row) => row.map(quote).join(",")).join("\r\n")], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `virtualface-${layout.id}-${inputMap.id}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

function refreshMidiMapping() {
  const tuned = tunedOutput();
  for (const option of tunedOptions) option.hidden = !tuned;
  const selectedChannels = inputChannel.value === anyChannel.id ? "Any input channel."
    : banks === 1 ? `Input channel ${inputChannel.value}.` : `${banks} channels from base channel ${inputChannel.value}.`;
  const approximation = inputMap?.id === "closest" ? "Standard MIDI note pitches snap to the nearest organ key in cents, including the lowest or highest key for notes outside the range." : "";
  const inputDescription = `${inputMap?.name ?? "Legacy mapping"}: ${selectedChannels} ${approximation} MIDI files use this same mapping. MuseScore files use their own playback selector in the score panel. Live input plays browser audio without MIDI echo.`;
  const tuning = voiceRouting.value === "single"
    ? "Single-channel output is monophonic."
    : "Polyphonic output assigns each held note its own channel, skipping channel 10.";
  const warnings = [...new Set([...(inputMap?.warnings ?? []), ...(tuned ? [] : outputMap?.warnings ?? [])])];
  midiMapping.textContent = `${inputDescription} ${tuned ? `${tuning} Match the receiving instrument’s bend range.` : "Hover or focus a key for its input and output addresses."} ${warnings.join(" ")}`;
  outputChannel.labels[0].firstChild.textContent = tuned && voiceRouting.value === "single"
    ? "Output channel"
    : "Output base channel";
}

function updateOutput() {
  const device = outputDevice.value;
  const baseChannel = Number(outputChannel.value);
  scorePanel?.pause();
  releaseLocalNotes();
  activePointers.clear();
  clearOutputs();
  rebuildMappings();
  showMidiWarning();
  midi.setOutput(device, baseChannel);
  tunedMidi.configure({
    baseChannel,
    bendRange: Number(bendRange.value),
    singleChannel: voiceRouting.value === "single",
  });
  refreshMidiMapping();
  refreshKeyAddresses();
  scorePanel?.refreshExport();
}
for (const control of [outputDevice, outputChannel, outputFormat, voiceRouting, bendRange]) {
  control.addEventListener("change", updateOutput);
}

function play(source, key, velocity = 100) {
  if (localSources.get(source) === key) return;
  stop(source);
  if (!key) return;
  const count = localCounts.get(key) ?? 0;
  localSources.set(source, key);
  localCounts.set(key, count + 1);
  refreshKey(key);
  showKey(key);
  if (count === 0) {
    sine.press(key.id, 440 * 2 ** ((pitchFor(key) - 69) / 12), velocity);
    sendOutput(`local:${key.id}`, key, pitchFor(key), velocity);
  }
}

function stop(source) {
  const key = localSources.get(source);
  if (!key) return;
  localSources.delete(source);
  const count = localCounts.get(key) - 1;
  if (count > 0) {
    localCounts.set(key, count);
  } else {
    localCounts.delete(key);
    sine.release(key.id);
    releaseOutput(`local:${key.id}`);
  }
  refreshKey(key);
}

function releaseLocalNotes() {
  for (const source of localSources.keys()) stop(source);
}

function clearInputHighlights() {
  for (const [id, entry] of inboundNotes) {
    sine.release(id);
    setHighlights(id, entry.keys, false);
  }
  inboundNotes.clear();
}

function releaseAllNotes() {
  scorePanel?.stop();
  releaseLocalNotes();
  activePointers.clear();
  sine.panic();
  clearOutputs();
  midi.panic();
  clearInputHighlights();
  showMidiWarning();
}
document.querySelector("#release-all").addEventListener("click", releaseAllNotes);

window.addEventListener("blur", releaseLocalNotes);
window.addEventListener("pagehide", releaseLocalNotes);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) releaseLocalNotes();
});

function openPanel(open, restoreFocus = false) {
  panel.hidden = !open;
  midiButton.setAttribute("aria-expanded", String(open));
  if (restoreFocus) midiButton.focus();
}
midiButton.addEventListener("click", () => openPanel(panel.hidden));
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!panel.hidden) openPanel(false, true);
  else if (app.classList.contains("is-fullscreen")) exitFullscreen();
});
document.addEventListener("pointerdown", (event) => {
  if (!panel.hidden && !panel.contains(event.target) && !midiButton.contains(event.target)) openPanel(false);
}, true);

function setFullscreenView(active) {
  app.classList.toggle("is-fullscreen", active);
  fullscreenLabel.textContent = active ? "Exit fullscreen" : "Fullscreen";
  fullscreen.setAttribute("aria-pressed", String(active));
}

async function exitFullscreen() {
  setFullscreenView(false);
  if (document.fullscreenElement) await document.exitFullscreen();
}

fullscreen.setAttribute("aria-pressed", "false");
fullscreen.addEventListener("click", async () => {
  if (app.classList.contains("is-fullscreen")) {
    await exitFullscreen();
    return;
  }
  openPanel(false);
  setFullscreenView(true);
  if (!document.fullscreenEnabled) return;
  try {
    await document.documentElement.requestFullscreen();
  } catch {
    // Embedded previews and some mobile browsers only support the in-page view.
  }
});
document.addEventListener("fullscreenchange", () => setFullscreenView(Boolean(document.fullscreenElement)));

function buttonLabel(label) {
  const wrapper = document.createElement("span");
  const match = label.match(/^(.+?)([⁺⁻][¹²])$/);
  if (!match || !match[2]) {
    wrapper.textContent = label;
    return wrapper;
  }
  const suffix = document.createElement("small");
  wrapper.textContent = match[1];
  suffix.textContent = match[2];
  wrapper.append(suffix);
  return wrapper;
}

function drawKeyboard() {
  const { keys, width, height } = layout;
  keysById.clear();
  buttons.clear();
  const fragment = document.createDocumentFragment();
  for (const key of keys) {
    keysById.set(key.id, key);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "key";
    button.dataset.key = key.id;
    button.dataset.shape = key.shape;
    button.dataset.kind = key.kind;
    if (key.finish) button.dataset.finish = key.finish;
    button.dataset.midiNote = key.midiNote;
    button.dataset.channelOffset = channelOffset(key);
    button.setAttribute("aria-label", key.label);
    button.setAttribute("aria-pressed", "false");
    button.tabIndex = buttons.size === 0 ? 0 : -1;
    button.append(buttonLabel(key.label));
    button.style.left = `${100 * key.x / width}%`;
    button.style.top = `${100 * key.y / height}%`;
    button.style.width = `${100 * key.width / width}%`;
    button.style.height = `${100 * key.height / height}%`;
    if (key.shape === "polygon") {
      const points = key.points.map(([x, y]) =>
        `${100 * (x - key.x) / key.width}% ${100 * (y - key.y) / key.height}%`);
      button.style.clipPath = `polygon(${points.join(", ")})`;
    }
    buttons.set(key, button);
    fragment.append(button);
  }
  keyboard.dataset.layout = layout.id;
  keyboard.replaceChildren(fragment);
  renderArtwork(keyboard, layout);
}

function setLayout(id, updateUrl = false) {
  const selected = layouts.get(id) ?? stammLayout;
  if (layout === selected) return;
  releaseAllNotes();
  layout = selected;
  const imported = layout.id === importedLayoutId;
  layoutSelect.value = layout.id;
  stage.setAttribute("aria-label", layout.name);
  instrumentName.textContent = imported ? layout.name : organName;
  keyLegend.hidden = imported;
  rebuildMappings();
  sourceLink.hidden = imported;
  if (imported) {
    sourceLink.removeAttribute("href");
  } else {
    sourceLink.href = layout.sourceUrl;
    sourceLink.textContent = layout.sourceLabel ?? "Vogel’s drawing";
  }
  showKey(null);
  drawKeyboard();
  updateInput();
  refreshKeyAddresses();
  refreshMidiMapping();
  fitKeyboard();
  scorePanel?.refresh();

  if (updateUrl && !imported) {
    const url = new URL(window.location.href);
    if (layout === stammLayout) url.searchParams.delete("layout");
    else url.searchParams.set("layout", layout.id);
    history.replaceState(history.state, "", url);
  }
}

function fitKeyboard() {
  if (!layout) return;
  const { width, height } = layout;
  const style = getComputedStyle(stage);
  const availableHeight = stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const scale = Math.max(0, Math.min(stage.clientWidth / width, availableHeight / height));
  keyboard.style.width = `${width * scale}px`;
  keyboard.style.height = `${height * scale}px`;
  for (const [key, button] of buttons) {
    const isCircle = key.shape === "circle";
    const availableWidth = key.width * scale * (isCircle ? 0.83 : 0.9);
    const letters = key.label.replace(/[⁺⁻][¹²]$/, "");
    const textWidth = letters.length * 0.62 + (letters === key.label ? 0 : 0.95);
    const targetSize = scale * (isCircle ? 22 : 32);
    button.style.fontSize = `${Math.max(5.5, Math.min(20, targetSize, availableWidth / textWidth))}px`;
  }
}

function keyAt(element) {
  return keysById.get(element?.closest(".key")?.dataset.key);
}

const activePointers = new Set();
keyboard.addEventListener("pointerdown", (event) => {
  const key = keyAt(event.target);
  if (!key || event.button !== 0) return;
  event.preventDefault();
  activePointers.add(event.pointerId);
  keyboard.setPointerCapture(event.pointerId);
  play(`pointer:${event.pointerId}`, key);
});
keyboard.addEventListener("pointermove", (event) => {
  if (!activePointers.has(event.pointerId)) return;
  play(`pointer:${event.pointerId}`, keyAt(document.elementFromPoint(event.clientX, event.clientY)));
});
function endPointer(event) {
  if (event.type === "pointerup" && event.pointerType !== "mouse" && activePointers.has(event.pointerId)) {
    sine.unlock();
  }
  activePointers.delete(event.pointerId);
  stop(`pointer:${event.pointerId}`);
}
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) keyboard.addEventListener(type, endPointer);
keyboard.addEventListener("contextmenu", (event) => event.preventDefault());
keyboard.addEventListener("pointerover", (event) => {
  if (event.pointerType === "mouse") showKey(keyAt(event.target));
});
keyboard.addEventListener("pointerleave", () => showKey(null));
keyboard.addEventListener("focusin", (event) => showKey(keyAt(event.target)));
keyboard.addEventListener("focusout", () => {
  stop("keyboard");
  showKey(null);
});

const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
function nearestKey(key, [horizontal, vertical]) {
  let nearest = key;
  let distance = Infinity;
  const x = key.x + key.width / 2;
  const y = key.y + key.height / 2;
  for (const candidate of layout.keys) {
    const dx = candidate.x + candidate.width / 2 - x;
    const dy = candidate.y + candidate.height / 2 - y;
    const along = dx * horizontal + dy * vertical;
    if (along <= 0) continue;
    const across = Math.abs(dx * vertical + dy * horizontal);
    const score = Math.hypot(along, 2 * across);
    if (score >= distance) continue;
    distance = score;
    nearest = candidate;
  }
  return nearest;
}

keyboard.addEventListener("keydown", (event) => {
  const key = keyAt(event.target);
  if (!key) return;
  const direction = directions[event.key];
  if (direction) {
    event.preventDefault();
    const next = buttons.get(nearestKey(key, direction));
    event.target.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  } else if (event.key === " " || event.key === "Enter") {
    event.preventDefault();
    if (!event.repeat) play("keyboard", key);
  }
});
keyboard.addEventListener("keyup", (event) => {
  if (event.key !== " " && event.key !== "Enter") return;
  event.preventDefault();
  stop("keyboard");
});

const controllerDialog = document.querySelector("#controller-dialog");
const controllerFile = document.querySelector("#controller-file");
const controllerUrl = document.querySelector("#controller-url");
const controllerArtworkUrl = document.querySelector("#controller-artwork-url");
const controllerStatus = document.querySelector("#controller-status");
const openControllerOption = layoutSelect.querySelector('[value="open-controller"]');
let importRequest = null;

function installImportedController(definition) {
  const previous = layouts.get(importedLayoutId);
  layouts.set(importedLayoutId, { ...definition, id: importedLayoutId });
  const option = new Option(definition.name, importedLayoutId);
  const previousOption = layoutSelect.querySelector(`[value="${importedLayoutId}"]`);
  if (previousOption) previousOption.replaceWith(option);
  else layoutSelect.add(option, openControllerOption);
  setLayout(importedLayoutId);
  if (previous?.artworkUrl) URL.revokeObjectURL(previous.artworkUrl);
}

async function importController(read) {
  importRequest?.abort();
  const request = new AbortController();
  importRequest = request;
  controllerStatus.textContent = "Opening controller…";
  try {
    const definition = await read(request.signal);
    if (importRequest !== request || !controllerDialog.open) {
      if (definition.artworkUrl) URL.revokeObjectURL(definition.artworkUrl);
      return;
    }
    installImportedController(definition);
    controllerDialog.close();
  } catch (error) {
    if (importRequest === request && controllerDialog.open) controllerStatus.textContent = error.message;
  } finally {
    if (importRequest === request) importRequest = null;
  }
}

function openControllerLink() {
  const source = controllerUrl.value.trim();
  const artwork = controllerArtworkUrl?.value.trim() || undefined;
  return importController((signal) => readControllerUrl(source, signal, artwork));
}

layoutSelect.addEventListener("change", () => {
  if (layoutSelect.value === openControllerOption?.value) {
    layoutSelect.value = layout.id;
    openPanel(false);
    controllerDialog.showModal();
  } else {
    setLayout(layoutSelect.value, true);
  }
});
controllerFile?.addEventListener("change", () => {
  const files = Array.from(controllerFile.files);
  controllerFile.value = "";
  if (!files.length) return;
  const jsonFiles = files.filter((file) => /\.json$/i.test(file.name) || file.type === "application/json");
  if (jsonFiles.length !== 1 || files.length > 2) {
    importRequest?.abort();
    importRequest = null;
    controllerStatus.textContent = "Select one JSON file and its image if the layout uses artwork.";
    return;
  }
  const [file] = jsonFiles;
  const imageFile = files.find((candidate) => candidate !== file);
  importController((signal) => readControllerFile(file, imageFile, signal));
});
document.querySelector("#controller-link")?.addEventListener("submit", (event) => {
  event.preventDefault();
  openControllerLink();
});
document.querySelector("#controller-close")?.addEventListener("click", () => controllerDialog.close());
controllerDialog?.addEventListener("close", () => {
  importRequest?.abort();
  importRequest = null;
  controllerUrl.value = "";
  if (controllerArtworkUrl) controllerArtworkUrl.value = "";
  controllerStatus.textContent = "";
});

scorePanel = new ScorePanel({
  sine,
  getLayout: () => layout,
  getMidiInput: () => ({ mapping: inputMap, inputChannel: inputChannel.value }),
  getMidiOutput: () => ({ mapping: outputMap, format: outputFormat.value, baseChannel: Number(outputChannel.value) }),
  onOutputSettings: () => {
    openPanel(true);
    outputFormat.focus();
  },
  onHighlight: setHighlights,
  onMidiOn: (id, note, keys, nearestKey) => {
    if (!outputConnected) showMidiWarning("Choose a MIDI output device to send score notes.");
    else sendOutput(id, nearestKey ?? keys[0], note.pitch, note.velocity);
  },
  onMidiOff: releaseOutput,
  onReferenceChange: () => {
    releaseLocalNotes();
    clearInputHighlights();
    rebuildMappings();
    updateInput();
    refreshMidiMapping();
    refreshKeyAddresses();
  },
});

const startupParams = new URLSearchParams(location.search);
setLayout(startupParams.get("layout"));
new ResizeObserver(fitKeyboard).observe(stage);
const linkedController = startupParams.get("controller");
const controllerSnapshot = new URLSearchParams(location.hash.slice(1)).get("controller");
if (controllerDialog && (linkedController || controllerSnapshot)) {
  controllerUrl.value = linkedController ?? "";
  const artwork = startupParams.get("artwork")?.trim() || undefined;
  if (controllerArtworkUrl) controllerArtworkUrl.value = artwork ?? "";
  controllerDialog.showModal();
  if (controllerSnapshot) {
    importController((signal) => readControllerSnapshot(controllerSnapshot, artwork, signal));
  } else {
    openControllerLink();
  }
}
