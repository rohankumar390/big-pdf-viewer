// Viewer for very large PDFs. The file is read from disk in small pieces, only
// pages near the screen are drawn, and nothing is ever uploaded.
import * as pdfjs from "./vendor/pdf.min.js";
import { findMatches, normalizeQuery } from "./search.js";

const vendor = (path) => new URL(`vendor/${path}`, import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = vendor("pdf.worker.min.js");

const GAP = 12;                       // pixels between pages
const MIN_ZOOM = 0.2, MAX_ZOOM = 5;
const MAX_PIXELS = 8_000_000;         // upper limit for one drawn page
const CACHE_PIXELS = 25_000_000;      // drawn pixels kept in memory
const PRELOAD_PIXELS = 4_000_000;     // do not preload neighbours of bigger pages
const SEARCH_PARALLEL = 4;            // pages read at the same time

const $ = (id) => document.getElementById(id);
const viewer = $("viewer"), track = $("track"), thumb = $("thumb"), bubble = $("bubble");
const number = (n) => n.toLocaleString("en-US");

let pdf = null, loadingTask = null;
let count = 0, base = { w: 612, h: 792 };
let zoom = 1, fitted = true;
let topPage = 0, offset = 0, shiftX = 0;   // position: first visible page + pixels into it
let sizes = new Map();                     // page -> size in points
let views = new Map();                     // page -> its element and drawing state
let drawing = null, drawTimer = 0, framePending = false;
let search = null, searchId = 0, pendingMatch = null;

const setStatus = (text) => { $("status").textContent = text; };
const clamp = (value, low, high) => Math.max(low, Math.min(value, high));

// ------------------------------------------------------------ opening ----
class FileRange extends pdfjs.PDFDataRangeTransport {
  constructor(file, onError) {
    super(file.size, null);
    this.file = file;
    this.onError = onError;
  }
  async requestDataRange(begin, end) {
    try {
      const buffer = await this.file.slice(begin, end).arrayBuffer();
      this.onDataRange(begin, new Uint8Array(buffer));
    } catch {
      this.onError();
    }
  }
}

async function openFile(file) {
  if (!file) return;
  closeFile();
  setStatus(`Opening ${file.name}...`);
  const task = loadingTask = pdfjs.getDocument({
    range: new FileRange(file, () => setStatus("The file can no longer be read. Please open it again.")),
    disableAutoFetch: true,   // read only what is needed
    disableStream: true,
    rangeChunkSize: 262144,
    cMapUrl: vendor("cmaps/"),
    standardFontDataUrl: vendor("standard_fonts/"),
    wasmUrl: vendor("wasm/"),
    iccUrl: vendor("iccs/"),
  });
  task.onPassword = async (submit, reason) => {
    const password = await askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
    if (password === null) {
      if (task === loadingTask) { closeFile(); setStatus("Cancelled"); }
    } else submit(password);
  };
  try {
    const opened = await task.promise;
    const first = await opened.getPage(1);
    if (task !== loadingTask) return;
    const { width, height } = first.getViewport({ scale: 1 });
    pdf = opened;
    count = pdf.numPages;
    base = { w: width, h: height };
  } catch (error) {
    if (task !== loadingTask) return;   // replaced or cancelled
    closeFile();
    setStatus(error?.name === "InvalidPDFException"
      ? `${file.name} is not a valid PDF, or it is damaged.`
      : `Could not open ${file.name}: ${error?.message ?? error}`);
    return;
  }
  document.title = `${file.name} - Big PDF Viewer`;
  $("count").textContent = `/ ${number(count)}`;
  showDocument(true);
  setStatus("Ready");
  fitWidth();
  viewer.focus();
}

function closeFile() {
  clearSearch();
  drawing?.cancel();
  drawing = null;
  loadingTask?.destroy();
  loadingTask = pdf = null;
  count = topPage = offset = shiftX = 0;
  sizes = new Map();
  views = new Map();
  viewer.replaceChildren();
  $("count").textContent = "/ 0";
  $("page").value = $("find").value = "";
  document.title = "Big PDF Viewer";
  showDocument(false);
}

function showDocument(open) {
  $("welcome").hidden = open;
  viewer.hidden = track.hidden = !open;
  for (const id of ["page", "zoom-in", "zoom-out", "fit", "find", "whole", "previous", "next"]) {
    $(id).disabled = !open;
  }
}

function askPassword(wrong) {
  const dialog = $("password-dialog");
  $("password-label").textContent = wrong ? "Wrong password, try again" : "This PDF needs a password";
  $("password").value = "";
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close",
    () => resolve(dialog.returnValue === "ok" ? $("password").value : null), { once: true }));
}

