// The results grid: a virtual table that stays quick with hundreds of thousands of rows.
// Only the rows and columns on screen exist in the page; the rest is scroll space.
import { esc, sqlLiteral, quoteIdent } from "./api.js";
import { ICONS } from "./icons.js";

const ROW_H = 26;
const HEAD_H = 30;
// Browsers stop laying out an element a few tens of millions of pixels tall (about 1.3
// million rows). Past this height the scroll area is capped and scrolling is scaled so
// the scroll bar still covers every row.
const MAX_H = 10_000_000;
const OVERSCAN = 6;
const MIN_W = 48;
const MAX_AUTO_W = 420;
const NUMERIC_RE = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

let measureCtx = null;
function textWidth(text, font) {
  measureCtx ||= document.createElement("canvas").getContext("2d");
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

/** One line of a value for a cell (the full value is still what gets copied). */
function cellText(v) {
  let s = typeof v === "string" ? v : String(v);
  if (s.length > 400) s = s.slice(0, 400) + "…";
  return s.indexOf("\n") < 0 && s.indexOf("\t") < 0 ? s : s.replace(/\r?\n/g, " ↵ ").replace(/\t/g, " ");
}

export class Grid {
  /**
   * @param host element to fill
   * @param data { columns: [{name, ty, numeric}], rows: [[…]] }
   * @param opts { onSelection(info), onView(value, column), onMenu(event, grid), nullText }
   */
  constructor(host, data, opts = {}) {
    this.host = host;
    this.columns = data.columns;
    this.rows = data.rows;
    this.opts = opts;
    this.view = null; // row indexes after filter + sort (null = all rows, in order)
    this.sort = null; // { col, dir: 1 | -1 }
    this.filterText = "";
    this.sel = null; // { ar, ac, fr, fc }: anchor and focus, in view coordinates
    // Modify mode (see setPlan): which columns can be edited, cells changed so far, the
    // cell being typed in. `opts.rowState(row)` says which rows are "new" or "deleted".
    this.plan = null;
    this.marks = opts.marks || new WeakMap(); // row -> Set of changed column indexes
    this.editing = null;
    this.numeric = this.columns.map((c, i) => (c.numeric == null ? this.sniffNumeric(i) : c.numeric));
    this.widths = this.columns.map((c, i) => this.autoWidth(i));
    this.build();
  }

  /** Rows in view. */
  get dataCount() {
    return this.view ? this.view.length : this.rows.length;
  }
  get count() {
    return this.dataCount;
  }
  row(i) {
    return this.rows[this.view ? this.view[i] : i];
  }
  /** "new" (waiting to be inserted), "deleted" (waiting to be deleted) or undefined. */
  stateOf(row) {
    return this.opts.rowState?.(row);
  }

  /** A column with no declared type counts as numeric when its values all look like numbers. */
  sniffNumeric(c) {
    let seen = 0;
    for (let r = 0; r < this.rows.length && seen < 200; r++) {
      const v = this.rows[r][c];
      if (v == null) continue;
      if (typeof v !== "number" && !(typeof v === "string" && v.length < 40 && NUMERIC_RE.test(v))) return false;
      seen++;
    }
    return seen > 0;
  }

  fonts() {
    const cs = getComputedStyle(this.host);
    const family = cs.getPropertyValue("--font").trim() || "sans-serif";
    return { cell: `13px ${family}`, head: `600 12px ${family}` };
  }

  autoWidth(c) {
    const f = this.fonts();
    let w = textWidth(this.columns[c].name || "", f.head) + 40;
    const n = Math.min(this.rows.length, 300);
    for (let r = 0; r < n; r++) {
      const v = this.rows[r][c];
      const cw = textWidth(v == null ? "NULL" : cellText(v).slice(0, 80), f.cell) + 22;
      if (cw > w) w = cw;
      if (w >= MAX_AUTO_W) break;
    }
    return Math.max(MIN_W, Math.min(MAX_AUTO_W, Math.ceil(w)));
  }

  build() {
    this.host.innerHTML = `<div class="grid" tabindex="0"><div class="g-canvas"><div class="g-head"></div><div class="g-rows"></div></div></div>`;
    this.el = this.host.firstElementChild;
    this.canvas = this.el.firstElementChild;
    this.headEl = this.canvas.children[0];
    this.rowsEl = this.canvas.children[1];
    this.layout();
    let raf = 0;
    this.el.addEventListener("scroll", () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        this.render();
      });
    });
    this.resizeObs = new ResizeObserver(() => this.render());
    this.resizeObs.observe(this.el);
    this.el.addEventListener("mousedown", (e) => this.onMouseDown(e));
    this.el.addEventListener("dblclick", (e) => this.onDblClick(e));
    this.el.addEventListener("keydown", (e) => this.onKey(e));
    this.el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const cell = e.target.closest(".g-c");
      if (cell && !this.inSelection(+cell.dataset.r, +cell.dataset.c)) this.select(+cell.dataset.r, +cell.dataset.c);
      this.opts.onMenu?.(e, this);
    });
  }

  destroy() {
    this.resizeObs?.disconnect();
    this.host.innerHTML = "";
  }

  focus() {
    this.el.focus({ preventScroll: true });
  }

  /** Column offsets and the scroll area's size. */
  layout() {
    this.numW = 22 + String(Math.max(this.count, 1)).length * 8;
    this.lefts = [];
    let x = this.numW;
    for (const w of this.widths) {
      this.lefts.push(x);
      x += w;
    }
    this.totalW = x;
    this.canvas.style.width = this.totalW + "px";
    this.canvas.style.height = HEAD_H + Math.min(this.count * ROW_H, MAX_H) + "px";
    this.render();
  }

  /** How many times faster than the scroll bar the rows move (1 unless the area is capped). */
  scrollScale() {
    const full = this.count * ROW_H;
    if (full <= MAX_H) return 1;
    const view = Math.max(1, this.el.clientHeight - HEAD_H);
    return (full - view) / (MAX_H - view);
  }

  /** Where the top of the view is, in rows' true positions. */
  viewTop() {
    return this.el.scrollTop * this.scrollScale();
  }

  /** How far rows are drawn above their true position, so they land in the capped area. */
  shift() {
    return Math.round(this.viewTop() - this.el.scrollTop);
  }

  /** First and last column on screen. */
  colRange() {
    const left = this.el.scrollLeft + this.numW, right = this.el.scrollLeft + this.el.clientWidth;
    const n = this.columns.length;
    let a = 0;
    while (a < n - 1 && this.lefts[a] + this.widths[a] < left) a++;
    let b = a;
    while (b < n - 1 && this.lefts[b] + this.widths[b] < right) b++;
    return [Math.max(0, a - 1), Math.min(n - 1, b + 1)];
  }

  render() {
    const n = this.columns.length;
    if (!n) return;
    const [c1, c2] = this.colRange();
    const padL = this.lefts[c1] - this.numW;
    const padR = this.totalW - (this.lefts[c2] + this.widths[c2]);
    const pad = (w) => (w > 0 ? `<div class="g-pad" style="width:${w}px"></div>` : "");

    // Header
    let h = `<div class="g-hc g-corner" style="width:${this.numW}px" title="Select all"></div>${pad(padL)}`;
    for (let c = c1; c <= c2; c++) {
      const col = this.columns[c];
      const sorted = this.sort?.col === c ? (this.sort.dir > 0 ? "up" : "down") : "";
      h += `<div class="g-hc${this.numeric[c] ? " num" : ""}${sorted ? " sorted" : ""}" data-c="${c}" style="width:${this.widths[c]}px" title="${esc(col.name)}${col.ty ? " · " + esc(col.ty) : ""}"><span class="g-hn">${esc(col.name) || "&nbsp;"}</span>${sorted ? `<span class="g-sort">${sorted === "up" ? ICONS.sortUp : ICONS.sortDown}</span>` : ""}<span class="g-rs" data-c="${c}"></span></div>`;
    }
    this.headEl.innerHTML = h + pad(padR);

    // Rows
    const top = this.viewTop();
    const shift = this.shift();
    const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
    const last = Math.min(this.count - 1, Math.ceil((top + this.el.clientHeight) / ROW_H) + OVERSCAN);
    const s = this.range();
    const nullText = esc(this.opts.nullText ?? "NULL");
    let out = "";
    for (let r = first; r <= last; r++) {
      const row = this.row(r);
      const rowSel = s && r >= s.r1 && r <= s.r2;
      const state = this.stateOf(row);
      const draft = state === "new";
      const marks = this.marks.get(row);
      out += `<div class="g-r${r % 2 ? " alt" : ""}${draft ? " draft" : ""}${state === "deleted" ? " deleted" : ""}" style="top:${HEAD_H + r * ROW_H - shift}px"><div class="g-n${rowSel ? " sel" : ""}" data-r="${r}" style="width:${this.numW}px"${draft ? ' title="New row: added when you apply"' : state === "deleted" ? ' title="Deleted when you apply"' : ""}>${draft ? "+" : r + 1}</div>${pad(padL)}`;
      for (let c = c1; c <= c2; c++) {
        const v = row[c];
        let cls = "g-c";
        if (this.numeric[c]) cls += " num";
        if (rowSel && c >= s.c1 && c <= s.c2) cls += " sel";
        if (this.sel && r === this.sel.fr && c === this.sel.fc) cls += " cur";
        if (marks?.has(c)) cls += " edited";
        if (this.plan && !this.canEdit(row, c)) cls += " ro";
        if (draft && v === undefined) {
          out += `<div class="${cls} null" data-r="${r}" data-c="${c}" style="width:${this.widths[c]}px">${this.canEdit(row, c) ? "default" : ""}</div>`;
          continue;
        }
        out += v == null ? `<div class="${cls} null" data-r="${r}" data-c="${c}" style="width:${this.widths[c]}px">${nullText}</div>` : `<div class="${cls}" data-r="${r}" data-c="${c}" style="width:${this.widths[c]}px">${esc(cellText(v))}</div>`;
      }
      out += pad(padR) + "</div>";
    }
    if (!this.count) out = `<div class="g-empty" style="top:${HEAD_H}px">${this.filterText ? "No rows match the filter" : "No rows"}</div>`;
    this.rowsEl.innerHTML = out;
  }

  /* ---- Selection ---- */
  range() {
    if (!this.sel) return null;
    const { ar, ac, fr, fc } = this.sel;
    return { r1: Math.min(ar, fr), r2: Math.max(ar, fr), c1: Math.min(ac, fc), c2: Math.max(ac, fc) };
  }
  inSelection(r, c) {
    const s = this.range();
    return !!s && r >= s.r1 && r <= s.r2 && c >= s.c1 && c <= s.c2;
  }
  select(r, c, extend = false) {
    if (!this.count) return;
    r = Math.max(0, Math.min(this.count - 1, r));
    c = Math.max(0, Math.min(this.columns.length - 1, c));
    this.sel = extend && this.sel ? { ...this.sel, fr: r, fc: c } : { ar: r, ac: c, fr: r, fc: c };
    this.afterSelect();
  }
  selectRows(r, extend = false) {
    const last = this.columns.length - 1;
    this.sel = extend && this.sel ? { ar: this.sel.ar, ac: 0, fr: r, fc: last } : { ar: r, ac: 0, fr: r, fc: last };
    this.afterSelect(false);
  }
  selectAll() {
    if (!this.count) return;
    this.sel = { ar: 0, ac: 0, fr: this.count - 1, fc: this.columns.length - 1 };
    this.afterSelect(false);
  }
  afterSelect(reveal = true) {
    if (reveal) this.reveal(this.sel.fr, this.sel.fc);
    this.render();
    this.opts.onSelection?.(this.selectionInfo());
  }
  reveal(r, c) {
    const el = this.el;
    const y = r * ROW_H, top = this.viewTop(), scale = this.scrollScale();
    if (y < top) el.scrollTop = y / scale;
    else if (y + ROW_H > top + el.clientHeight - HEAD_H) el.scrollTop = Math.ceil((y + ROW_H - (el.clientHeight - HEAD_H)) / scale);
    const x = this.lefts[c], w = this.widths[c];
    if (x - this.numW < el.scrollLeft) el.scrollLeft = x - this.numW;
    else if (x + w > el.scrollLeft + el.clientWidth) el.scrollLeft = x + w - el.clientWidth;
  }
  /** What the status bar says about the selection (with a sum when it's all numbers). */
  selectionInfo() {
    const s = this.range();
    if (!s) return null;
    const rows = s.r2 - s.r1 + 1, cols = s.c2 - s.c1 + 1;
    const info = { rows, cols, cells: rows * cols };
    if (info.cells > 1 && info.cells <= 200000) {
      let sum = 0, cnt = 0, ok = true;
      outer: for (let r = s.r1; r <= s.r2; r++) {
        const row = this.row(r);
        for (let c = s.c1; c <= s.c2; c++) {
          const v = row[c];
          if (v == null) continue;
          if (typeof v === "number" || (this.numeric[c] && NUMERIC_RE.test(v))) {
            sum += Number(v);
            cnt++;
          } else {
            ok = false;
            break outer;
          }
        }
      }
      if (ok && cnt > 1) Object.assign(info, { sum, avg: sum / cnt, numbers: cnt });
    }
    return info;
  }

  onMouseDown(e) {
    if (e.button !== 0) return;
    const rs = e.target.closest(".g-rs");
    if (rs) return this.startResize(e, +rs.dataset.c);
    const hc = e.target.closest(".g-hc");
    if (hc) {
      if (hc.classList.contains("g-corner")) this.selectAll();
      else this.toggleSort(+hc.dataset.c);
      return;
    }
    const numCell = e.target.closest(".g-n");
    const cell = e.target.closest(".g-c");
    if (!numCell && !cell) return;
    e.preventDefault();
    this.focus();
    if (cell && e.detail === 2) {
      // Second click of a double-click. (The first one redrew the rows, so the browser's
      // own "dblclick" event never lands on a cell.)
      const r = +cell.dataset.r, c = +cell.dataset.c;
      // In Modify mode it edits the cell. Otherwise it only selects it: the whole value
      // is a deliberate step away (Enter, or View Value in the menu).
      this.select(r, c);
      if (this.plan && this.canEdit(this.row(r), c)) this.startEdit(r, c);
      return;
    }
    const whole = !!numCell;
    if (whole) this.selectRows(+numCell.dataset.r, e.shiftKey);
    else this.select(+cell.dataset.r, +cell.dataset.c, e.shiftKey);
    // Drag to extend.
    const move = (ev) => {
      const t = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".g-c, .g-n");
      if (!t || !this.el.contains(t)) return;
      const r = +t.dataset.r;
      if (whole) {
        if (r !== this.sel.fr) this.selectRows(r, true);
      } else if (t.classList.contains("g-c")) {
        const c = +t.dataset.c;
        if (r !== this.sel.fr || c !== this.sel.fc) this.select(r, c, true);
      }
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  onDblClick(e) {
    const rs = e.target.closest(".g-rs");
    if (rs) {
      // Fit the column to its contents.
      const c = +rs.dataset.c;
      this.widths[c] = this.autoWidth(c);
      return this.layout();
    }
    // (Cells: see onMouseDown.)
  }

  /* ---- Modify mode ---- */
  /**
   * Turn editing on (a plan from modify.js: which result columns map to table columns
   * and may be changed) or off (null).
   */
  setPlan(plan) {
    this.cancelEdit();
    this.plan = plan;
    this.layout();
  }

  canEdit(row, c) {
    const col = this.plan?.cols[c];
    const state = this.stateOf(row);
    return !!col && state !== "deleted" && (state === "new" ? col.insertable : col.editable);
  }

  /** Open the input over a cell. `typed`: the key that started it replaces the value. */
  startEdit(r, c, typed = null) {
    const row = this.row(r);
    if (!row || !this.canEdit(row, c)) return false;
    this.cancelEdit();
    this.select(r, c);
    const input = document.createElement("input");
    input.className = "g-edit" + (this.numeric[c] ? " num" : "");
    input.spellcheck = false;
    input.value = typed ?? (row[c] == null ? "" : String(row[c]));
    input.style.cssText = `left:${this.lefts[c]}px;top:${HEAD_H + r * ROW_H - this.shift()}px;width:${this.widths[c]}px;height:${ROW_H}px`;
    this.canvas.appendChild(input);
    this.editing = { r, c, row, input };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); this.commitEdit(); }
      else if (e.key === "Escape") { e.preventDefault(); this.cancelEdit(); }
      else if (e.key === "Tab") { e.preventDefault(); this.commitEdit(e.shiftKey ? -1 : 1); }
    });
    input.addEventListener("mousedown", (e) => e.stopPropagation());
    input.addEventListener("dblclick", (e) => e.stopPropagation());
    input.addEventListener("blur", () => this.commitEdit());
    input.focus();
    if (typed == null) input.select();
    return true;
  }

  cancelEdit() {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    ed.input.remove();
    this.focus();
  }

  /** Take what was typed (through onEdit, which keeps it until it is applied). */
  commitEdit(move = 0) {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    const text = ed.input.value;
    ed.input.remove();
    this.focus();
    const col = this.plan?.cols[ed.c];
    if (col) {
      const value = this.opts.parse ? this.opts.parse(text, col) : text;
      const old = ed.row[ed.c];
      // (An untouched cell of a new row is `undefined`: the column's default. Leaving it
      // empty keeps it that way.)
      if ((old == null) !== (value == null) || (old != null && String(old) !== String(value))) {
        this.opts.onEdit?.(ed.row, ed.c, value);
      }
    }
    if (move) this.select(ed.r, ed.c + move);
  }

  /** The first cell worth typing in for a new row (not one the server fills in). */
  firstEditable(row) {
    const first = this.plan ? this.plan.cols.findIndex((c, i) => c && this.canEdit(row, i) && !/\bIDENTITY\b|serial/i.test(c.ty)) : -1;
    return Math.max(0, first);
  }

  /** Widen a column whose contents grew (never narrows what the user set). */
  fitColumn(c) {
    const w = this.autoWidth(c);
    if (w > this.widths[c]) {
      this.widths[c] = w;
      this.layout();
    }
  }

  mark(row, c) {
    let set = this.marks.get(row);
    if (!set) this.marks.set(row, (set = new Set()));
    set.add(c);
  }
  unmark(row, c) {
    this.marks.get(row)?.delete(c);
  }

  /** The rows the selection covers. */
  selectedRows() {
    const s = this.range();
    if (!s) return [];
    const out = [];
    for (let r = s.r1; r <= Math.min(s.r2, this.dataCount - 1); r++) out.push(this.row(r));
    return out;
  }

  /** Rows were added or removed: recount, keeping the sort, the filter and the scroll position. */
  dataChanged() {
    this.rebuildView(false);
  }

  /** Bring a data row into view and select it. */
  showRow(row) {
    const idx = this.rows.indexOf(row);
    const r = this.view ? this.view.indexOf(idx) : idx;
    if (r >= 0) this.select(r, this.sel?.fc ?? 0);
  }

  /** Keys that only mean something in Modify mode. True if the key was used. */
  editKey(e) {
    const mod = e.ctrlKey || e.metaKey;
    const s = this.sel;
    const used = () => { e.preventDefault(); e.stopPropagation(); return true; };
    if (mod && !e.shiftKey && e.key.toLowerCase() === "z") {
      this.opts.onUndo?.();
      return used();
    }
    if (!s) return false;
    const row = this.row(s.fr);
    if (e.key === "F2" || e.key === "Enter") {
      if (!this.canEdit(row, s.fc)) return false;
      this.startEdit(s.fr, s.fc);
      return used();
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      const r = this.range();
      const wholeRows = r.c1 === 0 && r.c2 === this.columns.length - 1 && this.columns.length > 1;
      if (e.key === "Delete" && wholeRows && !mod) {
        this.opts.onDelete?.(this.selectedRows());
        return used();
      }
      if (e.key === "Delete" && mod && this.canEdit(row, s.fc)) {
        // Ctrl+Delete: set the cell to NULL.
        if (row[s.fc] !== null) this.opts.onEdit?.(row, s.fc, null);
        return used();
      }
      return false;
    }
    if (e.key.length === 1 && !mod && !e.altKey && this.canEdit(row, s.fc)) {
      this.startEdit(s.fr, s.fc, e.key);
      return used();
    }
    return false;
  }

  viewCell(r, c) {
    this.opts.onView?.(this.row(r)[c], this.columns[c]);
  }

  onKey(e) {
    const mod = e.ctrlKey || e.metaKey;
    const s = this.sel;
    const page = Math.max(1, Math.floor((this.el.clientHeight - HEAD_H) / ROW_H) - 1);
    const go = (r, c) => {
      e.preventDefault();
      e.stopPropagation();
      if (!s) this.select(0, 0);
      else this.select(r, c, e.shiftKey);
    };
    const fr = s?.fr ?? 0, fc = s?.fc ?? 0;
    if (this.plan && this.editKey(e)) return;
    switch (e.key) {
      case "ArrowDown": return go(mod ? this.count - 1 : fr + 1, fc);
      case "ArrowUp": return go(mod ? 0 : fr - 1, fc);
      case "ArrowRight": return go(fr, mod ? this.columns.length - 1 : fc + 1);
      case "ArrowLeft": return go(fr, mod ? 0 : fc - 1);
      case "PageDown": return go(fr + page, fc);
      case "PageUp": return go(fr - page, fc);
      case "Home": return go(mod ? 0 : fr, 0);
      case "End": return go(mod ? this.count - 1 : fr, this.columns.length - 1);
      case "Enter":
        if (s) {
          e.preventDefault();
          this.viewCell(s.fr, s.fc);
        }
        return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      e.stopPropagation();
      this.selectAll();
    } else if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      e.stopPropagation();
      this.opts.onCopy?.(e.shiftKey);
    }
  }

  /* ---- Columns ---- */
  startResize(e, c) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX, startW = this.widths[c];
    document.body.classList.add("col-resizing");
    const move = (ev) => {
      this.widths[c] = Math.max(MIN_W, startW + ev.clientX - startX);
      this.layout();
    };
    const up = () => {
      document.body.classList.remove("col-resizing");
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  /** Click a header: ascending, then descending, then back to the server's order. */
  toggleSort(c) {
    if (this.sort?.col !== c) this.sort = { col: c, dir: 1 };
    else if (this.sort.dir === 1) this.sort = { col: c, dir: -1 };
    else this.sort = null;
    this.rebuildView();
  }

  setFilter(text) {
    this.filterText = text.trim().toLowerCase();
    this.rebuildView();
  }

  rebuildView(reset = true) {
    const q = this.filterText;
    let idx = null;
    if (q) {
      idx = [];
      for (let r = 0; r < this.rows.length; r++) {
        const row = this.rows[r];
        // A row being added stays in sight whatever the filter says.
        if (this.stateOf(row) === "new") {
          idx.push(r);
          continue;
        }
        for (let c = 0; c < row.length; c++) {
          const v = row[c];
          if (v != null && String(v).toLowerCase().includes(q)) {
            idx.push(r);
            break;
          }
        }
      }
    }
    if (this.sort) {
      const { col, dir } = this.sort;
      idx ||= Array.from({ length: this.rows.length }, (_, i) => i);
      const rows = this.rows;
      const numeric = this.numeric[col];
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
      idx.sort((a, b) => {
        const x = rows[a][col], y = rows[b][col];
        if (x == null || y == null) return x == null ? (y == null ? a - b : 1) : -1; // NULLs last, either way
        let d;
        if (numeric) d = Number(x) - Number(y);
        else if (typeof x === "number" && typeof y === "number") d = x - y;
        else d = collator.compare(String(x), String(y));
        return d ? d * dir : a - b;
      });
    }
    this.view = idx;
    if (reset) {
      this.sel = null;
      this.el.scrollTop = 0;
      this.opts.onSelection?.(null);
    } else if (this.sel && Math.max(this.sel.ar, this.sel.fr) >= this.count) {
      this.sel = null;
      this.opts.onSelection?.(null);
    }
    this.layout();
    this.opts.onView2?.(this.dataCount);
  }

  /* ---- Copy and export ---- */
  /** The selection as tab-separated text (one cell: its exact value). */
  copyText(withHeaders = false) {
    const s = this.range();
    if (!s) return "";
    if (s.r1 === s.r2 && s.c1 === s.c2 && !withHeaders) {
      const v = this.row(s.r1)[s.c1];
      return v == null ? "" : String(v);
    }
    const clean = (v) => (v == null ? "NULL" : String(v).replace(/\t/g, " ").replace(/\r?\n/g, " "));
    const lines = [];
    if (withHeaders) lines.push(this.columns.slice(s.c1, s.c2 + 1).map((c) => clean(c.name)).join("\t"));
    for (let r = s.r1; r <= s.r2; r++) lines.push(this.row(r).slice(s.c1, s.c2 + 1).map(clean).join("\t"));
    return lines.join("\n");
  }

  /** The selected rows as INSERT statements. */
  copyInserts(kind, table = "table_name") {
    const s = this.range();
    if (!s) return "";
    return this.inserts(kind, table, s.r1, s.r2, s.c1, s.c2);
  }

  inserts(kind, table, r1, r2, c1, c2) {
    const cols = this.columns.slice(c1, c2 + 1).map((c) => quoteIdent(kind, c.name)).join(", ");
    const lines = [];
    for (let r = r1; r <= r2; r++) {
      const row = this.row(r);
      const vals = [];
      for (let c = c1; c <= c2; c++) vals.push(sqlLiteral(row[c], this.numeric[c]));
      lines.push(`INSERT INTO ${table} (${cols}) VALUES (${vals.join(", ")});`);
    }
    return lines.join("\n");
  }

  /** Everything in view (after filter and sort), for a spreadsheet: names, which columns are numbers, the rows. */
  exportTable() {
    const rows = [];
    for (let r = 0; r < this.dataCount; r++) rows.push(this.row(r).map((v) => v ?? null));
    return { columns: this.columns.map((c) => c.name), numeric: this.numeric.map(Boolean), rows };
  }

  /** Everything in view (after filter and sort) as csv | tsv | json | sql. */
  exportText(format, kind) {
    const n = this.dataCount, cols = this.columns;
    if (format === "sql") return this.inserts(kind, "table_name", 0, n - 1, 0, cols.length - 1) + "\n";
    if (format === "json") {
      // Column names can repeat (joins): later ones get a number.
      const seen = {};
      const keys = cols.map((c) => {
        const base = c.name || "column";
        seen[base] = (seen[base] || 0) + 1;
        return seen[base] > 1 ? `${base}_${seen[base]}` : base;
      });
      const out = [];
      for (let r = 0; r < n; r++) {
        const row = this.row(r);
        const o = {};
        for (let c = 0; c < keys.length; c++) o[keys[c]] = row[c] ?? null;
        out.push(o);
      }
      return JSON.stringify(out, null, 2) + "\n";
    }
    const sep = format === "tsv" ? "\t" : ",";
    const q = (v) => {
      if (v == null) return "";
      const s = String(v);
      return s.includes(sep) || s.includes('"') || s.includes("\n") || s.includes("\r") ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [cols.map((c) => q(c.name)).join(sep)];
    for (let r = 0; r < n; r++) lines.push(this.row(r).map(q).join(sep));
    return lines.join("\r\n") + "\r\n";
  }
}
