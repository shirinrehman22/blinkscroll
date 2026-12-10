# BlinkScroll

BlinkScroll is a privacy-conscious browser-based reading prototype for the SI 535 final project. It lets a reader move through a chapter using deliberate eye movements or a pinch-and-drag hand gesture detected by a webcam. The reading view is the main experience; an optional Feasibility Lab exposes gaze measurements and timed trials.

**Public deployment:** https://shirinrehman22.github.io/blinkscroll/ (available after the first successful deployment).

## Features

- **Eye Scrolling:** Personalized multi-phase gaze calibration, discrete scrolling after a held up/down gesture, cooldown and neutral re-arming, a manual hands-free toggle, and an optional triple-blink toggle. Looking up moves the visible text down; looking down moves it up.
- **Pinch & Drag:** Pinch thumb and index finger to engage, move the hand vertically to drag the visible text in the same direction, and release to stop. It does not require eye calibration.
- **Reader:** Locally bundled excerpt from *Alice's Adventures in Wonderland*, Chapter I — Down the Rabbit-Hole, by Lewis Carroll; scroll progress, optional webcam preview, concise Help, adjustable settings, and optional diagnostics.
- **Feasibility Lab:** Timed upward, downward, and normal-reading trials with frame measurements, phase statistics, signal graphs, session history, and CSV download.
- **Optional reading-session recording:** Captures eye signals and recognition/scroll events in tab memory for up to 10 minutes, with explicit CSV download and deletion.

## Requirements

- Node.js **20.19.x** or **22.13+** (Node 22.13+ is a straightforward choice), and npm. These satisfy the engine requirements of the locked Vite and ESLint versions. This project was checked with Node 22.14.0 and npm 10.9.2.
- A webcam and a current desktop Chrome browser for the intended MacBook experience. Other browsers and cameras have not been physically validated.
- Internet access when installing npm packages and when starting eye or hand tracking: MediaPipe loads its WASM runtime from jsDelivr and its face/hand model files from Google storage. Reading the bundled chapter does not require an external content service.
- A secure browser context for webcam access: use Vite's `localhost` address for local development, or HTTPS if hosting elsewhere. Allow camera permission when Chrome asks. The app requests video only, not microphone audio.

## Install and run locally

From the project root, with the included `package-lock.json` present:

```sh
npm ci
npm run dev
```

Open the **Local** URL printed by Vite (normally `http://localhost:5173/`) in Chrome. If the port is occupied, use the actual URL Vite prints. No `.env` file, account, API key, or backend server is required. If camera permission was previously denied, change the site's camera permission in Chrome, then reload the page.

For a production build and a local preview:

```sh
npm run build
npm run preview
```

The build output is `dist/`. Production builds and `npm run preview` use the `/blinkscroll/` base path; `npm run dev` keeps the usual root URL. Serve the built app on HTTPS or localhost if camera access is needed. Keep the `reading/` asset from `dist/` when deploying; the reader reports an error and offers Retry if the chapter file is unavailable. The chapter is bundled locally and is **not downloaded from Project Gutenberg at runtime**.

## Deploy to GitHub Pages

