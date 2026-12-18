let capturedRequests = {};
let extensionEnabled = false;
const pendingTabs = new Set();

chrome.storage.local.get(['extensionEnabled'], (result) => {
    extensionEnabled = result.extensionEnabled || false;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "setEnabled") {
        extensionEnabled = message.enabled;

        if (message.enabled) {
            chrome.tabs.get(message.tabId, (tab) => {
                if (chrome.runtime.lastError || !tab) {
                    sendResponse({ success: false });
                    return;
                }
                if (tab.url && tab.url.includes("drive.google.com")) {
                    startAutoCaptureForTab(message.tabId);
                    pendingTabs.add(message.tabId);
                }
                sendResponse({ success: true });
            });
            return true;
        } else {
            capturedRequests = {};
            pendingTabs.clear();
            chrome.tabs.query({ url: "*://drive.google.com/*" }, (tabs) => {
                tabs.forEach(tab => cleanupTabResources(tab.id));
            });
            sendResponse({ success: true });
        }
        return true;
    }

    if (message.type === "getRequests") {
        sendResponse({ requests: capturedRequests });
    }

    if (message.type === "startDownload") {
        startDownload(message).then(() => sendResponse({ success: true }));
        return true;
    }

    if (message.type === "cancelDownload") {
        cancelDownload(message.id);
        sendResponse({ success: true });
    }

    if (message.type === "showDownload") {
        const d = downloads[message.id];
        if (d && d.chromeId !== null) chrome.downloads.show(d.chromeId);
        sendResponse({ success: true });
    }

    if (message.type === "getDownloads") {
        sendResponse({ downloads: publicDownloads() });
    }

    if (message.type === "dl_progress") {
        handleOffscreenProgress(message);
    }
});

// ── Parallel download manager ──────────────────────────────────────────────

const OFFSCREEN_URL = "offscreen/offscreen.html";
const DEFAULT_CONNECTIONS = 6;
const ACTIVE_STATES = new Set(["starting", "downloading", "saving"]);
// id -> { id, url, filename, state, mode, loaded, total, speed, chunks, error, chromeId }
// mode: "parallel" (offscreen pieces) or "single" (plain Chrome download fallback)
const downloads = {};
let creatingOffscreen = null;

function publicDownloads() {
    const out = {};
    for (const id in downloads) {
        const { url, chromeId, ...rest } = downloads[id];
        out[id] = rest;
    }
    return out;
}

function broadcastDownload(id) {
    const { url, chromeId, ...rest } = downloads[id];
    chrome.runtime.sendMessage({ type: "download_update", download: rest }).catch(() => {});
}

function updateDownload(id, patch) {
    if (!downloads[id]) return;
    Object.assign(downloads[id], patch);
    broadcastDownload(id);
}

async function ensureOffscreen() {
    const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
    });
    if (contexts.length > 0) return;
    if (!creatingOffscreen) {
        creatingOffscreen = chrome.offscreen.createDocument({
            url: OFFSCREEN_URL,
            reasons: ["BLOBS"],
            justification: "Download videos in parallel chunks and join them into one file."
        }).finally(() => { creatingOffscreen = null; });
    }
    await creatingOffscreen;
}

async function closeOffscreenIfIdle() {
    const busy = Object.values(downloads).some(d => ACTIVE_STATES.has(d.state));
    if (busy) return;
    try { await chrome.offscreen.closeDocument(); } catch (e) {}
}

async function startDownload({ id, url, filename }) {
    if (downloads[id] && ACTIVE_STATES.has(downloads[id].state)) return;

    const { connections } = await chrome.storage.local.get(["connections"]);
    downloads[id] = {
        id, url, filename,
        state: "starting", mode: "parallel",
        loaded: 0, total: 0, speed: 0, chunks: "", error: null, chromeId: null
    };
    broadcastDownload(id);

    try {
        await ensureOffscreen();
        await chrome.runtime.sendMessage({
            target: "offscreen",
            type: "start",
            id, url,
            connections: Number(connections) || DEFAULT_CONNECTIONS
        });
    } catch (e) {
        // Offscreen document unavailable: use Chrome's normal single-connection download.
        fallbackDownload(id);
    }
}

function cancelDownload(id) {
    const d = downloads[id];
    if (!d) return;
    if (d.state === "saving" && d.chromeId !== null) {
        chrome.downloads.cancel(d.chromeId);
        return;
    }
    chrome.runtime.sendMessage({ target: "offscreen", type: "cancel", id }).catch(() => {});
}

// Save with the original name; if Chrome rejects that name, retry with a plain ASCII one.
function saveFile(url, filename, callback) {
    chrome.downloads.download({ url, filename }, (chromeId) => {
        const err = chrome.runtime.lastError;
        if (err && /filename/i.test(err.message)) {
            const plain = filename.replace(/\.mp4$/i, "").replace(/[^\w\- ()]+/g, " ").replace(/\s+/g, " ").trim();
            chrome.downloads.download({ url, filename: `${plain || "video"}.mp4` }, (retryId) => {
                callback(retryId, chrome.runtime.lastError);
            });
            return;
        }
        callback(chromeId, err);
    });
}

function fallbackDownload(id) {
    const d = downloads[id];
    updateDownload(id, { state: "saving", mode: "single", chunks: "", speed: 0 });
    saveFile(d.url, d.filename, (chromeId, err) => {
        if (err || chromeId === undefined) {
            updateDownload(id, { state: "error", error: err?.message || "Download failed" });
        } else {
            d.chromeId = chromeId;
        }
        closeOffscreenIfIdle();
    });
}

