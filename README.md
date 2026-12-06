# VirtualFace

A browser instrument for exploring microtonal keyboard layouts. [Open VirtualFace](https://muk-labs.github.io/VirtualFace/).

## Play

- Choose **Stamm’s built manual** or **Vogel’s 1968 drawing** from the layout selector. The built manual is the default. [Open the original Vogel view](https://muk-labs.github.io/VirtualFace/?layout=vogel).
- Hold a key with a mouse or touchscreen, or touch several keys for a chord. The **Sine** button mutes or enables the browser’s reference tone.
- Tab to the manual, use the arrow keys to move, and hold Space or Enter to play. **Fullscreen** expands the playing surface.
- Hover over or focus a key to see its frequency and MIDI addresses. The default reference C is MIDI 60 (about 261.63 Hz).

## Guide

Read the [VirtualFace guide](guide.html) for the history of both layouts, tuning, MIDI mappings, score playback, and a worked example.

## MIDI

Choose **Legacy addresses · selected layout** to keep the existing Vogel or Stamm addresses, **Layered JI · version 1** for conventional note numbers with channels selecting pitch variants, or **Closest organ key · approximate** to force conventional MIDI pitches onto the nearest available organ keys. The input mapping and channel controls work for live MIDI and dropped MIDI files; choosing them does not require device permission. Incoming device notes play browser audio and highlight keys; they are not echoed to MIDI output.

Closest-key mapping compares absolute pitches in cents, including the organ reference offset. Notes below or above the available register go to the lowest or highest key, with no octave folding. Exact midpoint ties choose the lower pitch, and equal-pitch keys light together. **Any channel**, selected when switching to this profile, treats every channel as conventional pitches; selecting a specific channel filters the input.

Output is independent: choose legacy addresses, layered addresses, or **Note + pitch bend**. The output format and base channel can also be chosen without device permission for file export. **Download input map (CSV)** exports the selected input addresses and frequencies. Layered v1 merges equal-pitch keys and has one unsupported C variant because that note has seventeen variants but MIDI supplies sixteen channels. The interface reports these positions; legacy addressing retains them all. Layer numbers after the Pythagorean reference layer do not mean a uniform cents shift.

These are VirtualFace mappings. **The physical organ’s hardware map remains unverified.** A receiver using either address-based output must implement the same mapping and tuning. [MIDI setup and mapping details](guide.html#midi)

## Play a MIDI file

Drop a **.mid** or **.midi** file onto the page, or choose **Open file**, then press **Play**. Standard MIDI formats 0 and 1 are supported. Each file note uses the selected input mapping and input channel/base channel, exactly like live MIDI. For an ordinary MIDI sequence, **Closest organ key · approximate** is a useful starting point. Legacy or layered files need the matching profile and base channel.

The player preserves timing, tempo changes, velocity, and sustain. Notes without a selected-profile address are skipped and listed in the mapping report. Changing the input mapping or channel pauses playback and remaps the original file addresses while keeping the playhead position. Closest-key playback reports the resulting pitches and approximation differences. Its nearest-key choices update when the organ reference changes.

Import warnings identify ignored performance data, including pitch bend, tuning SysEx, program changes, and unsupported expression controls. A conventional MIDI file does not establish a just-intonation tuning by itself: the Johnston MIDI used during development has no tuning messages. Use its MuseScore file to preserve the stored microtonal pitches exactly.

## Play a MuseScore file

Drop a MuseScore 3 **.mscz** or **.mscx** file onto the page, or choose **Open file**, then press **Play**. Files remain in the browser. Pause, stop, and seek through the imported performance. No score or MIDI files are bundled with the app.

Use **MuseScore playback** to compare **Original tuning**, the default for each newly opened score, with **Closest organ key**. Original tuning plays each note’s stored pitch, including pitches absent from the organ. Closest organ key chooses the nearest pitch in the selected layout directly from the score’s fractional tuning, without first rounding to a MIDI note. It uses the organ reference offset and clamps notes beyond the register to its lowest or highest key. The MIDI input mapping remains independent and applies only to live MIDI and MIDI files.

To hear the approximation and see its organ keys light, choose **MuseScore playback → Closest organ key**, press **Play**, and keep **Sine** enabled. Choosing closest-key MIDI input and **Any channel** applies to live MIDI and `.mid` files; the **Use closest keys for this score** shortcut switches the MuseScore mode. Browser audio needs no Web MIDI permission or connected device. **Use score’s C** is optional reference alignment, not the playback-mode switch.

Switch modes while playing to hear the comparison at the same position; held notes are released and restarted at the new pitches. Switching while paused keeps playback paused. The report retains the original unavailable pitches and shows each approximation’s original pitch, played organ pitch, and change in cents. Played organ keys light up.

The default comparison uses standard C; **Use score’s C** aligns the virtual organ’s reference to the imported score. This affects organ availability and closest-key playback, while Original tuning and the stored score pitches remain unchanged.

**Send matching notes to MIDI** is off by default. When enabled with an output selected, Original tuning sends only available MuseScore pitches; Closest organ key sends the chosen organ keys, including approximations of unavailable original pitches. Mapped MIDI-file notes can also be sent. All use the independently chosen output mapping and require a valid output address. Playback uses a sine tone and simplifies expressive playback; import warnings explain unsupported features. [File playback details](guide.html#scores)

## Export the closest-key version

With a MuseScore file loaded, choose **Legacy key addresses** or **Layered JI · version 1** and the **Output base channel** in the MIDI panel, then choose **Export closest-key MIDI**. No MIDI connection or device permission is needed. The export always uses the closest keys in the current layout at the current organ reference, even while the playback selector is on Original tuning. It leaves the imported score and playback position unchanged.

The downloaded `.mid` contains key addresses without pitch bend, tuning SysEx, or program changes. The receiving organ must use the selected mapping, base channel, and reference tuning; changing VirtualFace’s reference affects which keys are chosen but does not retune the hardware. Export is disabled for **Note + pitch bend**, or when any chosen key has no address in the selected output mapping. The report lists those keys so an incomplete performance is not silently exported.

The file preserves the imported performance’s timing, velocities, and trailing rest. Overlapping notes that select the same channel and key become one held note until the last release, matching address-based organ playback; the export report gives the merged count. Separate and adjacent attacks remain separate. The format 0 file encodes the performed timeline at a fixed tempo, so audible tempo changes are retained without reproducing the score’s notation tempo map.

## Custom controllers

Choose **Open controller…** in the layout menu to open a local JSON file or a direct HTTPS link. Local files stay in the current browser tab. A single file defines the layout, raw MIDI addresses, and optional tuning. [JSON format](https://muk-labs.github.io/VirtualFace/guide.html#custom-layouts) · [Example JSON](examples/controller.json)

Share a linked layout with the `controller` query parameter and, for a separately linked image, the optional `artwork` parameter. Use a URL-encoded HTTPS link for each file. Public Google Drive image links are supported for artwork. A `#controller=` fragment can carry the layout as gzipped, base64url-encoded JSON.

## Sources and tuning

The guide links to the original drawing, photographs, and technical sources. [The two layouts](https://muk-labs.github.io/VirtualFace/guide.html#layouts) · [Tuning and notation](https://muk-labs.github.io/VirtualFace/guide.html#tuning)

## Run locally

Serve this directory over HTTPS or localhost from a browser that supports [Web MIDI](https://developer.mozilla.org/en-US/docs/Web/API/Web_MIDI_API). The manual and the reference tone work without MIDI permission.

```sh
python3 -m http.server 8000
```

Open <http://localhost:8000/>. No build or installation is required.

## Tests

Run the Node tests from this directory:

```sh
node --experimental-default-type=module --test tests/*.test.mjs
```

Open [the browser importer tests](tests/score-import.test.html) through the local server. To include a local Johnston score served on the same origin, append `?score=` followed by its URL path. The file is optional and is not published with the repository.

For UI integration tests, make Puppeteer available to Node and run:

```sh
VIRTUALFACE_URL=http://localhost:8000/ node tests/browser-smoke.cjs /path/to/johnston.mscz
VIRTUALFACE_URL=http://localhost:8000/ node tests/browser-midi-smoke.cjs /path/to/johnston.mid
VIRTUALFACE_URL=http://localhost:8000/ node tests/browser-score-comparison.cjs /path/to/johnston.mscz
VIRTUALFACE_URL=http://localhost:8000/ node tests/browser-midi-export.cjs /path/to/johnston.mscz
```

The file arguments are optional. `CHROME_PATH` can select an installed Chrome executable. The tests use simulated MIDI devices and check input/output mappings, exact-frequency playback, nearest-key approximation, unavailable notes, drag-and-drop, overlapping-note releases, transport, and mobile layout. The MuseScore comparison tests also check A/B switching while playing, paused, and ended, including playhead continuity, held-note releases, reference and layout changes, and independent MIDI mappings. Export tests check the downloaded MIDI addresses, timing, note releases, absence of pitch bend, and permission-free operation. Screenshots are written to the system temporary directory.
