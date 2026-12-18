# Floopy

Floopy is a clean, neobrutalist Google Chrome extension designed to download view-restricted / view-only video streams from Google Drive. It monitors network requests using the Chrome Debugger API to capture progressive transcode stream links and allows users to download them instantly.

## 🚀 Features
- **Stream Interception:** Automatically attaches the Chrome Debugger to active Google Drive tabs when enabled.
- **Neobrutalist UI:** Thick black outlines, hard offset shadows and flat floppy-disk colors. Downloads show as a sector map that fills in piece by piece.
- **Fast Downloading:** Videos download in parallel 8 MB pieces over several connections (1–16, set in the popup), with a live progress bar, speed and cancel. If the server doesn't allow this, the extension falls back to a normal Chrome download.
- **Multiple Downloads:** Download several videos with one click (**Download all**). Extra videos wait in a queue and start automatically; choose how many run at once (1–4) in the popup.
- **Clean Structure:** No bloated frameworks, built entirely on vanilla JS and CSS.

## 🛠️ Installation 
1. Clone or download this repository to your local system.
2. Open Google Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode** using the toggle switch in the top-right corner.
4. Click on **Load unpacked** and select the directory containing this extension.

## 📖 Usage
1. Open a restricted video on `drive.google.com`.
2. Open the **Floopy** extension popup.
3. Turn **Capture** on. The Drive tab reloads once.
4. Play the video. It shows up in the popup with a download button.
5. Downloads keep running if you switch tabs or close the popup. Progress also shows on the toolbar icon.
