document.addEventListener("DOMContentLoaded", () => {
    const mainHeader        = document.getElementById('mainHeader');
    const notDriveMessage   = document.getElementById('notDriveMessage');
    const mainContent       = document.getElementById('mainContent');
    const statusMessage     = document.getElementById('statusMessage');
    const statusText        = document.getElementById('statusText');
    const powerToggle       = document.getElementById('powerToggle');
    const reloadBtn         = document.getElementById('reloadBtn');
    const downloadContainer = document.getElementById('downloadContainer');

    let activeTabId = null;

    function updateUI(isEnabled) {
        powerToggle.checked = isEnabled;
        if (isEnabled) {
            reloadBtn.classList.remove('hidden');
            if (downloadContainer.children.length === 0) {
                setStatus(true, "Awaiting capture...");
            }
        } else {
            reloadBtn.classList.add('hidden');
            downloadContainer.innerHTML = '';
            downloadContainer.classList.add('hidden');
            setStatus(true, "Extension disabled.");
        }
    }

    function setStatus(show, text = "") {
        if (show) {
            statusMessage.classList.remove('hidden');
            statusText.textContent = text;
        } else {
            statusMessage.classList.add('hidden');
        }
    }

    function addVideoItem(req) {
        const videoIdMap = req.lastItagUrl.substring(req.lastItagUrl.length - 20).replace(/[^a-zA-Z0-9]/g, '');
        const elemId = `vid-${videoIdMap}`;
        if (document.getElementById(elemId)) return;

        const item = document.createElement("div");
        item.classList.add("video-item");
        item.id = elemId;

        const titleSpan = document.createElement("span");
        titleSpan.classList.add("video-title");
        titleSpan.textContent = req.videoTitle;
        titleSpan.title = req.videoTitle;

        const btn = document.createElement("button");
        btn.classList.add("download-btn");
        btn.title = "Download Video";
        btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;

        btn.addEventListener("click", () => {
            const safeName = req.videoTitle.replace(/[^a-z0-9]/gi, '_').toLowerCase();
            chrome.downloads.download({ url: req.lastItagUrl, filename: `${safeName}.mp4` }, () => {
                if (chrome.runtime.lastError) setStatus(true, "Download failed.");
            });
        });

        item.appendChild(titleSpan);
        item.appendChild(btn);
        downloadContainer.appendChild(item);
        downloadContainer.classList.remove('hidden');
        setStatus(false);
    }

    function handleStateChange(e) {
        const newState = e.target.checked;
        chrome.storage.local.set({ extensionEnabled: newState }, () => {
            updateUI(newState);
            if (activeTabId) {
                chrome.runtime.sendMessage({ type: "setEnabled", enabled: newState, tabId: activeTabId }, (response) => {
                    if (newState && response && response.success) {
                        chrome.tabs.reload(activeTabId);
                    }
                });
            }
        });
    }

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs[0];
        if (!tab || !tab.url || !tab.url.startsWith('https://drive.google.com/')) {
            mainHeader.classList.add('hidden');
            mainContent.classList.add('hidden');
            notDriveMessage.classList.remove('hidden');
            return;
        }

        activeTabId = tab.id;

        chrome.storage.local.get(['extensionEnabled'], (result) => {
            const isEnabled = result.extensionEnabled || false;
            updateUI(isEnabled);

            if (isEnabled) {
                chrome.runtime.sendMessage({ type: "getRequests" }, (response) => {
                    if (response && response.requests) {
                        let count = 0;
                        for (const requestId in response.requests) {
                            const req = response.requests[requestId];
                            if (req.tabId === activeTabId && req.lastItagUrl && req.videoTitle) {
                                addVideoItem(req);
                                count++;
                            }
                        }
                        if (count === 0) setStatus(true, "Play a video to capture...");
                    }
                });
            }
        });

        powerToggle.addEventListener('change', handleStateChange);
        reloadBtn.addEventListener('click', () => activeTabId && chrome.tabs.reload(activeTabId));

        chrome.runtime.onMessage.addListener((message) => {
            if (message.type === "video_detected" && message.request && message.request.tabId === activeTabId) {
                addVideoItem(message.request);
            }
        });
    });
});