The workflow at [`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml) runs on pushes to `main` in the public repository. It is guarded to deploy only from `shirinrehman22/blinkscroll`. It installs the locked dependencies, runs tests and lint, builds the app, and publishes `dist/` using GitHub's official Pages Actions. In the public repository's **Settings → Pages**, set **Build and deployment → Source** to **GitHub Actions**. After a successful run, open https://shirinrehman22.github.io/blinkscroll/.

Keep the classroom repository as `origin`. To add the personal repository separately and publish a reviewed local commit, run:

```sh
git remote add public https://github.com/shirinrehman22/blinkscroll.git
git add vite.config.js index.html package.json README.md src/readingText.test.js .github/workflows/deploy.yml
git commit -m "Prepare GitHub Pages deployment"
git push public main
```

`git push public main` does not change the `main` branch's existing upstream or push to the classroom `origin`; do not use `--force`. If the public repository already has commits, integrate them before pushing instead of forcing an overwrite.

## Reading text and source credit

The reader contains an excerpt from Chapter I, “Down the Rabbit-Hole,” of Lewis Carroll's *Alice's Adventures in Wonderland*. [Project Gutenberg eBook #11](https://www.gutenberg.org/ebooks/11) provides the complete work. Project Gutenberg lists this work as **public domain in the United States**; users outside the US should check their local copyright rules. The bundled excerpt is stored in [public/reading/alice-in-wonderland.txt](./public/reading/alice-in-wonderland.txt) and preserves its blank-line paragraph boundaries.

## Use the reader

1. Select **Eye Scrolling** or **Pinch & Drag** beside the reading pane. The **Help** button reopens brief instructions if they have been dismissed.
2. Select **Start Camera** and allow webcam access. Wait for the face/hand detection status. Model loading may take longer on the first attempt.
3. For **Eye Scrolling**, select **Calibrate eyes** and follow the full-screen center → up → down → center cues. If the measured signals overlap or too few frames are detected, retry in steady lighting. Then select **Enable hands-free scrolling**. Hold a deliberate gaze until it registers and return to neutral before the next gesture. The chapter starts at the top, so look down to advance before testing movement back toward the top. Use **Pause hands-free scrolling** to stop; triple blinking can also toggle it when enabled in Settings.
4. For **Pinch & Drag**, hold one hand in frame, pinch thumb and index finger, and move the pinched hand up or down. Release the pinch to stop and pinch again to reposition. No calibration or hands-free toggle is needed.
5. Use **Settings** for scroll distance, gaze sensitivity/hold/cooldown, hand sensitivity, triple-blink option, and diagnostics. Use **Show preview** only if you want to see the webcam feed. Select **Stop Camera** to release the webcam; eye calibration is cleared when the camera stops. Mouse, trackpad, and keyboard scrolling remain available.

Switching between interaction modes resets the active gesture and activates only the relevant MediaPipe tracker. The Feasibility Lab uses the face tracker; returning to Reading restores the selected interaction mode.

## Feasibility Lab and recordings

Select **Feasibility Lab**, start tracking, choose Upward gaze, Downward gaze, or Normal reading, then start a repetition. The lab runs its preparation countdown and phases automatically. Completed repetitions show graphs and phase statistics and can be downloaded as CSV. Lab sessions remain in browser memory until refresh or **Clear Session History**.

In Eye Scrolling, expand **Reading session** after calibration to start an optional diagnostic recording. Stop it and select **Download CSV** for a local file. Reading recordings remain in tab memory until deleted or refreshed, and stop automatically after 10 minutes, on camera stop, or on leaving Reading. Downloads contain numeric signals and events, not images or video.

## Privacy and data handling

Webcam frames are processed by MediaPipe in the browser. The application code does not upload frames, facial images, hand landmarks, or recorded measurements to a server; it has no account, analytics, or cloud inference integration. The browser *does* request the runtime/model assets from the external hosts above, so this is not a fully offline application and those asset hosts receive ordinary network requests. Non-sensitive settings and the Help-dismissed flag are stored in browser `localStorage`; calibration, lab sessions, and reading recordings stay in memory until refresh. CSV files are written only when you select Download. Stopping the camera stops its media tracks.

## Validation commands

Run the same checks used by the deployment workflow:

```sh
npm test
npm run lint
npm run build
```

Automated tests cover control logic and text parsing; they cannot establish real-world eye/hand recognition reliability. A final demonstration should include manual webcam testing in the target browser and lighting.

## Known limitations

- Calibration thresholds and triple-blink timing are experimental. Detection varies with lighting, head position, camera angle, glasses, and frame rate; subtle gestures or ordinary reading can be misclassified.
- Eye gestures produce discrete scroll steps and require a return to neutral. At the top or bottom of the chapter, a scroll request in the blocked direction cannot move the pane.
- The Chapter I excerpt is currently a fixed local asset; there is no book picker or offline model bundle. The reader joins wrapped lines within each original blank-line-delimited paragraph for display.
- Only Chrome on the intended MacBook/webcam workflow has been the focus of manual usability testing. An HTTPS deployment and other browser/device combinations still need validation.
