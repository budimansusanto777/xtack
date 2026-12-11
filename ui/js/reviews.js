// @ts-check
import { state } from "./state.js";
import { $, confirmDiscardChanges, escapeHtml, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { createNewChatSession } from "./chat.js";

export function levelBadgeClass(level) {
  if (level === "high") return "badge-err";
  if (level === "medium") return "badge-warn";
  return "badge-neutral";
}

export function levelLabel(level) {
  if (level === "high") return "HIGH (BLOCKING)";
  if (level === "medium") return "MEDIUM (DESIGN)";
  return "LOW (NIT)";
}

export function renderReviewsList() {
  const list = $("reviews-list");
  $("nav-reviews-badge").textContent = String(state.reviews.length);
  if (state.reviews.length === 0) {
    list.innerHTML = `<p class="state-msg">No saved reviews yet.</p>`;
    return;
  }
  list.innerHTML = "";
  for (const item of state.reviews) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "role-item";
    btn.setAttribute("role", "option");
    btn.setAttribute(
      "aria-selected",
      String(state.currentReview?.revisionId === item.revisionId)
    );
    const counts = item.counts || { high: 0, medium: 0, low: 0 };
    const sourceTag = item.provider === "github" ? "GH" : "PHAB";
    const subLabel =
      item.provider === "github" && item.repo && item.prNumber
        ? `${item.repo} #${item.prNumber}${item.title ? `: ${item.title}` : ""}`
        : item.title || "Untitled revision";
    btn.innerHTML = `<div class="list-row-main"><div class="list-row-title mono">${escapeHtml(
      `[${sourceTag}] ${item.revisionId}`
    )}</div><div class="list-row-sub">${escapeHtml(
      subLabel
    )}</div></div><span class="badge badge-neutral mono">H:${counts.high} M:${counts.medium} L:${counts.low}</span>`;
    btn.addEventListener("click", () => {
      if (!confirmDiscardChanges(state.dirtyReview, "review edits")) return;
      selectReview(item.revisionId);
    });
    list.appendChild(btn);
  }
}

export function rereviewBadgeClass(status) {
  if (status === "resolved") return "badge-ok";
  if (status === "needs_recheck") return "badge-warn";
  if (status === "still_present") return "badge-err";
  return "badge-neutral";
}

export function rereviewBadgeLabel(status) {
  if (status === "resolved") return "RESOLVED?";
  if (status === "needs_recheck") return "NEEDS RE-CHECK";
  if (status === "still_present") return "STILL PRESENT";
  return "";
}

/**
 * Findings whose title/content/location was edited in the UI since they were last
 * drafted as inline Phabricator comments. `postedInlineKeys` entries already encode
 * [filePath, lineNumber, isNewFile, content], so a finding whose current content no
 * longer matches any key at its location was edited after drafting.
 */
