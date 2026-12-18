/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { Menu } from "@webpack/common";
import definePlugin, { OptionType } from "@utils/types";
import {
    ChannelStore,
    Constants,
    RestAPI,
    SelectedChannelStore,
    showToast,
    SnowflakeUtils,
    UserStore
} from "@webpack/common";

const DISCORD_SIZE_LIMIT = 20 * 1024 * 1024;
const R2_SIZE_LIMIT = 5 * 1024 * 1024 * 1024;

const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v", "flv", "wmv"]);

const settings = definePluginSettings({
    uploadApiUrl: {
        type: OptionType.STRING,
        description: "Your Vercel Upload API URL (e.g. https://your-project.vercel.app/api/upload-ticket).",
        default: "https://fileditch.vercel.app/api/upload-ticket"
    }
});

interface UploadEntry {
    id: number;
    filename: string;
    target: string;
    progress: number;
    canceled: boolean;
    abort?: () => void;
    loadedBytes: number;
    totalBytes: number;
    bytesPerSec: number;
    phase: "preparing" | "uploading" | "finishing";
}

interface UploadCardRefs {
    root: HTMLDivElement;
    stateClass: string;
    icon: HTMLDivElement;
    title: HTMLSpanElement;
    target: HTMLSpanElement;
    status: HTMLSpanElement;
    cancel: HTMLButtonElement;
    progress: HTMLDivElement;
    progressBar: HTMLDivElement;
}

function formatBytes(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${Math.max(0, Math.round(bytes))} B`;
}

let uploadCounter = 0;
const activeUploads = new Map<number, UploadEntry>();
const uploadCards = new Map<number, UploadCardRefs>();
let overlayEl: HTMLDivElement | null = null;
let overlayClickBound = false;

function getUploadTargetLabel(channelId: string): string {
    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return "Unknown channel";

    // DM
    if (channel.type === 1) {
        const userId = channel.recipients?.[0];
        const user = userId ? UserStore.getUser(userId) : null;
        const name = user?.globalName || user?.username;
        return name ? `@${name}` : "Direct Message";
    }

    // Group DM
    if (channel.type === 3) {
        const names = (channel.recipients ?? [])
            .map(id => {
                const user = UserStore.getUser(id);
                return user?.globalName || user?.username;
            })
            .filter((name): name is string => Boolean(name));
        return names.length ? names.join(", ") : channel.name || "Group DM";
    }

    if (channel.name) return `#${channel.name}`;
    return "Unknown channel";
}

function setText(el: HTMLElement, text: string) {
    if (el.textContent !== text) el.textContent = text;
}

const ICONS = {
    uploading: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 3 6 9h4v8h4V9h4Z"/></svg>',
    success: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="m9 16.2-3.5-3.5L4 14.2 9 19l11-11-1.4-1.4Z"/></svg>',
    error: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 15h-2v-2h2Zm0-4h-2V7h2Z"/></svg>',
    canceled: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm3.5 12.1-1.4 1.4L12 13.4l-2.1 2.1-1.4-1.4L10.6 12 8.5 9.9l1.4-1.4L12 10.6l2.1-2.1 1.4 1.4L13.4 12Z"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="m6.7 5.3 5.3 5.29 5.3-5.3 1.4 1.42-5.29 5.3 5.3 5.29-1.42 1.4-5.3-5.29-5.29 5.3-1.4-1.42 5.29-5.3-5.3-5.29Z"/></svg>'
};

function getOrCreateOverlay(): HTMLDivElement {
    if (!overlayEl || !document.body.contains(overlayEl)) {
        overlayEl = document.createElement("div");
        overlayEl.id = "r2-upload-overlay";
        document.body.appendChild(overlayEl);
        overlayClickBound = false;
        uploadCards.clear();
    }

    if (!overlayClickBound) {
        overlayEl.addEventListener("click", e => {
            const target = (e.target as HTMLElement)?.closest("[data-cancel-id]");
            if (!target) return;

            const id = Number(target.getAttribute("data-cancel-id"));
            cancelUploadById(id);
        });
        overlayClickBound = true;
    }

    return overlayEl;
}