// ----------------------------------------------------------- position ----
function pageSize(page) {
  const { w, h } = sizes.get(page) ?? base;
  return { w: w * zoom, h: h * zoom };
}
const step = (page) => pageSize(page).h + GAP;

function normalizePosition(height) {
  const back = () => {
    while (offset < 0 && topPage > 0) offset += step(--topPage);
  };
  back();
  while (topPage < count - 1 && offset >= step(topPage)) offset -= step(topPage++);
  let below = -offset;   // do not scroll past the last page
  for (let page = topPage; page < count && below < height; page++) below += step(page);
  if (below < height) {
    offset -= height - below;
    back();
  }
  offset = Math.max(0, offset);
}

function scrollBy(pixels, sideways = 0) {
  pendingMatch = null;
  offset += pixels;
  shiftX += sideways;
  refresh();
}

function goTo(page, pixels = 0) {
  pendingMatch = null;
  topPage = clamp(page, 0, count - 1);
  offset = pixels;
  refresh();
}

function setZoom(value) {
  value = clamp(value, MIN_ZOOM, MAX_ZOOM);
  if (!count || value === zoom) return;
  offset *= value / zoom;
  shiftX *= value / zoom;
  zoom = value;
  fitted = false;
  refresh();
}

function fitWidth() {
  shiftX = 0;
  setZoom((viewer.clientWidth - 2 * GAP) / base.w);
  fitted = true;
  refresh();
}

// ------------------------------------------------------------ drawing ----
function refresh() {
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(() => {
    framePending = false;
    if (count) layout();
  });
}

function layout() {
  const width = viewer.clientWidth, height = viewer.clientHeight;
  normalizePosition(height);
  const limit = Math.max(0, (pageSize(topPage).w - width) / 2 + GAP);
  shiftX = pageSize(topPage).w > width ? clamp(shiftX, -limit, limit) : 0;

  const visible = [];
  for (let page = topPage, y = -offset; page < count && y < height; page++) {
    const size = pageSize(page);
    const view = views.get(page) ?? createView(page);
    views.delete(page);
    views.set(page, view);   // newest last, for the cache
    const x = (width - size.w) / 2 - shiftX;
    view.element.hidden = false;
    view.element.style.cssText =
      `width:${size.w}px;height:${size.h}px;transform:translate(${Math.round(x)}px,${Math.round(y)}px);` +
      `--total-scale-factor:${zoom};--scale-round-x:1px;--scale-round-y:1px`;
    visible.push(page);
    y += size.h + GAP;
  }
  for (const [page, view] of views) if (!visible.includes(page)) view.element.hidden = true;
  for (const page of visible) drawMarks(page);

  trimCache(visible);
  updateScrollbar(visible.length);
  if (document.activeElement !== $("page")) $("page").value = topPage + 1;
  clearTimeout(drawTimer);
  drawTimer = setTimeout(drawNext, 30);   // skip pages that only fly past
}

function createView(page) {
  const element = document.createElement("div");
  element.className = "page";
  element.innerHTML = '<div class="note"></div>';
  element.firstChild.textContent = `Loading page ${number(page + 1)}...`;
  viewer.append(element);
  return { element, canvas: null, zoom: 0, failed: false, text: null, marksFor: 0, marks: [] };
}

function wantedPages() {
  const height = viewer.clientHeight, visible = [];
  for (let page = topPage, y = -offset; page < count && y < height; y += step(page++)) visible.push(page);
  const { w, h } = pageSize(topPage);
  if (w * h * devicePixelRatio ** 2 <= PRELOAD_PIXELS) {
    visible.push(visible.at(-1) + 1, visible[0] - 1);
  }
  return visible.filter((page) => page >= 0 && page < count);
}

