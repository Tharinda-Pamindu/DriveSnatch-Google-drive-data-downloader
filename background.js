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

    if (message.type === "startMany") {
        startMany(message.items).then(() => sendResponse({ success: true }));
        return true;
    }

    if (message.type === "cancelDownload") {
        cancelDownload(message.id).then(() => sendResponse({ success: true }));
        return true;
    }

    if (message.type === "showDownload") {
        ready.then(() => {
            const d = downloads[message.id];
            if (d && d.chromeId !== null) chrome.downloads.show(d.chromeId);
            sendResponse({ success: true });
        });
        return true;
    }

    if (message.type === "getDownloads") {
        ready.then(() => sendResponse({ downloads: publicDownloads() }));
        return true;
    }

    if (message.type === "clearFinished") {
        clearFinished().then((removed) => sendResponse({ removed }));
        return true;
    }

    if (message.type === "dl_progress") {
        handleOffscreenProgress(message);
    }
});

// ── Parallel download manager ──────────────────────────────────────────────
//
// Downloads run in the offscreen document, so they keep going whatever tab is
// active and whether or not the popup is open. Chrome can still stop this
// service worker while it is idle, so download state is kept in
// chrome.storage.session and rebuilt from the offscreen document when needed.

const OFFSCREEN_URL = "offscreen/offscreen.html";
const DEFAULT_CONNECTIONS = 6;
const DEFAULT_MAX_PARALLEL = 2;
// RUNNING: using the network right now. ACTIVE: not finished (running or waiting in the queue).
const RUNNING_STATES = new Set(["starting", "downloading", "saving"]);
const ACTIVE_STATES = new Set(["queued", ...RUNNING_STATES]);
// id -> { id, url, filename, title, state, mode, loaded, total, speed, chunks, error, chromeId }
// mode: "parallel" (offscreen pieces) or "single" (plain Chrome download fallback)
const downloads = {};
let creatingOffscreen = null;

const ready = restoreDownloads().then(updateProgressBadge);
ready.then(() => pumpQueue());

chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.maxParallel) pumpQueue();
});

async function offscreenExists() {
    const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
    });
    return contexts.length > 0;
}

async function restoreDownloads() {
    try {
        const { downloads: saved } = await chrome.storage.session.get(["downloads"]);
        if (saved) Object.assign(downloads, saved);
    } catch (e) {}

    const running = Object.values(downloads).filter(d => d.state === "starting" || d.state === "downloading");
    if (running.length === 0) return;

    // Ask the offscreen document which of these are still alive.
    let jobs = [];
    try {
        if (await offscreenExists()) {
            const res = await chrome.runtime.sendMessage({ target: "offscreen", type: "status" });
            jobs = (res && res.jobs) || [];
        }
    } catch (e) {}

    for (const d of running) {
        const job = jobs.find(j => j.id === d.id);
        if (!job) {
            Object.assign(d, { state: "error", error: "INTERRUPTED", speed: 0 });
        } else if (job.blobUrl) {
            // Finished while this worker was stopped: save it now.
            setTimeout(() => handleOffscreenProgress({ id: d.id, state: "assembled", blobUrl: job.blobUrl, total: d.total }));
        }
    }
    persistDownloads(true);
}

let persistTimer = null;
function persistDownloads(now = false) {
    clearTimeout(persistTimer);
    const write = () => chrome.storage.session.set({ downloads }).catch(() => {});
    if (now) write();
    else persistTimer = setTimeout(write, 500);
}

function publicDownload(d) {
    const { url, chromeId, ...rest } = d;
    return rest;
}

function publicDownloads() {
    const out = {};
    for (const id in downloads) out[id] = publicDownload(downloads[id]);
    return out;
}

function broadcastDownload(id) {
    chrome.runtime.sendMessage({ type: "download_update", download: publicDownload(downloads[id]) }).catch(() => {});
}

function updateDownload(id, patch) {
    const d = downloads[id];
    if (!d) return;
    const stateChanged = patch.state && patch.state !== d.state;
    const freedSlot = stateChanged && RUNNING_STATES.has(d.state) && !RUNNING_STATES.has(patch.state);
    Object.assign(d, patch);
    broadcastDownload(id);
    persistDownloads(stateChanged);
    updateProgressBadge();
    if (freedSlot) pumpQueue(); // a download finished, failed or was cancelled: start the next one
}

// Overall progress on the extension icon, visible from any tab.
// (Drive tabs show their own captured-video count instead.)
let lastBadge = null;
function updateProgressBadge() {
    const all = Object.values(downloads);
    const running = all.filter(d => RUNNING_STATES.has(d.state));
    let text = "";
    if (running.length > 0) {
        const total = running.reduce((sum, d) => sum + (d.total || 0), 0);
        const loaded = running.reduce((sum, d) => sum + (d.loaded || 0), 0);
        text = total > 0 ? `${Math.floor((loaded / total) * 100)}%` : "…";
    } else if (all.some(d => d.state === "queued")) {
        text = "…";
    }
    if (text === lastBadge) return;
    lastBadge = text;
    chrome.action.setBadgeText({ text });
    if (text) {
        chrome.action.setBadgeBackgroundColor({ color: "#ff6b9e" });
        chrome.action.setBadgeTextColor({ color: "#000000" });
    }
}