function createUploadCard(u: UploadEntry): UploadCardRefs {
    const root = document.createElement("div");
    root.className = "vc-fdu-card vc-fdu-card--uploading";
    root.innerHTML = `
        <div class="vc-fdu-icon">${ICONS.uploading}</div>
        <div class="vc-fdu-copy">
            <span class="vc-fdu-title"></span>
            <span class="vc-fdu-target"></span>
            <span class="vc-fdu-status"></span>
        </div>
        <button class="vc-fdu-cancel" data-cancel-id="${u.id}" aria-label="Cancel upload">${ICONS.close}</button>
        <div class="vc-fdu-progress"><div class="vc-fdu-progress-bar"></div></div>
    `;

    const refs: UploadCardRefs = {
        root,
        stateClass: "vc-fdu-card--uploading",
        icon: root.querySelector(".vc-fdu-icon")!,
        title: root.querySelector(".vc-fdu-title")!,
        target: root.querySelector(".vc-fdu-target")!,
        status: root.querySelector(".vc-fdu-status")!,
        cancel: root.querySelector(".vc-fdu-cancel")!,
        progress: root.querySelector(".vc-fdu-progress")!,
        progressBar: root.querySelector(".vc-fdu-progress-bar")!
    };

    refs.title.textContent = u.filename;
    refs.target.textContent = `To ${u.target}`;
    refs.target.title = u.target;
    refs.progressBar.style.width = "0%";

    return refs;
}

function renderOverlay() {
    const overlay = getOrCreateOverlay();

    for (const [id, refs] of uploadCards) {
        if (!activeUploads.has(id)) {
            refs.root.remove();
            uploadCards.delete(id);
        }
    }

    for (const u of activeUploads.values()) {
        let refs = uploadCards.get(u.id);
        if (!refs) {
            refs = createUploadCard(u);
            uploadCards.set(u.id, refs);
            overlay.appendChild(refs.root);
        }

        const stateClass = u.canceled
            ? "vc-fdu-card--canceled"
            : u.progress === -1
                ? "vc-fdu-card--error"
                : u.progress >= 100
                    ? "vc-fdu-card--success"
                    : "vc-fdu-card--uploading";

        if (refs.stateClass !== stateClass) {
            refs.root.classList.remove(refs.stateClass);
            refs.root.classList.add(stateClass);
            refs.stateClass = stateClass;

            refs.icon.innerHTML = u.canceled
                ? ICONS.canceled
                : u.progress === -1
                    ? ICONS.error
                    : u.progress >= 100
                        ? ICONS.success
                        : ICONS.uploading;
        }

        let status: string;
        if (u.canceled) {
            status = "Canceled";
        } else if (u.progress === -1) {
            status = "Upload failed";
        } else if (u.progress >= 100) {
            status = "Upload complete";
        } else if (u.phase === "finishing") {
            status = "Finalizing upload...";
        } else if (u.phase === "uploading") {
            const parts = [
                `${Math.floor(u.progress)}%`,
                `${formatBytes(u.loadedBytes)} / ${formatBytes(u.totalBytes)}`
            ];
            if (u.bytesPerSec > 0) parts.push(`${formatBytes(u.bytesPerSec)}/s`);
            status = parts.join(" · ");
        } else {
            status = "Preparing upload...";
        }

        setText(refs.title, u.filename);
        setText(refs.target, `To ${u.target}`);
        setText(refs.status, status);

        const showCancel = !u.canceled && u.progress > -1 && u.progress < 100;
        refs.cancel.style.display = showCancel ? "" : "none";

        const showProgressBar = !u.canceled && u.progress > -1 && u.progress < 100;
        refs.progress.style.display = showProgressBar ? "" : "none";
        if (showProgressBar) {
            const width = `${Math.min(100, Math.max(0, u.progress))}%`;
            if (refs.progressBar.style.width !== width) refs.progressBar.style.width = width;
        }
    }
}

function addUpload(filename: string, totalBytes: number, target: string): number {
    const id = ++uploadCounter;
    activeUploads.set(id, {
        id,
        filename,
        target,
        progress: 0,
        canceled: false,
        loadedBytes: 0,
        totalBytes,
        bytesPerSec: 0,
        phase: "preparing"
    });
    renderOverlay();
    return id;
}

function updateUploadProgress(id: number, loadedBytes: number, totalBytes: number, bytesPerSec: number) {
    const upload = activeUploads.get(id);
    if (!upload || upload.canceled || upload.phase === "finishing") return;

    upload.phase = "uploading";
    upload.loadedBytes = loadedBytes;
    upload.totalBytes = totalBytes || upload.totalBytes;
    upload.bytesPerSec = bytesPerSec;
    upload.progress = upload.totalBytes > 0
        ? Math.min(99, (loadedBytes / upload.totalBytes) * 100)
        : 0;
    renderOverlay();
}

function markUploadFinishing(id: number) {
    const upload = activeUploads.get(id);
    if (!upload || upload.canceled) return;

    upload.phase = "finishing";
    upload.bytesPerSec = 0;
    upload.loadedBytes = upload.totalBytes;
    upload.progress = 99;
    renderOverlay();
}