async function drawNext() {
  if (!pdf) return;
  const wanted = wantedPages();
  if (drawing) {
    if (!wanted.includes(drawing.page) || drawing.zoom !== zoom) drawing.cancel();
    return;   // runs again when the current page is finished
  }
  const page = wanted.find((p) => {
    const view = views.get(p);
    return !view || (!view.failed && view.zoom !== zoom);
  });
  if (page === undefined) return;
  const job = drawing = {
    page, zoom, cancelled: false, render: null,
    cancel() { this.cancelled = true; this.render?.cancel(); },
  };
  let view = views.get(page);
  if (!view) {
    view = createView(page);
    view.element.hidden = true;
    views.set(page, view);
  }
  try {
    await drawPage(view, job);
  } catch (error) {
    if (!job.cancelled) {
      console.warn(`Page ${page + 1}:`, error);
      view.failed = true;
      view.element.querySelector(".note").textContent = `Page ${number(page + 1)} could not be displayed`;
    }
  }
  if (drawing === job) {
    drawing = null;
    refresh();
  }
}

async function drawPage(view, job) {
  const proxy = await pdf.getPage(job.page + 1);
  if (job.cancelled) return;
  const points = proxy.getViewport({ scale: 1 });
  sizes.set(job.page, { w: points.width, h: points.height });
  const scale = Math.min(job.zoom * devicePixelRatio,
    Math.sqrt(MAX_PIXELS / (points.width * points.height)));
  const viewport = proxy.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  job.render = proxy.render({ canvas, viewport });
  await job.render.promise;
  if (job.cancelled) return;
  if (view.canvas) {
    view.canvas.replaceWith(canvas);
    view.canvas.width = 0;   // release its memory now
  } else view.element.prepend(canvas);
  view.canvas = canvas;
  view.zoom = job.zoom;
  view.element.querySelector(".note")?.remove();

  if (!view.text) {
    const content = await proxy.getTextContent();
    if (job.cancelled) return;
    const container = document.createElement("div");
    container.className = "textLayer";
    const layer = new pdfjs.TextLayer({
      textContentSource: content, container, viewport: proxy.getViewport({ scale: job.zoom }),
    });
    await layer.render();
    if (job.cancelled) return;
    canvas.after(container);
    view.text = { items: content.items, spans: layer.textDivs };
  }
  proxy.cleanup();
}

function trimCache(visible) {
  const pixels = (view) => (view.canvas ? view.canvas.width * view.canvas.height : 0);
  let total = 0;
  for (const view of views.values()) total += pixels(view);
  for (const [page, view] of views) {
    if (total <= CACHE_PIXELS && views.size <= visible.length + 30) break;
    const near = page >= visible[0] - 1 && page <= visible.at(-1) + 1;
    if (near || drawing?.page === page) continue;
    total -= pixels(view);
    if (view.canvas) view.canvas.width = 0;
    view.element.remove();
    views.delete(page);
  }
}

// ---------------------------------------------------------- scrollbar ----
function updateScrollbar(visibleCount) {
  const room = track.clientHeight - thumb.offsetHeight;
  const last = Math.max(1, count - Math.max(1, visibleCount - 1));
  const position = topPage + offset / step(topPage);
  thumb.style.top = `${clamp(position / last, 0, 1) * room}px`;
  bubble.textContent = `Page ${number(topPage + 1)}`;
  bubble.style.top = `${clamp(thumb.offsetTop + 4, 0, track.clientHeight - 36)}px`;
}

function dragScrollbar(event) {
  const room = track.clientHeight - thumb.offsetHeight;
  const y = event.clientY - track.getBoundingClientRect().top - thumb.offsetHeight / 2;
  const position = clamp(y / room, 0, 1) * count;
  const page = Math.min(Math.floor(position), count - 1);
  goTo(page, (position - page) * step(page));
}

track.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  track.setPointerCapture(event.pointerId);
  bubble.hidden = false;
  dragScrollbar(event);
});
track.addEventListener("pointermove", (event) => {
  if (track.hasPointerCapture(event.pointerId)) dragScrollbar(event);
});
track.addEventListener("lostpointercapture", () => { bubble.hidden = true; });

// ------------------------------------------------------------- search ----
function find(direction) {
  const query = normalizeQuery($("find").value), whole = $("whole").checked;
  if (!query || !count) return;
  if (search?.query !== query || search.whole !== whole) {
    clearSearch();
    startSearch(query, whole);
    return;
  }
  if (!search.current) return;
  let { page, index } = search.current;
  index += direction;
  if (index < 0 || index >= search.hits.get(page)) {
    const pages = hitPages();
    page = pages[(pages.indexOf(page) + direction + pages.length) % pages.length];
    index = direction > 0 ? 0 : search.hits.get(page) - 1;
  }
  selectMatch(page, index);
}