export function findEditedSinceDraft(rev) {
  const parsedKeys = (rev.postedInlineKeys || [])
    .map((k) => {
      try {
        return JSON.parse(k);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const edited = [];
  for (const f of rev.findings) {
    if (!f.filePath || !f.lineNumber || !f.selected) continue;
    const atLocation = parsedKeys.filter(
      (p) => p[0] === f.filePath && p[1] === f.lineNumber && p[2] === f.isNewFile
    );
    if (atLocation.length === 0) continue;
    const matchesCurrent = atLocation.some((p) => p[3] === f.content);
    if (!matchesCurrent) edited.push(f);
  }
  return edited;
}

export function updateSelectedCount() {
  const findings = state.currentReview?.findings || [];
  const count = findings.filter((f) => f.selected).length;
  $("review-selected-count").textContent = `${count} of ${findings.length} selected`;
}

export function setVisibleFindingsSelected(selected) {
  if (!state.currentReview) return;
  for (const f of state.currentReview.findings) {
    if (state.visibleLevels.has(f.level)) {
      f.selected = selected;
    }
  }
  renderFindings();
}

export function findingLocationLabel(f) {
  if (!f.filePath) return "General comment";
  return f.lineNumber ? `${f.filePath}:${f.lineNumber}` : f.filePath;
}

export function findingSnippetText(content) {
  const clean = String(content || "").replace(/\s+/g, " ").trim();
  if (!clean) return "Empty comment.";
  return clean.length > 180 ? `${clean.slice(0, 177)}...` : clean;
}

export function renderFindings() {
  const container = $("review-findings");
  const rev = state.currentReview;
  if (!rev) {
    container.innerHTML = "";
    return;
  }
  const visible = rev.findings.filter((f) => state.visibleLevels.has(f.level));
  if (visible.length === 0) {
    container.innerHTML = `<div class="pad-box"><p class="state-msg">No findings match the checked severity levels.</p></div>`;
    updateSelectedCount();
    return;
  }

  container.innerHTML = "";
  for (const f of visible) {
    const row = document.createElement("article");
    row.className = "finding-row";
    const isInline = Boolean(f.filePath && f.lineNumber);
    const isExpanded = state.expandedFindings.has(f.id);
    const chkId = `chk-${f.id}`;
    const kindId = `kind-${f.id}`;
    const locId = `loc-${f.id}`;
    const toggleId = `toggle-${f.id}`;
    const snippetId = `snippet-${f.id}`;
    const editorId = `editor-${f.id}`;
    const fileId = `file-${f.id}`;
    const lineId = `line-${f.id}`;
    const sideId = `side-${f.id}`;
    const bodyId = `body-${f.id}`;
    const rereviewStatus = rev.reviewStatus?.findingStatuses?.[f.id];
    const rereviewBadge = rereviewStatus
      ? `<span class="badge ${rereviewBadgeClass(rereviewStatus)}" title="Re-review heuristic since the last reviewed diff/commit">${escapeHtml(rereviewBadgeLabel(rereviewStatus))}</span>`
      : "";

    row.innerHTML = `
      <div class="finding-bar">
        <label class="check-label" for="${escapeHtml(chkId)}">
          <input type="checkbox" id="${escapeHtml(chkId)}" ${f.selected ? "checked" : ""} />
          <span>${escapeHtml(f.title || f.id)}</span>
        </label>
        <div class="badge-group">
          <span class="badge ${levelBadgeClass(f.level)}">${levelLabel(f.level)}</span>
          <span class="badge badge-neutral" id="${escapeHtml(kindId)}">${isInline ? "INLINE" : "GENERAL"}</span>
          ${rereviewBadge}
          <button type="button" class="btn btn-secondary btn-sm" id="${escapeHtml(toggleId)}" aria-expanded="${String(isExpanded)}">${isExpanded ? "Done" : "Edit"}</button>
        </div>
      </div>
      <div class="finding-loc mono" id="${escapeHtml(locId)}">${escapeHtml(findingLocationLabel(f))}</div>
      <p class="finding-snippet" id="${escapeHtml(snippetId)}" ${isExpanded ? "hidden" : ""}>${escapeHtml(findingSnippetText(f.content))}</p>
      <div class="finding-editor" id="${escapeHtml(editorId)}" ${isExpanded ? "" : "hidden"}>
        <div class="finding-coords">
          <div class="field">
            <label for="${escapeHtml(fileId)}">File Path (blank for general comment)</label>
            <input id="${escapeHtml(fileId)}" type="text" class="mono" value="${escapeHtml(f.filePath || "")}" />
          </div>
          <div class="field">
            <label for="${escapeHtml(lineId)}">Line</label>
            <input id="${escapeHtml(lineId)}" type="number" min="1" class="mono" value="${f.lineNumber ?? ""}" />
          </div>
          <div class="field">
            <label for="${escapeHtml(sideId)}">Diff Side</label>
            <select id="${escapeHtml(sideId)}">
              <option value="new" ${f.side !== "LEFT" ? "selected" : ""}>New file (RIGHT)</option>
              <option value="old" ${f.side === "LEFT" ? "selected" : ""}>Old file (LEFT)</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="${escapeHtml(bodyId)}">Comment Text</label>
          <textarea id="${escapeHtml(bodyId)}" rows="3">${escapeHtml(f.content)}</textarea>
        </div>
      </div>
    `;

    const kindBadge = row.querySelector(`#${CSS.escape(kindId)}`);
    const locBadge = row.querySelector(`#${CSS.escape(locId)}`);
    const snippetEl = /** @type {HTMLElement} */ (row.querySelector(`#${CSS.escape(snippetId)}`));
    const editorEl = /** @type {HTMLElement} */ (row.querySelector(`#${CSS.escape(editorId)}`));
    const toggleBtn = /** @type {HTMLElement} */ (row.querySelector(`#${CSS.escape(toggleId)}`));

    const syncLocationBadges = () => {
      const inlineNow = Boolean(f.filePath && f.lineNumber);
      kindBadge.textContent = inlineNow ? "INLINE" : "GENERAL";
      locBadge.textContent = findingLocationLabel(f);
    };

    toggleBtn.addEventListener("click", () => {
      const nextExpanded = editorEl.hidden;
      if (nextExpanded) {
        state.expandedFindings.add(f.id);
      } else {
        state.expandedFindings.delete(f.id);
      }
      editorEl.hidden = !nextExpanded;
      snippetEl.hidden = nextExpanded;
      toggleBtn.textContent = nextExpanded ? "Done" : "Edit";
      toggleBtn.setAttribute("aria-expanded", String(nextExpanded));
    });

    row.querySelector(`#${CSS.escape(chkId)}`).addEventListener("change", (e) => {
      f.selected = /** @type {HTMLInputElement} */ (e.target).checked;
      updateSelectedCount();
    });
    row.querySelector(`#${CSS.escape(fileId)}`).addEventListener("input", (e) => {
      f.filePath = /** @type {HTMLInputElement} */ (e.target).value.trim() || null;
      state.dirtyReview = true;
      syncLocationBadges();
    });
    row.querySelector(`#${CSS.escape(lineId)}`).addEventListener("input", (e) => {
      const n = Number(/** @type {HTMLInputElement} */ (e.target).value);
      f.lineNumber = Number.isInteger(n) && n > 0 ? n : null;
      state.dirtyReview = true;
      syncLocationBadges();
    });
    row.querySelector(`#${CSS.escape(sideId)}`).addEventListener("change", (e) => {
      f.isNewFile = /** @type {HTMLInputElement} */ (e.target).value !== "old";
      f.side = f.isNewFile ? "RIGHT" : "LEFT";
      state.dirtyReview = true;
    });
    row.querySelector(`#${CSS.escape(bodyId)}`).addEventListener("input", (e) => {
      f.content = /** @type {HTMLInputElement} */ (e.target).value;
      state.dirtyReview = true;
      snippetEl.textContent = findingSnippetText(f.content);
    });

    container.appendChild(row);
  }
  updateSelectedCount();
}

export function renderReviewDetail() {
  const rev = state.currentReview;
  if (!rev) {
    $("review-empty-card").hidden = false;
    $("review-detail").hidden = true;
    return;
  }
  $("review-empty-card").hidden = true;
  $("review-detail").hidden = false;

  const isGithub = rev.provider === "github";
  const headerPrefix =
    isGithub && rev.repo && rev.prNumber
      ? `${rev.repo} #${rev.prNumber}`
      : rev.revisionId;
  $("review-title").textContent = `${headerPrefix}${rev.title ? `: ${rev.title}` : ""}`;
  const last = rev.lastPosted
    ? ` | Last ${rev.lastPosted.mode} at ${rev.lastPosted.at} (${rev.lastPosted.inlineCount} inline)`
    : "";
  $("review-meta").textContent = `Created ${rev.createdAt}${last}`;
  $("review-diff-badge").textContent = isGithub
    ? rev.commitId
      ? `SHA ${rev.commitId.slice(0, 7)}`
      : "GitHub PR"
    : rev.diffId
      ? `Diff ${rev.diffId}`
      : "Diff unknown";
  const link = $("review-uri-link");
  const safeUri =
    typeof rev.uri === "string" && /^https?:\/\//i.test(rev.uri.trim())
      ? rev.uri.trim()
      : "";
  if (safeUri) {
    link.href = safeUri;
    link.textContent = isGithub ? "Open in GitHub" : "Open in Phabricator";
    link.hidden = false;
  } else {
    link.hidden = true;
  }
  $("review-post-heading").textContent = isGithub
    ? "Post to GitHub PR"
    : "Send Drafts to Phabricator";
  $("review-post-help").textContent = isGithub
    ? "Pending Review saves a private draft review on GitHub (requires no existing pending review on this PR). Publish submits the review publicly via gh CLI."
    : "Phabricator Conduit creates inline comments as private drafts only (the API cannot publish inlines directly). Send drafts here, then open Phabricator and click Submit.";
  $("review-gh-event-wrap").hidden = !isGithub;
  $("btn-post-drafts").textContent = isGithub
    ? "Save as GitHub Pending Review"
    : "Send Inline Drafts to Phabricator";
  $("btn-post-publish").hidden = !isGithub;
  $("btn-post-publish").textContent = "Post & Publish to GitHub";
  $("review-overview").value = rev.overview || "";
  const notice = $("review-rereview-notice");
  if (rev.reviewStatus?.stale) {
    const newFiles = rev.reviewStatus.newFiles || [];
    const newFilesNote = newFiles.length
      ? ` ${newFiles.length} file(s) changed since the review was last generated and have no findings yet: ${newFiles.join(", ")}.`
      : "";
    setResultBox(
      notice,
      "warn",
      `This ${isGithub ? "PR" : "Differential"} has a newer ${isGithub ? "commit" : "diff"} than when these findings were generated. Per-finding status badges show the re-review heuristic below.${newFilesNote}`
    );
  } else {
    notice.hidden = true;
  }
  $("review-delete-confirm").hidden = true;
  $("review-publish-confirm").hidden = true;
  $("review-post-result").hidden = true;
  $("review-general-wrap").hidden = true;

  renderFindings();
}

export async function loadReviews() {
  const data = await apiJson("/api/reviews");
  state.reviews = data.reviews || [];
  renderReviewsList();
  if (state.reviews.length > 0 && !state.currentReview) {
    await selectReview(state.reviews[0].revisionId, { keepBanner: true });
  } else if (state.reviews.length === 0) {
    state.currentReview = null;
    renderReviewDetail();
  }
}

export async function selectReview(revisionId, opts = {}) {
  if (!opts.keepBanner) {
    $("reviews-banner").hidden = true;
  }
  const prevId = state.currentReview?.revisionId;
  if (prevId !== revisionId) {
    state.expandedFindings.clear();
  }
  const data = await apiJson(
    `/api/reviews/${encodeURIComponent(revisionId)}?refresh=1`
  );
  state.currentReview = data;
  state.dirtyReview = false;
  renderReviewsList();
  renderReviewDetail();
}

export async function deleteCurrentReview() {
  if (!state.currentReview) return;
  const revId = state.currentReview.revisionId;
  const banner = $("reviews-banner");
  try {
    await apiJson(`/api/reviews/${encodeURIComponent(revId)}`, {
      method: "DELETE",
    });
    state.currentReview = null;
    state.dirtyReview = false;
    await loadReviews();
    setResultBox(banner, "ok", `Deleted local review file for ${revId}.`);
  } catch (err) {
    setResultBox($("review-post-result"), "err", err.message);
  }
}

export async function saveCurrentReview() {
  if (!state.currentReview) return;
  $("reviews-banner").hidden = true;
  const box = $("review-post-result");
  try {
    const updated = await apiJson(
      `/api/reviews/${encodeURIComponent(state.currentReview.revisionId)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          overview: $("review-overview").value,
          findings: state.currentReview.findings,
        }),
      }
    );
    state.currentReview = updated;
    state.dirtyReview = false;
    await loadReviews();
    renderReviewDetail();
    setResultBox(box, "ok", `Saved edits for ${updated.revisionId}.`);
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

export function openPublishConfirm() {
  if (!state.currentReview) return;
  const rev = state.currentReview;
  const selected = rev.findings.filter((f) => f.selected);
  const inlineCount = selected.filter((f) => f.filePath && f.lineNumber).length;
  const generalCount = selected.length - inlineCount;
  const withOv = $("review-include-overview").checked ? " + Overview" : "";
  const targetLabel =
    rev.provider === "github" && rev.repo && rev.prNumber
      ? `${rev.repo}#${rev.prNumber} (${$("review-gh-event").value})`
      : rev.revisionId;
  const editedSinceDraft = findEditedSinceDraft(rev);
  const editWarning = editedSinceDraft.length
    ? ` WARNING: ${editedSinceDraft.length} finding(s) were edited after being drafted (${editedSinceDraft.map((f) => findingLocationLabel(f)).join(", ")}) - the old draft text is still attached on Phabricator and will publish alongside your edit unless you re-draft first.`
    : "";
  $("review-publish-summary").textContent =
    `Publish ${inlineCount} inline comment(s) and ${generalCount} general note(s)${withOv} to ${targetLabel}? Local file will be removed once published.${editWarning}`;
  $("review-publish-confirm").hidden = false;
}

export async function postReview(mode) {
  if (!state.currentReview) return;
  const rev = state.currentReview;
  const revId = rev.revisionId;
  const isGithub = rev.provider === "github";
  const targetLabel = isGithub ? "GitHub" : "Phabricator";
  const banner = $("reviews-banner");
  banner.hidden = true;
  const box = $("review-post-result");
  const generalWrap = $("review-general-wrap");
  generalWrap.hidden = true;
  setResultBox(
    box,
    "info",
    mode === "draft"
      ? `Saving draft review to ${targetLabel}...`
      : `Publishing review to ${targetLabel}...`
  );

  try {
    const payload = {
      mode,
      overview: $("review-overview").value,
      includeOverview: $("review-include-overview").checked,
      findings: rev.findings,
    };
    if (isGithub && mode === "publish") {
      payload.event = $("review-gh-event").value;
    }

    const res = await apiJson(
      `/api/reviews/${encodeURIComponent(revId)}/post`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );

    if (!res.ok) {
      if (res.review) {
        state.currentReview = res.review;
        state.dirtyReview = false;
        await loadReviews();
      }
      const failedDesc = (res.inlineFailed || [])
        .map((x) => `${x.filePath}:${x.lineNumber} (${x.error})`)
        .join("; ");
      setResultBox(
        box,
        "err",
        `${res.error || "Failed to post some comments."} ${failedDesc}`
      );
      return;
    }

    if (res.deleted) {
      state.currentReview = null;
      state.dirtyReview = false;
      await loadReviews();
      setResultBox(
        banner,
        "ok",
        `Published ${res.inlinePosted.length} inline comment(s) and general review to ${revId}, and removed the local review file.`
      );
      return;
    }

    if (res.review) {
      state.currentReview = res.review;
      state.dirtyReview = false;
      await loadReviews();
    }

    if (isGithub) {
      setResultBox(
        box,
        "ok",
        `Saved GitHub pending review with ${res.inlinePosted.length} inline comment(s). Open GitHub to verify and submit.`
      );
    } else {
      const newlySent = (res.inlinePosted || []).filter((x) => !x.alreadyPosted).length;
      const skipped = (res.inlinePosted || []).length - newlySent;
      const summary =
        skipped > 0
          ? `Sent ${newlySent} new inline draft(s) (${skipped} already drafted) to ${revId}. Open Phabricator to review line placement and click Submit.`
          : `Sent ${newlySent} inline draft(s) to ${revId}. Open Phabricator to review line placement and click Submit.`;
      setResultBox(box, "ok", summary);
      const safeUri =
        typeof rev.uri === "string" && /^https?:\/\//i.test(rev.uri.trim())
          ? rev.uri.trim()
          : "";
      if (safeUri) {
        const openLink = document.createElement("a");
        openLink.href = safeUri;
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.className = "btn btn-secondary btn-sm";
        openLink.style.marginLeft = "0.65rem";
        openLink.textContent = `Open ${revId} in Phabricator`;
        box.appendChild(openLink);
      }
    }
    if (res.generalText) {
      $("review-general-text").textContent = res.generalText;
      generalWrap.hidden = false;
    }
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

/**
 * Convenience action, not a security boundary: best-effort since authorship of the
 * reviewed PR/Differential isn't reliably checkable from here, so the button is
 * always shown. Seeds a new chat session with /xtack-god-mode address-review and
 * this review's findings, then switches to the Chat tab. It never sends: finding
 * text can carry PR-author content, so the user reads the prompt and presses Send.
 */
export async function addressReviewComments() {
  const rev = state.currentReview;
  if (!rev) return;
  const identifier =
    rev.provider === "github" && rev.repo && rev.prNumber
      ? `${rev.repo}#${rev.prNumber}`
      : rev.revisionId;
  const lines = rev.findings.map(
    (f) => `- [${f.level.toUpperCase()}] ${findingLocationLabel(f)}: ${f.title || f.id} - ${f.content}`
  );
  const summary = lines.length ? lines.join("\n") : "(no findings recorded)";
  const prompt = `/xtack-god-mode address-review ${identifier}\n\nReview findings summary:\n${summary}`;

  await createNewChatSession();
  const promptEl = $("chat-prompt");
  promptEl.value = prompt;
  state.activateTab?.("tab-chat");
  promptEl.focus();
  setResultBox(
    $("chat-turn-result"),
    "info",
    "Review findings were added to the message box. They can include PR author text: read the prompt, then press Send."
  );
}