async function ensureOffscreen() {
    if (await offscreenExists()) return;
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

// ── Queue ──
// Every download joins the queue first. pumpQueue() starts the oldest waiting
// ones until "Downloads at once" are running; when one ends, the next starts.

let queueSeq = 0;

async function startDownload(message) {
    await ready;
    const id = message.id;
    const previous = downloads[id];
    if (previous && ACTIVE_STATES.has(previous.state)) return;

    // A retry from the popup may come without the link: reuse the stored one.
    const url = message.url || previous?.url;
    const filename = message.filename || previous?.filename;
    const title = message.title || previous?.title || filename;
    if (!url || !filename) return;

    downloads[id] = {
        id, url, filename, title,
        state: "queued", mode: "parallel", queuedAt: Date.now() + (queueSeq++) / 1000,
        loaded: 0, total: 0, speed: 0, chunks: "", error: null, chromeId: null
    };
    broadcastDownload(id);
    persistDownloads(true);
    updateProgressBadge();
    await pumpQueue();
}

async function startMany(items) {
    for (const item of items || []) await startDownload(item);
}

async function pumpQueue() {
    await ready;
    const { maxParallel } = await chrome.storage.local.get(["maxParallel"]);
    const limit = Number(maxParallel) || DEFAULT_MAX_PARALLEL;

    // Everything below runs without awaiting, so two pumps can't start the same download.
    const all = Object.values(downloads);
    let running = all.filter(d => RUNNING_STATES.has(d.state)).length;
    const waiting = all.filter(d => d.state === "queued").sort((a, b) => a.queuedAt - b.queuedAt);
    for (const d of waiting) {
        if (running >= limit) break;
        running++;
        launchDownload(d.id);
    }
}

async function launchDownload(id) {
    updateDownload(id, { state: "starting" }); // synchronous: claims the slot
    const d = downloads[id];
    const { connections } = await chrome.storage.local.get(["connections"]);

    try {
        await ensureOffscreen();
        await chrome.runtime.sendMessage({
            target: "offscreen",
            type: "start",
            id, url: d.url, filename: d.filename, title: d.title,
            connections: Number(connections) || DEFAULT_CONNECTIONS
        });
    } catch (e) {
        // Offscreen document unavailable: use Chrome's normal single-connection download.
        fallbackDownload(id);
    }
}

async function cancelDownload(id) {
    await ready;
    const d = downloads[id];
    if (!d) return;
    if (d.state === "queued") {
        updateDownload(id, { state: "cancelled" });
        return;
    }
    if (d.state === "saving" && d.chromeId !== null) {
        chrome.downloads.cancel(d.chromeId);
        return;
    }
    chrome.runtime.sendMessage({ target: "offscreen", type: "cancel", id }).catch(() => {
        // Nothing is running it any more.
        updateDownload(id, { state: "cancelled", speed: 0 });
    });
}

async function clearFinished() {
    await ready;
    const removed = [];
    for (const id in downloads) {
        if (!ACTIVE_STATES.has(downloads[id].state)) {
            delete downloads[id];
            removed.push(id);
        }
    }
    persistDownloads(true);
    return removed;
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
            persistDownloads(true);
        }
        closeOffscreenIfIdle();
    });
}

async function handleOffscreenProgress(msg) {
    await ready;
    const id = msg.id;
    let d = downloads[id];

    // State was lost (service worker restarted): rebuild it from the report.
    if (!d) {
        if (!msg.url || !msg.filename) return;
        d = downloads[id] = {
            id, url: msg.url, filename: msg.filename, title: msg.title || msg.filename,
            state: "downloading", mode: "parallel",
            loaded: 0, total: 0, speed: 0, chunks: "", error: null, chromeId: null
        };
    }
    if (d.state === "saving" || d.state === "done") {
        if (msg.state !== "assembled" || d.chromeId !== null) return; // already handled
    }

    switch (msg.state) {
        case "downloading":
            updateDownload(id, {
                state: "downloading", loaded: msg.loaded, total: msg.total,
                speed: msg.speed, chunks: msg.chunks || d.chunks
            });
            break;

        case "assembled":
            updateDownload(id, {
                state: "saving", loaded: msg.total || d.total, total: msg.total || d.total,
                speed: 0, chunks: (d.chunks || "").replace(/[01]/g, "2")
            });
            saveFile(msg.blobUrl, d.filename, (chromeId, err) => {
                if (err || chromeId === undefined) {
                    updateDownload(id, { state: "error", error: err?.message || "Save failed" });
                    revokeBlob(id);
                } else {
                    d.chromeId = chromeId;
                    persistDownloads(true);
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

chrome.downloads.onChanged.addListener(async (delta) => {
    if (!delta.state) return;
    await ready;
    const id = Object.keys(downloads).find(key => downloads[key].chromeId === delta.id);
    if (!id) return;

    if (delta.state.current === "complete") {
        chrome.downloads.search({ id: delta.id }, (items) => {
            const size = items && items[0] ? items[0].fileSize : 0;
            updateDownload(id, { state: "done", speed: 0, total: size || downloads[id].total });
            revokeBlob(id);
        });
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
            chrome.action.setBadgeBackgroundColor({ color: "#ffffff", tabId: tabId });
            chrome.action.setBadgeTextColor({ color: "#000000", tabId: tabId });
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
        chrome.action.setBadgeBackgroundColor({ color: "#ffd23f", tabId: tabId });
        chrome.action.setBadgeTextColor({ color: "#000000", tabId: tabId });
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
