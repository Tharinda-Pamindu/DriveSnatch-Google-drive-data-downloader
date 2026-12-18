// Parallel (segmented) downloader.
// Runs in an offscreen document because the popup closes when it loses focus
// and the service worker cannot create blob URLs.

const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB per range request
const MAX_RETRIES = 4;
const REPORT_INTERVAL_MS = 250;

const jobs = new Map(); // id -> { controller, cancelled, blobUrl, meta }

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.target !== "offscreen") return;

    // Lets a restarted service worker find out which downloads are still running here.
    if (msg.type === "status") {
        sendResponse({
            jobs: [...jobs.entries()].map(([id, job]) => ({ id, blobUrl: job.blobUrl, ...job.meta }))
        });
        return;
    }

    if (msg.type === "start") {
        runJob(msg);
    } else if (msg.type === "cancel") {
        const job = jobs.get(msg.id);
        if (job) {
            job.cancelled = true;
            job.controller.abort();
        }
    } else if (msg.type === "revoke") {
        const job = jobs.get(msg.id);
        if (job && job.blobUrl) URL.revokeObjectURL(job.blobUrl);
        jobs.delete(msg.id);
    }
});

// Every report carries the job's details so the service worker can rebuild its
// state if Chrome restarted it in the middle of a download.
function report(id, data) {
    const meta = jobs.get(id)?.meta || {};
    chrome.runtime.sendMessage({ type: "dl_progress", id, ...meta, ...data }).catch(() => {});
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(signal.reason);
        }, { once: true });
    });
}

// Returns the total file size if the server supports range requests, otherwise null.
async function probe(url, signal) {
    const res = await fetch(url, {
        headers: { Range: "bytes=0-0" },
        credentials: "include",
        signal
    });
    if (res.status !== 206) {
        res.body?.cancel().catch(() => {});
        return null;
    }
    await res.arrayBuffer();
    const match = /\/(\d+)\s*$/.exec(res.headers.get("Content-Range") || "");
    return match ? Number(match[1]) : null;
}

async function fetchChunk(url, start, end, signal, onBytes) {
    const expected = end - start + 1;
    for (let attempt = 0; ; attempt++) {
        let got = 0;
        try {
            const res = await fetch(url, {
                headers: { Range: `bytes=${start}-${end}` },
                credentials: "include",
                signal
            });
            if (res.status !== 206) throw new Error(`HTTP ${res.status}`);

            const reader = res.body.getReader();
            const parts = [];
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                parts.push(value);
                got += value.length;
                onBytes(value.length);
            }
            if (got !== expected) throw new Error(`Short chunk: ${got}/${expected} bytes`);
            return new Blob(parts);
        } catch (err) {
            onBytes(-got); // undo partial progress of the failed attempt
            if (signal.aborted || attempt >= MAX_RETRIES) throw err;
            await sleep(500 * 2 ** attempt, signal);
        }
    }
}

async function runJob({ id, url, connections, filename, title }) {
    const controller = new AbortController();
    const job = { controller, cancelled: false, blobUrl: null, meta: { url, filename, title } };
    jobs.set(id, job);
    const { signal } = controller;

    try {
        const total = await probe(url, signal);
        if (!total) {
            report(id, { state: "unsupported" });
            jobs.delete(id);
            return;
        }

        const ranges = [];
        for (let s = 0; s < total; s += CHUNK_SIZE) {
            ranges.push([s, Math.min(s + CHUNK_SIZE, total) - 1]);
        }

        const blobs = new Array(ranges.length);
        // Per-piece state for the popup's chunk map: 0 waiting, 1 downloading, 2 done.
        const chunkStates = new Uint8Array(ranges.length);
        const chunkString = () => chunkStates.join("");
        let loaded = 0;
        let next = 0;
        let speed = 0;
        let lastTime = performance.now();
        let lastLoaded = 0;

        const onBytes = (n) => {
            loaded += n;
            const now = performance.now();
            const elapsed = now - lastTime;
            if (elapsed >= REPORT_INTERVAL_MS) {
                const instant = Math.max(0, loaded - lastLoaded) / (elapsed / 1000);
                speed = speed ? speed * 0.7 + instant * 0.3 : instant;
                lastTime = now;
                lastLoaded = loaded;
                report(id, { state: "downloading", loaded, total, speed, chunks: chunkString() });
            }
        };

        report(id, { state: "downloading", loaded: 0, total, speed: 0, chunks: chunkString() });

        const worker = async () => {
            while (next < ranges.length) {
                const i = next++;
                const [start, end] = ranges[i];
                chunkStates[i] = 1;
                blobs[i] = await fetchChunk(url, start, end, signal, onBytes);
                chunkStates[i] = 2;
            }
        };

        const workerCount = Math.max(1, Math.min(connections, ranges.length));
        await Promise.all(
            Array.from({ length: workerCount }, () =>
                worker().catch((err) => {
                    controller.abort(); // stop the other workers too
                    throw err;
                })
            )
        );

        const blob = new Blob(blobs, { type: "video/mp4" });
        job.blobUrl = URL.createObjectURL(blob);
        report(id, { state: "assembled", loaded: total, total, speed, blobUrl: job.blobUrl });
    } catch (err) {
        report(id, {
            state: job.cancelled ? "cancelled" : "error",
            error: String(err && err.message ? err.message : err)
        });
        jobs.delete(id);
    }
}
