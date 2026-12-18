document.addEventListener("DOMContentLoaded", () => {
    const $ = (id) => document.getElementById(id);
    const mainHeader        = $('mainHeader');
    const notDriveMessage   = $('notDriveMessage');
    const mainContent       = $('mainContent');
    const guide             = $('guide');
    const guideOff          = $('guideOff');
    const guideOn           = $('guideOn');
    const powerToggle       = $('powerToggle');
    const toggleState       = $('toggleState');
    const reloadBtn         = $('reloadBtn');
    const downloadContainer = $('downloadContainer');
    const connectionsGroup  = $('connectionsGroup');
    const toggleRow         = $('toggleRow');
    const settings          = $('settings');
    const clearBtn          = $('clearBtn');
    const notDriveSub       = $('notDriveSub');
    const listHead          = $('listHead');
    const summary           = $('summary');
    const downloadAllBtn    = $('downloadAllBtn');
    const parallelGroup     = $('parallelGroup');

    let activeTabId = null;
    let onDrive = false;
    const knownDownloads = {};   // id -> latest download state from the background
    const captured = {};         // id -> captured video request on this tab

    const RUNNING_STATES = new Set(["starting", "downloading", "saving"]);
    const ACTIVE_STATES = new Set(["queued", ...RUNNING_STATES]);

    const DOWNLOAD_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
    const RETRY_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>`;
    const CANCEL_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;

    const ERROR_TEXT = {
        NETWORK_FAILED: "Network connection dropped",
        NETWORK_TIMEOUT: "Network timed out",
        FILE_NO_SPACE: "Disk is full",
        FILE_ACCESS_DENIED: "Can't write to the download folder",
        INTERRUPTED: "Chrome stopped the download"
    };

    function describeError(code) {
        if (/^HTTP 40[13]/.test(code || "") || code === "SERVER_FORBIDDEN" || code === "SERVER_UNAUTHORIZED") {
            return ["The video link has expired", "Reload the Drive tab, then retry"];
        }
        return [ERROR_TEXT[code] || "Download stopped", "Retry to start again"];
    }

    // ── Header / empty state ──────────────────────────────────────────────

    function updateUI(isEnabled) {
        powerToggle.checked = isEnabled;
        toggleState.textContent = isEnabled ? "on" : "off";
        reloadBtn.classList.toggle('hidden', !isEnabled);
        if (!isEnabled) {
            // Forget captured videos, but keep cards for downloads that exist.
            for (const id of Object.keys(captured)) {
                delete captured[id];
                if (!knownDownloads[id]) document.getElementById(id)?.remove();
            }
        }
        updateGuide();
    }

    function updateGuide() {
        const hasItems = downloadContainer.children.length > 0;
        downloadContainer.classList.toggle('hidden', !hasItems);
        guide.classList.toggle('hidden', hasItems || !onDrive);
        guideOff.classList.toggle('hidden', powerToggle.checked);
        guideOn.classList.toggle('hidden', !powerToggle.checked);
        notDriveMessage.classList.toggle('compact', hasItems);
        notDriveSub.textContent = hasItems
            ? "Your downloads keep running in the background. Open a video on drive.google.com to capture another one."
            : "Open the video on drive.google.com, then click Floopy again.";
        const hasFinished = Object.values(knownDownloads).some(d => !ACTIVE_STATES.has(d.state));
        clearBtn.classList.toggle('hidden', !hasFinished);
        updateListHead();
    }

    // Captured videos on this tab that aren't downloading, waiting or saved yet.
    function downloadableIds() {
        return Object.keys(captured).filter(id => {
            const d = knownDownloads[id];
            return !d || (!ACTIVE_STATES.has(d.state) && d.state !== "done");
        });
    }

    function updateListHead() {
        const all = Object.values(knownDownloads);
        const running = all.filter(d => RUNNING_STATES.has(d.state)).length;
        const waiting = all.filter(d => d.state === "queued").length;
        const found = Object.keys(captured).length;

        let text = "";
        if (running || waiting) {
            text = [running && `${running} downloading`, waiting && `${waiting} waiting`].filter(Boolean).join(", ");
        } else if (found > 1) {
            text = `${found} videos found`;
        }
        summary.textContent = text;

        const ready = downloadableIds().length;
        downloadAllBtn.textContent = `Download all (${ready})`;
        downloadAllBtn.classList.toggle('hidden', ready < 2);
        listHead.classList.toggle('hidden', !text && ready < 2);
    }

    // ── Formatting ────────────────────────────────────────────────────────

    function formatBytes(n) {
        if (!n) return "0 MB";
        if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + " GB";
        return (n / 1024 ** 2).toFixed(n >= 100 * 1024 ** 2 ? 0 : 1) + " MB";
    }

    function formatEta(seconds) {
        if (!isFinite(seconds) || seconds <= 0) return "";
        if (seconds < 60) return `${Math.ceil(seconds)}s left`;
        const m = Math.floor(seconds / 60);
        if (m < 60) return `${m}m ${Math.round(seconds % 60)}s left`;
        return `${Math.floor(m / 60)}h ${m % 60}m left`;
    }

    // Keep the video's original Drive name; only drop what Windows/Chrome won't
    // accept in a file name. The stream is always MP4, so the extension is .mp4.
    function toFileName(title) {
        let name = String(title || "")
            .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, " ")      // characters not allowed in file names
            .replace(/\.(mp4|m4v|mov|mkv|avi|webm|wmv|flv|3gp|mpe?g)$/i, "") // existing video extension
            .replace(/\s+/g, " ")
            .trim()
            .replace(/^[.\s~]+|[.\s]+$/g, "");                    // leading/trailing dots and spaces

        if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) name = `${name}_`; // reserved on Windows
        if (name.length > 180) name = name.slice(0, 180).trim();
        return `${name || "video"}.mp4`;
    }

    // ── Video items ───────────────────────────────────────────────────────

    function setButton(btn, mode, title) {
        btn.dataset.mode = mode;
        btn.classList.toggle("cancel", mode === "cancel");
        const label = mode === "cancel" ? `Cancel download of ${title}`
                    : mode === "retry"  ? `Download ${title} again`
                    : `Download ${title}`;
        btn.title = label;
        btn.setAttribute("aria-label", label);
        btn.innerHTML = mode === "cancel" ? CANCEL_ICON : mode === "retry" ? RETRY_ICON : DOWNLOAD_ICON;
    }

    function videoId(req) {
        return `vid-${req.lastItagUrl.substring(req.lastItagUrl.length - 20).replace(/[^a-zA-Z0-9]/g, '')}`;
    }

    // One card per video. A card exists for a video captured on this tab, for a
    // download started from any tab, or both.
    function ensureCard(id, titleText) {
        let item = document.getElementById(id);
        if (item) return item;

        item = document.createElement("div");
        item.className = "video-item";
        item.id = id;
        item.dataset.title = titleText;
        item.innerHTML = `
            <div class="video-row">
                <span class="video-title"></span>
                <button class="icon-btn action-btn"></button>
            </div>
            <div class="video-progress hidden">
                <div class="bar-slot"></div>
                <div class="progress-meta">
                    <span class="progress-pct"></span>
                    <span class="progress-detail"></span>
                </div>
            </div>`;

        const title = item.querySelector(".video-title");
        title.textContent = titleText;
        title.title = titleText;

        const btn = item.querySelector(".action-btn");
        setButton(btn, "download", titleText);
        btn.addEventListener("click", () => {
            if (btn.dataset.mode === "cancel") {
                chrome.runtime.sendMessage({ type: "cancelDownload", id });
                return;
            }
            const req = captured[id];
            // Without a captured request the background reuses the link it stored.
            chrome.runtime.sendMessage(req ? {
                type: "startDownload",
                id,
                url: req.lastItagUrl,
                title: req.videoTitle,
                filename: toFileName(req.videoTitle)
            } : { type: "startDownload", id });
        });

        downloadContainer.appendChild(item);
        updateGuide();
        return item;
    }

    function addVideoItem(req) {
        const id = videoId(req);
        captured[id] = req;
        ensureCard(id, req.videoTitle);
    }

    // Bar slot holds either a chunk map (canvas) or an indeterminate scan bar.
    function useBar(item, kind) {
        const slot = item.querySelector(".bar-slot");
        let bar = slot.firstElementChild;
        if (bar && bar.dataset.kind === kind) return bar;
        slot.innerHTML = "";
        bar = document.createElement(kind === "chunks" ? "canvas" : "div");
        bar.dataset.kind = kind;
        bar.className = kind === "chunks" ? "chunk-map" : "scan-bar";
        bar.setAttribute("role", "progressbar");
        slot.appendChild(bar);
        return bar;
    }

    // Sector map: each 8 MB piece is a small outlined square, like a sector on
    // a floppy disk. Black = saved, pink = downloading now, white = waiting.
    const SECTOR = { done: "#000000", active: "#ff6b9e", waiting: "#ffffff" };

    function drawChunkMap(canvas, chunks, fallbackFraction) {
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.clientWidth, h = canvas.clientHeight;
        if (canvas.width !== Math.round(w * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        const ctx = canvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = "#000000";

        const outlinedBar = (y, barH, fill) => {
            ctx.fillStyle = SECTOR.waiting;
            ctx.fillRect(1, y + 1, w - 2, barH - 2);
            fill();
            ctx.strokeRect(0.75, y + 0.75, w - 1.5, barH - 1.5);
        };

        // No per-piece info: one outlined bar filled to the fraction.
        if (!chunks) {
            outlinedBar(0, h, () => {
                ctx.fillStyle = SECTOR.done;
                ctx.fillRect(1, 1, (w - 2) * fallbackFraction, h - 2);
            });
            return;
        }

        const n = chunks.length;
        const rows = Math.min(3, Math.max(1, Math.ceil(n / 40)));
        const cols = Math.ceil(n / rows);
        const gap = 2;
        const rowH = (h - gap * (rows - 1)) / rows;
        const cellW = (w - gap * (cols - 1)) / cols;
        const colorOf = (i) => {
            const s = chunks.charCodeAt(i) - 48;
            return s === 2 ? SECTOR.done : s === 1 ? SECTOR.active : SECTOR.waiting;
        };

        if (cellW >= 4) {
            for (let i = 0; i < n; i++) {
                const col = i % cols, row = Math.floor(i / cols);
                const x = col * (cellW + gap), y = row * (rowH + gap);
                ctx.fillStyle = colorOf(i);
                ctx.fillRect(x, y, cellW, rowH);
                ctx.strokeRect(x + 0.75, y + 0.75, cellW - 1.5, rowH - 1.5);
            }
            return;
        }

        // Too many pieces for outlined squares: one outlined strip per row.
        for (let row = 0; row < rows; row++) {
            const y = row * (rowH + gap);
            outlinedBar(y, rowH, () => {
                const step = (w - 2) / cols;
                for (let col = 0; col < cols; col++) {
                    const i = row * cols + col;
                    if (i >= n) break;
                    const c = colorOf(i);
                    if (c === SECTOR.waiting) continue;
                    ctx.fillStyle = c;
                    ctx.fillRect(1 + Math.floor(col * step), y + 1, Math.ceil(step), rowH - 2);
                }
            });
        }
    }

    function setDetail(el, lines) {
        el.innerHTML = "";
        lines.filter(Boolean).forEach(line => {
            const span = document.createElement("span");
            if (line instanceof Node) span.appendChild(line);
            else span.textContent = line;
            el.appendChild(span);
        });
    }

    function renderDownload(d) {
        knownDownloads[d.id] = d;
        const item = ensureCard(d.id, d.title || d.filename || "Video");
        updateGuide();

        const title = item.dataset.title;
        const btn = item.querySelector(".action-btn");
        const progress = item.querySelector(".video-progress");
        const pctEl = item.querySelector(".progress-pct");
        const detail = item.querySelector(".progress-detail");

        item.dataset.state = d.state;
        const active = ACTIVE_STATES.has(d.state);
        const mode = active ? "cancel" : d.state === "error" ? "retry" : "download";
        setButton(btn, mode, title);
        item.classList.toggle("is-active", active);
        item.classList.toggle("is-error", d.state === "error");
        progress.classList.remove("hidden");
        pctEl.classList.remove("small");

        const fraction = d.total ? d.loaded / d.total : 0;
        const pct = Math.floor(fraction * 100);

        switch (d.state) {
            case "queued": {
                drawChunkMap(useBar(item, "chunks"), "", 0);
                pctEl.textContent = "Queued";
                pctEl.classList.add("small");
                const ahead = Object.values(knownDownloads)
                    .filter(o => o.state === "queued" && o.queuedAt < d.queuedAt).length;
                setDetail(detail, [
                    "Starts when a download slot is free",
                    ahead ? `${ahead} ahead in the queue` : "Next in the queue"
                ]);
                break;
            }
            case "starting": {
                useBar(item, "scan").setAttribute("aria-label", "Connecting");
                pctEl.textContent = "Connecting";
                pctEl.classList.add("small");
                setDetail(detail, ["Checking the video size"]);
                break;
            }
            case "downloading": {
                const bar = useBar(item, "chunks");
                bar.setAttribute("aria-valuenow", pct);
                bar.setAttribute("aria-valuemin", 0);
                bar.setAttribute("aria-valuemax", 100);
                drawChunkMap(bar, d.chunks, fraction);
                pctEl.textContent = `${pct}%`;
                const eta = d.speed > 0 ? formatEta((d.total - d.loaded) / d.speed) : "";
                setDetail(detail, [
                    `${formatBytes(d.loaded)} of ${formatBytes(d.total)}`,
                    d.speed > 0 ? `${formatBytes(d.speed)}/s${eta ? `, ${eta}` : ""}` : "Starting connections"
                ]);
                break;
            }
            case "saving": {
                if (d.mode === "single") {
                    useBar(item, "scan").setAttribute("aria-label", "Downloading in Chrome");
                    pctEl.textContent = "In Chrome";
                    pctEl.classList.add("small");
                    setDetail(detail, ["Google blocked parallel download,", "so Chrome is downloading it normally"]);
                } else {
                    drawChunkMap(useBar(item, "chunks"), d.chunks, 1);
                    pctEl.textContent = "100%";
                    setDetail(detail, [`Saving ${formatBytes(d.total)} to disk`]);
                }
                break;
            }
            case "done": {
                drawChunkMap(useBar(item, "chunks"), d.mode === "parallel" ? d.chunks : "", 1);
                pctEl.textContent = "Saved";
                pctEl.classList.add("small");
                const show = document.createElement("button");
                show.className = "link-btn";
                show.textContent = "Show in folder";
                show.addEventListener("click", () => chrome.runtime.sendMessage({ type: "showDownload", id: d.id }));
                setDetail(detail, [d.total ? formatBytes(d.total) : "", show]);
                break;
            }
            case "cancelled": {
                progress.classList.add("hidden");
                break;
            }
            case "error": {
                drawChunkMap(useBar(item, "chunks"), d.chunks, fraction);
                pctEl.textContent = "Failed";
                pctEl.classList.add("small");
                setDetail(detail, describeError(d.error));
                break;
            }
        }
    }

    // ── Connections setting ───────────────────────────────────────────────

    function bindSetting(group, key, fallback) {
        chrome.storage.local.get([key], (result) => {
            const radio = group.querySelector(`input[value="${result[key] || fallback}"]`);
            if (radio) radio.checked = true;
        });
        group.addEventListener('change', (e) => {
            chrome.storage.local.set({ [key]: Number(e.target.value) });
        });
    }
    bindSetting(connectionsGroup, "connections", 6);
    bindSetting(parallelGroup, "maxParallel", 2);

    downloadAllBtn.addEventListener('click', () => {
        const items = downloadableIds().map(id => {
            const req = captured[id];
            return {
                id,
                url: req.lastItagUrl,
                title: req.videoTitle,
                filename: toFileName(req.videoTitle)
            };
        });
        if (items.length) chrome.runtime.sendMessage({ type: "startMany", items });
    });

    // ── Toggle ────────────────────────────────────────────────────────────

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

    // ── Init ──────────────────────────────────────────────────────────────

    clearBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: "clearFinished" }, (response) => {
            for (const id of (response && response.removed) || []) {
                delete knownDownloads[id];
                const item = document.getElementById(id);
                if (!item) continue;
                if (captured[id]) {
                    // Still captured on this tab: keep it, ready to download again.
                    item.classList.remove("is-active", "is-error");
                    item.querySelector(".video-progress").classList.add("hidden");
                    setButton(item.querySelector(".action-btn"), "download", item.dataset.title);
                } else {
                    item.remove();
                }
            }
            updateGuide();
        });
    });

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs[0];
        onDrive = !!(tab && tab.url && tab.url.startsWith('https://drive.google.com/'));
        activeTabId = onDrive ? tab.id : null;

        toggleRow.classList.toggle('hidden', !onDrive);
        settings.classList.toggle('hidden', !onDrive);
        notDriveMessage.classList.toggle('hidden', onDrive);

        // Downloads keep running whatever tab is active, so show them everywhere.
        chrome.runtime.sendMessage({ type: "getDownloads" }, (dlResponse) => {
            if (dlResponse && dlResponse.downloads) {
                Object.values(dlResponse.downloads).forEach(renderDownload);
            }
            updateGuide();
            if (!onDrive) return;

            chrome.storage.local.get(['extensionEnabled'], (result) => {
                const isEnabled = result.extensionEnabled || false;
                updateUI(isEnabled);
                if (!isEnabled) return;

                chrome.runtime.sendMessage({ type: "getRequests" }, (response) => {
                    if (!response || !response.requests) return;
                    for (const requestId in response.requests) {
                        const req = response.requests[requestId];
                        if (req.tabId === activeTabId && req.lastItagUrl && req.videoTitle) {
                            addVideoItem(req);
                        }
                    }
                });
            });
        });

        powerToggle.addEventListener('change', handleStateChange);
        reloadBtn.addEventListener('click', () => activeTabId && chrome.tabs.reload(activeTabId));

        chrome.runtime.onMessage.addListener((message) => {
            if (message.type === "video_detected" && message.request && onDrive && message.request.tabId === activeTabId) {
                addVideoItem(message.request);
            }
            if (message.type === "download_update" && message.download) {
                renderDownload(message.download);
                // Queue positions shift when a download starts or leaves the queue.
                if (message.download.state !== "downloading") {
                    Object.values(knownDownloads)
                        .filter(o => o.state === "queued" && o.id !== message.download.id)
                        .forEach(renderDownload);
                }
            }
        });
    });
});
