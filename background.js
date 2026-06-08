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
