# DriveSnatch

DriveSnatch is a clean, Cyberpunk-themed Google Chrome extension designed to download view-restricted / view-only video streams from Google Drive. It monitors network requests using the Chrome Debugger API to capture progressive transcode stream links and allows users to download them instantly.

## 🚀 Features
- **Stream Interception:** Automatically attaches the Chrome Debugger to active Google Drive tabs when enabled.
- **Neon Cyberpunk UI:** Built with sleek HSL tailored neon colors, responsive CSS layouts, and micro-animations.
- **Fast Downloading:** Videos download in parallel 8 MB pieces over several connections (1–16, set in the popup), with a live progress bar, speed and cancel. If the server doesn't allow this, the extension falls back to a normal Chrome download.
- **Clean Structure:** No bloated frameworks, built entirely on vanilla JS and CSS.

## 🛠️ Installation
1. Clone or download this repository to your local system.
2. Open Google Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode** using the toggle switch in the top-right corner.
4. Click on **Load unpacked** and select the directory containing this extension.

## 📖 Usage
1. Open a restricted video on `drive.google.com`.
2. Open the **DriveSnatch** extension popup.
3. Toggle the **INTERCEPT** switch to `ON`.
4. Reload the page (you can click the refresh button inside the popup).
5. Play the video. The extension will capture the stream and present a download option in the list.