const hitPages = () => [...search.hits.keys()].sort((a, b) => a - b);

function clearSearch() {
  searchId++;   // stops a running search
  search = pendingMatch = null;
  if (!count) return;
  setStatus("Ready");
  refresh();
}

async function startSearch(query, whole) {
  const id = searchId, document_ = pdf, start = topPage;
  const run = search = {
    id, query, whole, label: $("find").value.trim(),
    hits: new Map(), total: 0, done: 0, blank: 0, finished: false, current: null,
  };
  showSearchStatus();
  // Results are handled in page order, so the first match is the nearest one.
  const results = new Map();
  let nextToRead = 0, lastStatus = 0;
  const reader = async () => {
    while (id === searchId && nextToRead < count) {
      const position = nextToRead++;
      const page = (start + position) % count;
      let found = { matches: [], hasText: false };
      try {
        const content = await (await document_.getPage(page + 1)).getTextContent();
        found = findMatches(content.items, query, whole);
      } catch { /* damaged page: counted as having no text */ }
      if (id !== searchId) return;
      results.set(position, { page, matches: found.matches.length, hasText: found.hasText });
      while (results.has(run.done)) {
        const result = results.get(run.done);
        results.delete(run.done++);
        if (!result.hasText) run.blank++;
        if (result.matches) {
          run.hits.set(result.page, result.matches);
          run.total += result.matches;
          if (!run.current) selectMatch(result.page, 0);
        }
      }
      if (performance.now() - lastStatus > 150) {
        lastStatus = performance.now();
        showSearchStatus();
      }
    }
  };
  await Promise.all(Array.from({ length: SEARCH_PARALLEL }, reader));
  if (id !== searchId) return;
  run.finished = true;
  showSearchStatus();
}

function showSearchStatus() {
  const { label, total, hits, done, blank, finished, current } = search;
  const plural = (n, word, many = `${word}s`) => `${number(n)} ${n === 1 ? word : many}`;
  let text = `"${label}": ${plural(total, "time")} on ${plural(hits.size, "page")}`;
  if (!finished) {
    text = `Searching ${number(done)} / ${number(count)} pages.   ${text} so far`;
  } else if (current) {
    let before = 0;
    for (const [page, matches] of hits) if (page < current.page) before += matches;
    text += `   |   match ${number(before + current.index + 1)} of ${number(total)}`;
  }
  if (blank) text += `   |   ${plural(blank, "page has", "pages have")} no searchable text`;
  setStatus(text);
}

function selectMatch(page, index) {
  search.current = { page, index };
  showSearchStatus();
  const visible = views.get(page)?.marksFor === search.id && !views.get(page).element.hidden;
  if (!visible) goTo(page);
  pendingMatch = search.current;   // scrolled into view once its marks exist
  refresh();
}

/** Mark the matches on a visible page, using the positions of its text. */
function drawMarks(page) {
  const view = views.get(page);
  const id = search?.id ?? 0;
  if (view.marksFor !== id) {
    if (id && !view.text) return;   // the text arrives with the drawn page
    for (const { elements } of view.marks) for (const mark of elements) mark.remove();
    view.marks = id ? createMarks(view) : [];
    view.marksFor = id;
  }
  view.marks.forEach(({ elements }, index) => {
    const current = search.current?.page === page && search.current.index === index;
    for (const mark of elements) mark.classList.toggle("current", current);
  });
  if (pendingMatch?.page === page) {
    const match = view.marks[pendingMatch.index];
    pendingMatch = null;
    if (match?.elements.length) {
      topPage = page;
      offset = match.top * pageSize(page).h - viewer.clientHeight / 4;
      shiftX = (match.left - 0.5) * pageSize(page).w;
      refresh();
    }
  }
}

