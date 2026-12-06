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

Choose **Legacy addresses · selected layout** to keep the existing Vogel or Stamm addresses, or **Layered JI · version 1** for conventional note numbers with channels selecting pitch variants. Incoming notes play browser audio and highlight keys; they are not echoed to MIDI output.

Output is independent: choose legacy addresses, layered addresses, or **Note + pitch bend**. **Download input map (CSV)** exports the selected input addresses and frequencies. Layered v1 merges equal-pitch keys and has one unsupported C variant because that note has seventeen variants but MIDI supplies sixteen channels. The interface reports these positions; legacy addressing retains them all. Layer numbers after the Pythagorean reference layer do not mean a uniform cents shift.

These are VirtualFace mappings. **The physical organ’s hardware map remains unverified.** A receiver using either address-based output must implement the same mapping and tuning. [MIDI setup and mapping details](guide.html#midi)

## Play a MuseScore file

Drop a MuseScore 3 **.mscz** or **.mscx** file onto the page, or choose **Open score**, then press **Play**. Files remain in the browser. Pause, stop, and seek through the imported performance. No score files are bundled with the app.

Playback preserves each note’s stored tuning in cents, including pitches absent from the organ. Matching keys light up, while the score panel identifies unavailable pitches and notes outside the selected layout’s range. The default comparison uses standard C; **Use score’s C** can align the virtual organ’s reference to the imported score without changing the score’s pitches.

**Send matching notes to MIDI** is off by default. When enabled with an output selected, only notes available on the selected organ layout are sent, using the chosen output mapping. Unavailable pitches still sound at their original tuning in browser audio. The first version uses a sine tone and simplifies expressive playback; import warnings explain unsupported features. Standard MIDI files are not accepted as score imports in this version. [Score playback details](guide.html#scores)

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
```

The score argument is optional. `CHROME_PATH` can select an installed Chrome executable. The test uses simulated MIDI devices and checks input/output mappings, exact-frequency playback, unavailable notes, drag-and-drop, transport, and mobile layout. Screenshots are written to the system temporary directory.