function finishUpload(id: number, error = false) {
    const upload = activeUploads.get(id);
    if (!upload) return;

    upload.progress = error ? -1 : 100;
    renderOverlay();

    setTimeout(() => {
        activeUploads.delete(id);
        renderOverlay();
    }, 3000);
}

function markCanceled(id: number) {
    const upload = activeUploads.get(id);
    if (!upload) return;

    upload.canceled = true;
    renderOverlay();

    setTimeout(() => {
        activeUploads.delete(id);
        renderOverlay();
    }, 2000);
}

function cancelUploadById(id: number) {
    const upload = activeUploads.get(id);
    if (!upload || upload.canceled) return;

    upload.abort?.();
}

function getNativeHelper(): any | null {
    const helpers = (globalThis as any).VencordNative?.pluginHelpers;
    if (!helpers) return null;

    for (const key of Object.keys(helpers)) {
        const helper = helpers[key];
        if (helper && typeof helper.uploadToR2 === "function") {
            return helper;
        }
    }

    return null;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.message.startsWith("AbortError");
}

async function uploadFile(
    file: File,
    id: number
): Promise<string> {
    const helper = getNativeHelper();
    if (!helper) {
        throw new Error("uploadToR2 helper not found. Did you restart Discord?");
    }

    const apiUrl = settings.store.uploadApiUrl as string;
    if (!apiUrl) {
        throw new Error("Please configure your Vercel Upload API URL in the plugin settings.");
    }

    const uploadId = String(id);
    const upload = activeUploads.get(id);

    if (upload) {
        upload.abort = () => {
            void helper.cancelUpload?.(uploadId);
        };
    }

    const buffer = await file.arrayBuffer();

    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let started = false;
    let lastLoaded = 0;
    let lastTime = 0;
    let smoothedSpeed = 0;

    if (typeof helper.getUploadProgress === "function") {
        pollTimer = setInterval(async () => {
            try {
                const progress = await helper.getUploadProgress(uploadId);
                if (!progress?.started) return;

                const now = performance.now();
                if (!started) {
                    started = true;
                    lastLoaded = progress.current;
                    lastTime = now;
                }

                const dt = (now - lastTime) / 1000;
                const delta = progress.current - lastLoaded;
                if (dt > 0 && delta > 0) {
                    const instantSpeed = delta / dt;
                    smoothedSpeed = smoothedSpeed > 0
                        ? smoothedSpeed * 0.65 + instantSpeed * 0.35
                        : instantSpeed;
                    lastLoaded = progress.current;
                    lastTime = now;
                }

                updateUploadProgress(
                    id,
                    progress.current,
                    progress.total || file.size,
                    smoothedSpeed
                );
            } catch {
                // Ignore transient polling errors during upload teardown
            }
        }, 250);
    }

    try {
        const url = await helper.uploadToR2(
            buffer,
            file.name,
            file.type,
            apiUrl,
            uploadId
        );

        markUploadFinishing(id);
        return url as string;
    } finally {
        if (pollTimer !== undefined) clearInterval(pollTimer);
    }
}

async function handleFiles(files: File[], channelId: string, forceUploadAll = false) {
    const candidateFiles = forceUploadAll
        ? files
        : files.filter(file => file.size > DISCORD_SIZE_LIMIT);

    if (!candidateFiles.length) return;

    const oversizedFiles = candidateFiles.filter(file => file.size > R2_SIZE_LIMIT);

    if (oversizedFiles.length) {
        showToast({
            text: `Skipped ${oversizedFiles.length} file(s) larger than 5 GB (R2 limit).`,
            variant: "critical"
        });
    }

    const validFiles = candidateFiles.filter(file => file.size <= R2_SIZE_LIMIT);
    const target = getUploadTargetLabel(channelId);

    for (const file of validFiles) {
        const id = addUpload(file.name, file.size, target);

        try {
            const uploadedUrl = await uploadFile(file, id);

            const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
            const isVideo = file.type.startsWith("video/") || VIDEO_EXTENSIONS.has(ext);

            // Hide the link using an invisible character for videos; keep it visible for everything else
            const content = isVideo ? `[\u2800](${uploadedUrl})` : uploadedUrl;

            await RestAPI.post({
                url: Constants.Endpoints.MESSAGES(channelId),
                body: {
                    content,
                    channel_id: channelId,
                    nonce: SnowflakeUtils.fromTimestamp(Date.now()),
                    tts: false
                }
            });

            finishUpload(id);
        } catch (error) {
            if (isAbortError(error)) {
                markCanceled(id);
            } else {
                console.error("[R2Upload]", error);
                finishUpload(id, true);
                showToast({ text: `Upload failed: ${(error as Error).message}`, variant: "critical" });
            }
        }
    }
}