function createMarks(view) {
  const { items, spans } = view.text;
  const { matches, places } = findMatches(items, search.query, search.whole, true);
  const box = view.element.getBoundingClientRect();
  const marks = matches.map(([start, end]) => {
    const parts = new Map();   // piece of text -> [first, last] character
    for (const [piece, at] of places.slice(start, end)) {
      if (parts.has(piece)) parts.get(piece)[1] = at;
      else parts.set(piece, [at, at]);
    }
    const elements = [];
    let top = 1, left = 1;
    for (const [piece, [first, last]] of parts) {
      const node = spans[piece]?.firstChild;
      if (!node || first >= node.length) continue;
      const range = document.createRange();
      range.setStart(node, first);
      range.setEnd(node, Math.min(last + 1, node.length));
      const rect = range.getBoundingClientRect();
      const x = (rect.left - box.left) / box.width, y = (rect.top - box.top) / box.height;
      const mark = document.createElement("div");
      mark.className = "mark";
      mark.style.cssText = `left:${x * 100}%;top:${y * 100}%;` +
        `width:${rect.width / box.width * 100}%;height:${rect.height / box.height * 100}%`;
      elements.push(mark);
      if (y < top) { top = y; left = x; }
    }
    return { elements, top, left };
  });
  view.element.append(...marks.flatMap((mark) => mark.elements));
  return marks;
}

// ----------------------------------------------------------- controls ----
const chooseFile = () => $("file").click();
$("open").onclick = $("open-large").onclick = chooseFile;
$("file").onchange = () => { openFile($("file").files[0]); $("file").value = ""; };
$("zoom-in").onclick = () => setZoom(zoom * 1.2);
$("zoom-out").onclick = () => setZoom(zoom / 1.2);
$("fit").onclick = fitWidth;
$("previous").onclick = () => find(-1);
$("password-cancel").onclick = () => $("password-dialog").close("cancel");
$("find-form").onsubmit = (event) => { event.preventDefault(); find(1); };
$("find").onkeydown = (event) => {
  if (event.key === "Enter" && event.shiftKey) { event.preventDefault(); find(-1); }
};
$("page-form").onsubmit = (event) => {
  event.preventDefault();
  const page = parseInt($("page").value.replace(/,/g, ""), 10);
  viewer.focus();
  if (page) goTo(page - 1); else refresh();
};

viewer.addEventListener("wheel", (event) => {
  event.preventDefault();
  const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? viewer.clientHeight : 1;
  if (event.ctrlKey) setZoom(zoom * Math.exp(-clamp(event.deltaY * unit, -60, 60) / 400));
  else if (event.shiftKey && !event.deltaX) scrollBy(0, event.deltaY * unit);
  else scrollBy(event.deltaY * unit, event.deltaX * unit);
}, { passive: false });

let touch = null;
viewer.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "touch" && event.isPrimary) touch = { x: event.clientX, y: event.clientY };
});
viewer.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "touch" || !event.isPrimary || !touch) return;
  scrollBy(touch.y - event.clientY, touch.x - event.clientX);
  touch = { x: event.clientX, y: event.clientY };
});

viewer.addEventListener("keydown", (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const screen = viewer.clientHeight * 0.9;
  const action = {
    ArrowUp: () => scrollBy(-80), ArrowDown: () => scrollBy(80),
    ArrowLeft: () => scrollBy(0, -80), ArrowRight: () => scrollBy(0, 80),
    PageUp: () => scrollBy(-screen), PageDown: () => scrollBy(screen),
    " ": () => scrollBy(event.shiftKey ? -screen : screen),
    Home: () => goTo(0), End: () => goTo(count - 1, pageSize(count - 1).h),
  }[event.key];
  if (action) { event.preventDefault(); action(); }
});

addEventListener("keydown", (event) => {
  if (event.key === "Escape" && search && !$("password-dialog").open) { clearSearch(); return; }
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
  const key = event.key.toLowerCase();
  const action = {
    o: chooseFile,
    ...(count && {
      f: () => $("find").select(), g: () => $("page").select(),
      "=": () => setZoom(zoom * 1.2), "+": () => setZoom(zoom * 1.2),
      "-": () => setZoom(zoom / 1.2), 0: fitWidth,
    }),
  }[key];
  if (action) { event.preventDefault(); action(); }
});

const main = document.querySelector("main");
addEventListener("dragover", (event) => { event.preventDefault(); main.classList.add("dropping"); });
addEventListener("dragleave", (event) => { if (!event.relatedTarget) main.classList.remove("dropping"); });
addEventListener("drop", (event) => {
  event.preventDefault();
  main.classList.remove("dropping");
  openFile(event.dataTransfer.files[0]);
});

new ResizeObserver(() => { if (count) { if (fitted) fitWidth(); else refresh(); } }).observe(viewer);
