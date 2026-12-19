// Text recognition for scanned pages. Runs in this browser; nothing is uploaded.
//
// The result for one page is a "record": { langs, text, boxes }
//   text   words separated by spaces, lines by "\n"
//   boxes  4 numbers per word (left, top, right, bottom), 0..65535 across the page

const vendor = (path) => new URL(`vendor/ocr/${path}`, import.meta.url).href;
const FULL = 65535;
const MIN_CONFIDENCE = 30;   // below this it is usually noise, not a word

// ------------------------------------------------------------- engine ----
export async function createReader(langs) {
  const { default: Tesseract } = await import("./vendor/ocr/tesseract.esm.min.js");
  let failed;
  const crashed = new Promise((_, reject) => { failed = reject; });
  crashed.catch(() => {});
  const worker = await Promise.race([crashed, Tesseract.createWorker(langs.split("+"), 1, {
    workerPath: vendor("worker.min.js"),
    corePath: vendor("core"),
    langPath: vendor("lang"),
    workerBlobURL: false,
    cacheMethod: "none",   // the browser's normal cache already keeps the files
    errorHandler: (error) => failed(new Error(String(error?.message ?? error))),
  })]);
  return {
    async read(image, width, height) {
      const { data } = await worker.recognize(image, {}, { blocks: true, text: false });
      return toRecord(data.blocks ?? [], width, height, langs);
    },
    stop: () => worker.terminate(),
  };
}

function toRecord(blocks, width, height, langs) {
  const lines = [], boxes = [];
  const part = (value, size) => Math.round(Math.max(0, Math.min(1, value / size)) * FULL);
  for (const block of blocks) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        const words = [];
        for (const { text, confidence, bbox } of line.words) {
          const word = text.replace(/\s+/g, "");
          if (!word || confidence < MIN_CONFIDENCE) continue;
          words.push(word);
          boxes.push(part(bbox.x0, width), part(bbox.y0, height),
            part(bbox.x1, width), part(bbox.y1, height));
        }
        if (words.length) lines.push(words.join(" "));
      }
    }
  }
  return { langs, text: lines.join("\n"), boxes: Uint16Array.from(boxes) };
}

// --------------------------------------------------------------- text ----
/** Same shape as PDF.js text items, so search treats both alike. */
export function recordItems(record) {
  if (!record.text) return [];
  return record.text.split("\n").flatMap((line) => {
    const words = line.split(" ");
    return words.map((word, i) => ({ str: `${word} `, hasEOL: i === words.length - 1 }));
  });
}

const measure = document.createElement("canvas").getContext("2d");

/** Invisible, selectable words placed over the page image. Size is in points. */
export function createTextLayer(record, size) {
  const container = document.createElement("div");
  container.className = "textLayer";
  const items = recordItems(record);
  const spans = items.map(({ str, hasEOL }, i) => {
    const [x0, y0, x1, y1] = record.boxes.subarray(i * 4, i * 4 + 4);
    const height = Math.max(1, (y1 - y0) / FULL * size.h);
    measure.font = `${height}px sans-serif`;
    const natural = measure.measureText(str.trimEnd()).width || 1;
    const span = document.createElement("span");
    span.textContent = str;
    span.style.cssText = `left:${x0 / FULL * 100}%;top:${y0 / FULL * 100}%;font-family:sans-serif;` +
      `--font-height:${height}px;--scale-x:${(x1 - x0) / FULL * size.w / natural}`;
    container.append(span);
    if (hasEOL) container.append(document.createElement("br"));
    return span;
  });
  return { container, text: { items, spans } };
}

// ------------------------------------------------------------ storage ----
// Saved per document, so a long run can be continued another day.
let database = null;

function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("big-pdf-viewer", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("ocr");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

async function transaction(mode, action) {
  const store = (await openDatabase()).transaction("ocr", mode);
  const result = action(store.objectStore("ocr"));
  return new Promise((resolve, reject) => {
    store.oncomplete = () => resolve(result);
    store.onabort = store.onerror = () => reject(store.error);
  });
}

const documentKeys = (key) => IDBKeyRange.bound([key, 0], [key, Infinity]);

export async function loadRecords(key) {
  const request = await transaction("readonly", (store) => store.getAll(documentKeys(key)));
  return new Map(request.result.map(({ page, ...record }) => [page, record]));
}
export const saveRecord = (key, page, record) =>
  transaction("readwrite", (store) => store.put({ page, ...record }, [key, page]));
export const deleteRecords = (key) =>
  transaction("readwrite", (store) => store.delete(documentKeys(key)));
