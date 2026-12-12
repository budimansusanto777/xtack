// @ts-check
/** Lookup by id; typed loosely since callers use element-specific props. @type {(id: string) => any} */
export const $ = (id) => document.getElementById(id);

export function escapeHtml(raw) {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderSafeMarkdown(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  const html = [];
  let listTag = null;
  let inCode = false;
  let codeLines = [];

  const closeList = () => {
    if (listTag) {
      html.push(`</${listTag}>`);
      listTag = null;
    }
  };

  const flushCode = () => {
    if (inCode) {
      html.push(
        `<pre class="chat-code-block"><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`
      );
      inCode = false;
      codeLines = [];
    }
  };

  let tableRows = [];
  const flushTable = () => {
    if (tableRows.length === 0) return;
    const parseCells = (row) =>
      row
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());
    const isSep = (row) =>
      /^\|?[\s:-]+\|[\s|:-]*$/.test(row.trim()) && row.includes("-");

    if (tableRows.length >= 2 && isSep(tableRows[1])) {
      const headCells = parseCells(tableRows[0])
        .map((c) => `<th>${formatInline(c)}</th>`)
        .join("");
      const bodyRows = tableRows
        .slice(2)
        .map(
          (r) =>
            `<tr>${parseCells(r)
              .map((c) => `<td>${formatInline(c)}</td>`)
              .join("")}</tr>`
        )
        .join("");
      html.push(
        `<div class="chat-table-wrap"><table class="chat-table"><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`
      );
    } else {
      for (const r of tableRows) {
        html.push(`<p>${formatInline(r.trim())}</p>`);
      }
    }
    tableRows = [];
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      closeList();
      flushTable();
      if (inCode) {
        flushCode();
      } else {
        inCode = true;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      flushTable();
      continue;
    }
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 2) {
      closeList();
      tableRows.push(trimmed);
      continue;
    }
    flushTable();
    const heading = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = Math.min(4, heading[1].length);
      html.push(`<h${level}>${formatInline(heading[2])}</h${level}>`);
      continue;
    }
    const uBullet = trimmed.match(/^[-*]\s+(.*)$/);
    if (uBullet) {
      if (listTag !== "ul") {
        closeList();
        html.push("<ul>");
        listTag = "ul";
      }
      html.push(`<li>${formatInline(uBullet[1])}</li>`);
      continue;
    }
    const oBullet = trimmed.match(/^\d+\.\s+(.*)$/);
    if (oBullet) {
      if (listTag !== "ol") {
        closeList();
        html.push("<ol>");
        listTag = "ol";
      }
      html.push(`<li>${formatInline(oBullet[1])}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${formatInline(trimmed)}</p>`);
  }
  flushCode();
  flushTable();
  closeList();
  return html.join("\n");
}

export function formatInline(text) {
  const safe = escapeHtml(text);
  return safe
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\[([^\]]+)\]\((file:\/\/[^)\s]+)\)/g, "<code>$1</code>");
}

/**
 * Ask before an action replaces an editor that holds unsaved edits.
 * @param {boolean} dirty
 * @param {string} what Short noun for the prompt, e.g. "persona edits".
 * @returns {boolean} true when the caller may go ahead.
 */
export function confirmDiscardChanges(dirty, what) {
  return !dirty || window.confirm(`You have unsaved ${what}. Discard them?`);
}

export function setResultBox(el, kind, message) {
  el.hidden = false;
  el.className = `result-box ${kind}`;
  el.textContent = message;
}

export function formatDuration(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "-";
  if (minutes <= 0) return `Expired ${Math.abs(minutes)}m ago`;
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return hrs > 0 ? `${hrs}h ${mins}m remaining` : `${mins}m remaining`;
}

export function renderKvRows(el, rows) {
  el.innerHTML = rows
    .map(([k, v]) => {
      const valStr = String(v ?? "");
      const wide =
        k === "Detail" || k === "Credential File" || valStr.length > 52;
      return `<div class="${wide ? "kv-cell kv-cell-wide" : "kv-cell"}"><dt>${escapeHtml(
        k
      )}</dt><dd class="mono">${escapeHtml(valStr)}</dd></div>`;
    })
    .join("");
}

/**
 * Replace the children of `list` with one clickable button per item (the master list in
 * the Chat, Reviews, Roles, Playbooks, Presets, and Tickets tabs). Callers render their own
 * empty state. With the default `selectedAttr` each button is a listbox `role="option"`.
 * @template T
 * @param {HTMLElement} list
 * @param {T[]} items
 * @param {{
 *   className?: string,
 *   selectedAttr?: "aria-selected" | "aria-current",
 *   isSelected: (item: T) => boolean,
 *   html: (item: T) => string,
 *   onSelect: (item: T) => void,
 * }} opts
 */
export function renderSelectableList(
  list,
  items,
  { className = "role-item", selectedAttr = "aria-selected", isSelected, html, onSelect }
) {
  list.innerHTML = "";
  for (const item of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className;
    if (selectedAttr === "aria-selected") btn.setAttribute("role", "option");
    btn.setAttribute(selectedAttr, String(isSelected(item)));
    btn.innerHTML = html(item);
    btn.addEventListener("click", () => onSelect(item));
    list.appendChild(btn);
  }
}

/** `<option>` markup for a preset `<select>`: "Name (engine)". */
export function presetOptionsHtml(presets) {
  return presets
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(
          p.engine === "claude" ? "claude" : p.engine === "hybrid" ? "hybrid" : "agy"
        )})</option>`
    )
    .join("");
}