function triggerFileUpload() {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.style.display = "none";

    input.addEventListener("change", async () => {
        const files = Array.from(input.files ?? []);
        if (!files.length) return;

        const channelId = SelectedChannelStore.getChannelId();
        if (!channelId) return;

        await handleFiles(files, channelId, true);
    });

    document.body.appendChild(input);
    input.click();
    document.body.removeChild(input);
}

const ctxMenuPatch: NavContextMenuPatchCallback = children => {
    if (!Array.isArray(children)) return;

    const alreadyAdded = children.some((child: any) => child?.props?.id === "upload-big-file");
    if (alreadyAdded) return;

    children.splice(
        1,
        0,
        <Menu.MenuItem
            id="upload-big-file"
            label="Upload Large File (R2)"
            action={triggerFileUpload}
        />
    );
};

export default definePlugin({
    name: "FileditchUpload",
    description: "Uploads large files (up to 5GB) to Cloudflare R2 when exceeding Discord's limit",
    authors: [{ name: "Kirk", id: 0n }],
    settings,

    contextMenus: {
        "channel-attach": ctxMenuPatch
    },

    _onDrop: null as ((e: DragEvent) => void) | null,
    _onPaste: null as ((e: ClipboardEvent) => void) | null,
    _observer: null as MutationObserver | null,

    _patchFileInput(input: HTMLInputElement) {
        if ((input as any).__r2UploadPatched) return;
        (input as any).__r2UploadPatched = true;

        input.addEventListener(
            "change",
            e => {
                const files = Array.from(input.files ?? []);
                const largeFiles = files.filter(file => file.size > DISCORD_SIZE_LIMIT);
                if (!largeFiles.length) return;

                e.stopImmediatePropagation();

                try {
                    input.value = "";
                } catch { }

                const channelId = SelectedChannelStore.getChannelId();
                if (!channelId) return;

                void handleFiles(largeFiles, channelId, false);
            },
            { capture: true }
        );
    },

    start() {
        this._onDrop = (e: DragEvent) => {
            if (!e.dataTransfer?.files?.length) return;

            const largeFiles = Array.from(e.dataTransfer.files).filter(
                file => file.size > DISCORD_SIZE_LIMIT
            );

            if (!largeFiles.length) return;

            e.stopImmediatePropagation();
            e.preventDefault();

            const channelId = SelectedChannelStore.getChannelId();
            if (!channelId) return;

            void handleFiles(largeFiles, channelId, false);
        };

        window.addEventListener("drop", this._onDrop, { capture: true });

        this._onPaste = (e: ClipboardEvent) => {
            const clipboard = e.clipboardData;
            if (!clipboard) return;

            let files = Array.from(clipboard.files ?? []);
            if (!files.length && clipboard.items?.length) {
                files = Array.from(clipboard.items)
                    .filter(item => item.kind === "file")
                    .map(item => item.getAsFile())
                    .filter((file): file is File => file instanceof File);
            }

            if (!files.length) return;

            const largeFiles = files.filter(file => file.size > DISCORD_SIZE_LIMIT);
            if (!largeFiles.length) return;

            e.stopImmediatePropagation();
            e.preventDefault();

            const channelId = SelectedChannelStore.getChannelId();
            if (!channelId) return;

            void handleFiles(largeFiles, channelId, false);
        };

        window.addEventListener("paste", this._onPaste, { capture: true });

        this._observer = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                for (const node of Array.from(mutation.addedNodes)) {
                    if (node instanceof HTMLInputElement && node.type === "file") {
                        this._patchFileInput(node);
                    }

                    if (node instanceof Element) {
                        node.querySelectorAll("input[type='file']").forEach(el => {
                            this._patchFileInput(el as HTMLInputElement);
                        });
                    }
                }
            }
        });

        this._observer.observe(document.body, {
            childList: true,
            subtree: true
        });

        document.querySelectorAll("input[type='file']").forEach(el => {
            this._patchFileInput(el as HTMLInputElement);
        });
    },

    stop() {
        if (this._onDrop) {
            window.removeEventListener("drop", this._onDrop, { capture: true });
        }

        if (this._onPaste) {
            window.removeEventListener("paste", this._onPaste, { capture: true });
        }

        this._observer?.disconnect();
        this._observer = null;
        this._onDrop = null;
        this._onPaste = null;

        overlayEl?.remove();
        overlayEl = null;
        overlayClickBound = false;
        activeUploads.clear();
        uploadCards.clear();
    }
});