function handleOffscreenProgress(msg) {
    const id = msg.id;
    const d = downloads[id];
    if (!d) return;

    switch (msg.state) {
        case "downloading":
            updateDownload(id, {
                state: "downloading", loaded: msg.loaded, total: msg.total,
                speed: msg.speed, chunks: msg.chunks || d.chunks
            });
            break;

        case "assembled":
            updateDownload(id, {
                state: "saving", loaded: msg.total, total: msg.total,
                speed: 0, chunks: d.chunks.replace(/[01]/g, "2")
            });
            saveFile(msg.blobUrl, d.filename, (chromeId, err) => {
                if (err || chromeId === undefined) {
                    updateDownload(id, { state: "error", error: err?.message || "Save failed" });
                    revokeBlob(id);
                } else {
                    d.chromeId = chromeId;
                }
            });
            break;

        case "unsupported":
            // Server ignored the Range header or rejected the request: download normally.
            fallbackDownload(id);
            break;

        case "cancelled":
            updateDownload(id, { state: "cancelled", speed: 0 });
            closeOffscreenIfIdle();
            break;

        case "error":
            updateDownload(id, { state: "error", error: msg.error, speed: 0 });
            closeOffscreenIfIdle();
            break;
    }
}

function revokeBlob(id) {
    chrome.runtime.sendMessage({ target: "offscreen", type: "revoke", id })
        .catch(() => {})
        .finally(closeOffscreenIfIdle);
}

chrome.downloads.onChanged.addListener((delta) => {
    if (!delta.state) return;
    const id = Object.keys(downloads).find(key => downloads[key].chromeId === delta.id);
    if (!id) return;

    if (delta.state.current === "complete") {
        chrome.downloads.search({ id: delta.id }, (items) => {
            const size = items && items[0] ? items[0].fileSize : 0;
            updateDownload(id, { state: "done", speed: 0, total: size || downloads[id].total });
        });
        revokeBlob(id);
    } else if (delta.state.current === "interrupted") {
        const cancelled = delta.error && delta.error.current === "USER_CANCELED";
        updateDownload(id, { state: cancelled ? "cancelled" : "error", error: delta.error?.current || null, speed: 0 });
        revokeBlob(id);
    }
});

function cleanupTabResources(tabId) {
    const debuggee = { tabId: tabId };
    chrome.debugger.detach(debuggee, () => {
        if (chrome.runtime.lastError) {}
        Object.keys(capturedRequests).forEach(requestId => {
            if (capturedRequests[requestId].tabId === tabId) {
                delete capturedRequests[requestId];
            }
        });
        chrome.action.setBadgeText({ text: "", tabId: tabId });
    });
    pendingTabs.delete(tabId);
}

function startAutoCaptureForTab(tabId) {
    cleanupTabResources(tabId);
    const debuggee = { tabId: tabId };
    chrome.debugger.attach(debuggee, "1.3", () => {
        if (chrome.runtime.lastError) return;
        chrome.debugger.sendCommand(debuggee, "Network.enable", {}, () => {
            chrome.action.setBadgeText({ text: "0", tabId: tabId });
            chrome.action.setBadgeBackgroundColor({ color: "#555", tabId: tabId });
        });
    });
}

function updateBadgeCount(tabId) {
    let count = 0;
    for (const requestId in capturedRequests) {
        const req = capturedRequests[requestId];
        if (req.tabId === tabId && req.lastItagUrl && req.videoTitle) count++;
    }
    if (count > 0) {
        chrome.action.setBadgeText({ text: count.toString(), tabId: tabId });
        chrome.action.setBadgeBackgroundColor({ color: "#00fff7", tabId: tabId });
    }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "complete" && tab.url && tab.url.startsWith("https://drive.google.com/")) {
        if (extensionEnabled) {
            startAutoCaptureForTab(tabId);
            pendingTabs.delete(tabId);
        }
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    cleanupTabResources(tabId);
});

chrome.debugger.onEvent.addListener((debuggeeId, method, params) => {
    const tabId = debuggeeId.tabId;
    if (!extensionEnabled && !pendingTabs.has(tabId)) return;

    if (method === "Network.requestWillBeSent") {
        if (params.request.url.startsWith("https://workspacevideo-pa.clients6.google.com")) {
            capturedRequests[params.requestId] = {
                url: params.request.url,
                method: params.request.method,
                timestamp: params.timestamp,
                tabId: tabId
            };
        }
    } else if (method === "Network.responseReceived") {
        const requestId = params.requestId;
        if (capturedRequests[requestId]) {
            chrome.debugger.sendCommand(
                { tabId: tabId },
                "Network.getResponseBody",
                { requestId: requestId },
                (result) => {
                    if (chrome.runtime.lastError) return;
                    try {
                        const data = JSON.parse(result.body);
                        let isUpdated = false;

                        if (data.mediaStreamingData?.formatStreamingData?.progressiveTranscodes) {
                            const transcodes = data.mediaStreamingData.formatStreamingData.progressiveTranscodes;
                            capturedRequests[requestId].lastItagUrl = transcodes[transcodes.length - 1]?.url;
                            isUpdated = true;
                        }
                        if (data.mediaMetadata?.title) {
                            capturedRequests[requestId].videoTitle = data.mediaMetadata.title;
                            isUpdated = true;
                        }

                        if (isUpdated && capturedRequests[requestId].lastItagUrl && capturedRequests[requestId].videoTitle) {
                            updateBadgeCount(tabId);
                            chrome.runtime.sendMessage({
                                type: "video_detected",
                                request: capturedRequests[requestId]
                            }).catch(() => {});
                        }
                    } catch (e) {}
                }
            );
        }
    }
});
