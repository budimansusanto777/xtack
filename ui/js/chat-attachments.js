// @ts-check
// Composer attachment queue/tray and attachment rendering inside chat turns.
import { state } from "./state.js";
import { $, escapeHtml } from "./util.js";

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function isImageMime(mimeType, name = "") {
  if (/^image\/(png|jpeg|jpg|gif|webp)$/i.test(String(mimeType || ""))) return true;
  return /\.(png|jpe?g|gif|webp)$/i.test(String(name || ""));
}

export function queueChatAttachments(files) {
  for (const file of files) {
    if (!file) continue;
    const isImg = isImageMime(file.type, file.name);
    state.pendingAttachments.push({
      localId: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      file,
      name: file.name || (isImg ? "pasted-image.png" : "attachment"),
      size: file.size || 0,
      mimeType: file.type || "application/octet-stream",
      previewUrl: isImg ? URL.createObjectURL(file) : null,
    });
  }
  renderPendingAttachments();
}

export function clearPendingAttachments() {
  for (const item of state.pendingAttachments) {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  }
  state.pendingAttachments = [];
  renderPendingAttachments();
}

export function renderPendingAttachments() {
  const tray = $("chat-attachments-tray");
  if (!tray) return;
  if (state.pendingAttachments.length === 0) {
    tray.hidden = true;
    tray.innerHTML = "";
    return;
  }
  tray.hidden = false;
  tray.innerHTML = state.pendingAttachments
    .map((item) => {
      const thumb = item.previewUrl
        ? `<img class="chat-att-thumb" src="${escapeHtml(item.previewUrl)}" alt="" />`
        : `<span class="chat-att-icon" aria-hidden="true">FILE</span>`;
      return `
        <span class="chat-att-chip">
          ${thumb}
          <span class="chat-att-meta">
            <span class="chat-att-name">${escapeHtml(item.name)}</span>
            <span class="chat-att-size">${escapeHtml(formatFileSize(item.size))}</span>
          </span>
          <button type="button" class="chat-att-remove" data-att-id="${escapeHtml(item.localId)}" aria-label="Remove ${escapeHtml(item.name)}">&times;</button>
        </span>
      `;
    })
    .join("");

  for (const btn of tray.querySelectorAll(".chat-att-remove")) {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.attId;
      const idx = state.pendingAttachments.findIndex((x) => x.localId === targetId);
      if (idx >= 0) {
        const [removed] = state.pendingAttachments.splice(idx, 1);
        if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        renderPendingAttachments();
      }
    });
  }
}

export function buildAttachmentsHtml(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) return "";
  return `<div class="chat-turn-attachments">${attachments
    .map((att) => {
      const url = att.url || "";
      const isImg = isImageMime(att.mimeType, att.name) && url;
      if (isImg) {
        return `<a class="chat-turn-att-img-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(att.name)}"><img class="chat-turn-att-img" src="${escapeHtml(url)}" alt="${escapeHtml(att.name)}" /></a>`;
      }
      const label = `${att.name || "file"}${att.size ? ` (${formatFileSize(att.size)})` : ""}`;
      return url
        ? `<a class="chat-turn-att-file" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
        : `<span class="chat-turn-att-file">${escapeHtml(label)}</span>`;
    })
    .join("")}</div>`;
}
