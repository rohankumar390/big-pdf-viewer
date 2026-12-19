"""Lightweight viewer for very large PDFs (10,000+ pages).

Only the pages near the screen are ever rendered, and rendering happens in a
separate process so the window stays responsive.

Usage:  python pdf_viewer.py [file.pdf]
"""
import ctypes
import multiprocessing as mp
import queue
import sys
import tkinter as tk
import unicodedata
from array import array
from bisect import bisect_left, insort
from collections import OrderedDict
from pathlib import Path
from tkinter import filedialog, messagebox, simpledialog, ttk

GAP = 12                  # pixels between pages
CACHE_PIXELS = 25_000_000 # rendered pixels kept in memory
PRELOAD_PIXELS = 4_000_000 # do not preload neighbours of pages bigger than this
MAX_PIXELS = 8_000_000    # upper limit for one rendered page
MIN_ZOOM, MAX_ZOOM = 0.2, 4.0


# ---------------------------------------------------------------- search ----
def is_word_char(char):
    # Includes combining marks, so Hindi vowel signs count as part of a word.
    return char == "_" or unicodedata.category(char)[0] in "LNM"


def find_in_words(words, text, whole):
    """Find text in a page's word list. Returns [(first word, last word), ...].

    Words are joined with spaces, so a phrase that wraps onto the next line is
    still one match. Upper/lower case is ignored.
    """
    needle = " ".join(text.casefold().split())
    starts, parts, length = [], [], 0
    for word in words:
        part = word[4].casefold()
        starts.append(length)
        parts.append(part)
        length += len(part) + 1
    line = " ".join(parts)

    matches, at = [], line.find(needle)
    while at >= 0:
        end = at + len(needle)
        inside_word = whole and (
            (at > 0 and is_word_char(line[at - 1]) and is_word_char(needle[0]))
            or (end < len(line) and is_word_char(line[end]) and is_word_char(needle[-1])))
        if inside_word:
            at = line.find(needle, at + 1)
        else:
            matches.append((bisect_left(starts, at + 1) - 1, bisect_left(starts, end) - 1))
            at = line.find(needle, end)
    return matches


# ---------------------------------------------------------------- worker ----
def worker(path, inbox, outbox):
    """Owns the PDF. Renders the latest wanted pages, searches when idle."""
    import pymupdf

    pymupdf.TOOLS.mupdf_display_errors(False)
    try:
        doc = pymupdf.open(path)
        while doc.needs_pass:
            outbox.put(("password",))
            if doc.authenticate(inbox.get()[1]):
                break
        if len(doc) == 0:
            raise ValueError("This file has no pages")
        rect = doc[0].rect
        outbox.put(("opened", len(doc), rect.width, rect.height))
    except Exception as exc:
        outbox.put(("error", str(exc)))
        return

    word_flags = pymupdf.TEXTFLAGS_WORDS & ~pymupdf.TEXT_PRESERVE_LIGATURES
    wanted, zoom, search = [], 1.0, None
    while True:
        # Read every waiting message, so stale requests are dropped.
        block = not wanted and search is None
        while True:
            try:
                msg = inbox.get(block=block)
            except queue.Empty:
                break
            block = False
            if msg[0] == "render":
                wanted, zoom = list(msg[1]), msg[2]
            elif msg[0] == "search":
                search = {"id": msg[1], "text": msg[2], "whole": msg[3], "page": msg[4],
                          "done": 0, "blank": 0, "hits": [], "found": False}
            elif msg[0] == "stop_search":
                search = None

        if wanted:
            number = wanted.pop(0)
            try:
                page = doc[number]
                width, height = page.rect.width, page.rect.height
                scale = min(zoom, (MAX_PIXELS / (width * height)) ** 0.5)
                pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
                outbox.put(("page", number, zoom, scale, pix.width, pix.height,
                            pix.tobytes("ppm")))
            except Exception as exc:
                outbox.put(("page_error", number, zoom, str(exc)))
            pymupdf.TOOLS.store_shrink(50)
        elif search:
            number = search["page"]
            try:
                page = doc[number]
                words = page.get_text("words", flags=word_flags)
                search["blank"] += not words
                boxes, owners = array("f"), array("I")
                for index, (first, last) in enumerate(
                        find_in_words(words, search["text"], search["whole"])):
                    for word in words[first:last + 1]:
                        boxes.extend(pymupdf.Rect(word[:4]) * page.rotation_matrix)
                        owners.append(index)
                if owners:
                    search["hits"].append((number, boxes, owners))
            except Exception:
                search["blank"] += 1   # damaged page, keep searching
            search["done"] += 1
            search["page"] = (number + 1) % len(doc)
            finished = search["done"] >= len(doc)
            first_hit = search["hits"] and not search["found"]
            if finished or first_hit or search["done"] % 50 == 0:
                search["found"] = search["found"] or bool(search["hits"])
                outbox.put(("hits", search["id"], search["hits"], search["done"],
                            search["blank"], finished))
                search["hits"] = []
                pymupdf.TOOLS.store_shrink(50)
            if finished:
                search = None


# ---------------------------------------------------------------- window ----
class Viewer(tk.Tk):
    def __init__(self, path=None):
        super().__init__()
        self.title("Big PDF Viewer")
        scale = self.winfo_fpixels("1i") / 96   # Windows display scaling
        self.geometry(f"{min(int(1000 * scale), self.winfo_screenwidth() - 40)}x"
                      f"{min(int(800 * scale), self.winfo_screenheight() - 120)}+20+20")

        self.process = self.inbox = self.outbox = None
        self.reset()
        self.build_ui()
        self.protocol("WM_DELETE_WINDOW", self.close)
        self.after(15, self.poll)
        if path:
            self.after(50, lambda: self.open_file(path))

    def reset(self):
        self.count = 0
        self.page_size = (612, 792)   # first page; a guess for unseen pages
        self.zoom = 1.0
        self.top = 0                  # first visible page (0-based)
        self.offset = 0               # pixels scrolled into that page
        self.xoffset = 0
        self.images = OrderedDict()   # page -> (PhotoImage, scale)
        self.sizes = {}               # page -> real pixel size at this zoom
        self.failed = {}              # page -> error text
        self.query = None             # (text, whole word) being searched
        self.search_id = getattr(self, "search_id", 0) + 1
        self.hits = {}                # page -> (boxes in PDF points, match per box)
        self.hit_pages = []           # sorted pages that have matches
        self.total = 0
        self.current = None           # selected match: (page, index on page)
        self.progress = (0, 0, False) # pages searched, pages without text, done
        self.last_request = None

    def build_ui(self):
        bar = ttk.Frame(self, padding=6)
        bar.pack(fill="x")
        ttk.Button(bar, text="Open", command=self.choose_file).pack(side="left")
        ttk.Label(bar, text="  Page").pack(side="left")
        self.page_entry = ttk.Entry(bar, width=7, justify="right")
        self.page_entry.pack(side="left", padx=4)
        self.page_entry.bind("<Return>", self.go_to_entry)
        self.count_label = ttk.Label(bar, text="/ 0")
        self.count_label.pack(side="left")
        ttk.Button(bar, text="−", width=3,
                   command=lambda: self.set_zoom(self.zoom / 1.2)).pack(side="left", padx=(16, 2))
        ttk.Button(bar, text="+", width=3,
                   command=lambda: self.set_zoom(self.zoom * 1.2)).pack(side="left")
        ttk.Button(bar, text="Fit width", command=self.fit_width).pack(side="left", padx=2)
        ttk.Button(bar, text="Next", width=6, command=self.find).pack(side="right")
        ttk.Button(bar, text="Previous", width=9,
                   command=lambda: self.find(step=-1)).pack(side="right", padx=2)
        self.whole = tk.BooleanVar(self, False)
        ttk.Checkbutton(bar, text="Whole word", variable=self.whole).pack(side="right", padx=4)
        self.find_entry = ttk.Entry(bar, width=22)
        self.find_entry.pack(side="right", padx=4)
        ttk.Label(bar, text="Find").pack(side="right")
        self.find_entry.bind("<Return>", self.find)
        self.find_entry.bind("<Shift-Return>", lambda e: self.find(step=-1))

        self.status = ttk.Label(self, text="Open a PDF to start (Ctrl+O)", padding=(6, 2))
        self.status.pack(side="bottom", fill="x")
        self.scrollbar = ttk.Scrollbar(self, command=self.on_scrollbar)
        self.scrollbar.pack(side="right", fill="y")
        self.canvas = tk.Canvas(self, bg="#5a5d61", highlightthickness=0)
        self.canvas.pack(fill="both", expand=True)

        c = self.canvas
        c.bind("<Configure>", lambda e: self.draw())
        c.bind("<Button-1>", lambda e: c.focus_set())
        c.bind("<MouseWheel>", lambda e: self.scroll(-e.delta))
        c.bind("<Shift-MouseWheel>", lambda e: self.scroll_x(-e.delta))
        c.bind("<Control-MouseWheel>",
               lambda e: self.set_zoom(self.zoom * (1.1 if e.delta > 0 else 1 / 1.1)))
        c.bind("<Up>", lambda e: self.scroll(-80))
        c.bind("<Down>", lambda e: self.scroll(80))
        c.bind("<Left>", lambda e: self.scroll_x(-80))
        c.bind("<Right>", lambda e: self.scroll_x(80))
        c.bind("<Prior>", lambda e: self.scroll(-c.winfo_height() * 0.9))
        c.bind("<Next>", lambda e: self.scroll(c.winfo_height() * 0.9))
        c.bind("<Home>", lambda e: self.go_to(0))
        c.bind("<End>", lambda e: self.go_to(self.count - 1))
        self.bind("<Control-o>", lambda e: self.choose_file())
        self.bind("<Control-g>", lambda e: self.focus_entry(self.page_entry))
        self.bind("<Control-f>", lambda e: self.focus_entry(self.find_entry))
        self.bind("<Escape>", lambda e: self.clear_search())

    @staticmethod
    def focus_entry(entry):
        entry.focus_set()
        entry.select_range(0, "end")

    # ---- file and worker ----
    def choose_file(self):
        path = filedialog.askopenfilename(filetypes=[("PDF files", "*.pdf")])
        if path:
            self.open_file(path)

    def open_file(self, path):
        self.stop_worker()
        self.reset()
        self.canvas.delete("all")
        self.title(f"{Path(path).name} - Big PDF Viewer")
        self.status["text"] = "Opening..."
        self.inbox, self.outbox = mp.Queue(), mp.Queue()
        self.process = mp.Process(target=worker, args=(str(path), self.inbox, self.outbox),
                                  daemon=True)
        self.process.start()

    def stop_worker(self):
        if self.process:
            self.process.terminate()
            self.process.join()
            self.process = None

    def close(self):
        self.stop_worker()
        self.destroy()

    def poll(self):
        if self.process:
            alive = self.process.is_alive()
            try:
                while self.process:
                    self.handle(self.outbox.get_nowait())
            except queue.Empty:
                if not alive and self.process:
                    self.process = None
                    self.status["text"] = "The PDF engine stopped. Please open the file again."
        self.after(15, self.poll)

    def handle(self, msg):
        kind = msg[0]
        if kind == "opened":
            self.count, self.page_size = msg[1], msg[2:4]
            self.count_label["text"] = f"/ {self.count:,}"
            self.status["text"] = "Ready"
            self.canvas.focus_set()
            self.fit_width()
        elif kind == "page":
            _, number, zoom, scale, width, height, data = msg
            if zoom == self.zoom:
                self.images[number] = (tk.PhotoImage(data=data), scale)
                self.sizes[number] = (width, height)
                self.draw()
        elif kind == "page_error":
            if msg[2] == self.zoom:
                self.failed[msg[1]] = msg[3]
                self.draw()
        elif kind == "hits":
            if msg[1] == self.search_id:
                self.add_hits(msg[2], msg[3:])
        elif kind == "password":
            password = simpledialog.askstring("Password", "This PDF needs a password:",
                                              show="*", parent=self)
            if password is None:
                self.stop_worker()
                self.status["text"] = "Cancelled"
            else:
                self.inbox.put(("password", password))
        elif kind == "error":
            self.process = None
            self.status["text"] = "Could not open the file"
            messagebox.showerror("Could not open PDF", msg[1], parent=self)

    # ---- navigation ----
    def size(self, number):
        return self.sizes.get(number) or (int(self.page_size[0] * self.zoom),
                                          int(self.page_size[1] * self.zoom))

    def scroll(self, pixels):
        self.offset += pixels
        self.draw()

    def scroll_x(self, pixels):
        self.xoffset += pixels
        self.draw()

    def go_to(self, number, offset=0):
        if self.count:
            self.top = max(0, min(number, self.count - 1))
            self.offset = offset
            self.draw()

    def go_to_entry(self, _event):
        try:
            self.go_to(int(self.page_entry.get().replace(",", "")) - 1)
        except ValueError:
            pass
        self.canvas.focus_set()
        self.draw()

    def on_scrollbar(self, action, value, unit=None):
        if not self.count:
            return
        if action == "moveto":
            position = max(0.0, min(float(value), 1.0)) * self.count
            number = min(int(position), self.count - 1)
            self.go_to(number, (position - number) * self.size(number)[1])
        else:
            step = self.canvas.winfo_height() * 0.9 if unit == "pages" else 80
            self.scroll(int(value) * step)

    def set_zoom(self, zoom):
        zoom = max(MIN_ZOOM, min(zoom, MAX_ZOOM))
        if self.count and zoom != self.zoom:
            self.offset *= zoom / self.zoom
            self.zoom = zoom
            self.images.clear()
            self.sizes.clear()
            self.failed.clear()
            self.draw()

    def fit_width(self):
        if self.count:
            self.xoffset = 0
            self.set_zoom((self.canvas.winfo_width() - 2 * GAP) / self.page_size[0])
            self.draw()

    # ---- search ----
    def find(self, _event=None, step=1):
        """Start a new search, or move to the next/previous match."""
        text = self.find_entry.get().strip()
        if not text or not self.count:
            return
        query = (text, self.whole.get())
        if query != self.query:
            self.clear_search()
            self.query = query
            self.status["text"] = "Searching..."
            self.inbox.put(("search", self.search_id, text, query[1], self.top))
        elif self.current:
            page, index = self.current
            index += step
            if not 0 <= index < self.hits[page][1][-1] + 1:
                place = (bisect_left(self.hit_pages, page) + step) % len(self.hit_pages)
                page = self.hit_pages[place]
                index = 0 if step > 0 else self.hits[page][1][-1]
            self.select(page, index)

    def clear_search(self):
        if self.query:
            self.inbox.put(("stop_search",))
        self.search_id += 1
        self.query = self.current = None
        self.hits, self.hit_pages, self.total = {}, [], 0
        self.progress = (0, 0, False)
        self.status["text"] = "Ready" if self.count else ""
        self.draw()

    def add_hits(self, hits, progress):
        for page, boxes, owners in hits:
            self.hits[page] = (boxes, owners)
            insort(self.hit_pages, page)
            self.total += owners[-1] + 1
        self.progress = progress
        if hits and not self.current:
            self.select(hits[0][0], 0)
        else:
            self.show_search_status()
            self.draw()

    def select(self, page, index):
        self.current = (page, index)
        boxes, owners = self.hits[page]
        self.show_search_status()
        self.go_to(page, max(0, boxes[owners.index(index) * 4 + 1] * self.zoom - 150))

    def show_search_status(self):
        done, blank, finished = self.progress
        text = f'"{self.query[0]}": {self.total:,} time(s) on {len(self.hit_pages):,} page(s)'
        if not finished:
            text = f"Searching {done:,} / {self.count:,} pages...   {text} so far"
        elif self.current:
            page, index = self.current
            before = sum(self.hits[p][1][-1] + 1
                         for p in self.hit_pages[:bisect_left(self.hit_pages, page)])
            text += f"   |   match {before + index + 1:,} of {self.total:,}"
        if blank:
            text += f"   |   {blank:,} page(s) have no searchable text"
        self.status["text"] = text

    # ---- drawing ----
    def normalize(self, view_height):
        """Turn (top, offset) into a valid position inside the document."""
        while self.offset < 0 and self.top > 0:
            self.top -= 1
            self.offset += self.size(self.top)[1] + GAP
        while self.top < self.count - 1 and self.offset >= self.size(self.top)[1] + GAP:
            self.offset -= self.size(self.top)[1] + GAP
            self.top += 1
        # Do not scroll past the end of the last page.
        below, number = -self.offset, self.top
        while number < self.count and below < view_height:
            below += self.size(number)[1] + GAP
            number += 1
        if below < view_height:
            self.offset -= view_height - below
            while self.offset < 0 and self.top > 0:
                self.top -= 1
                self.offset += self.size(self.top)[1] + GAP
        self.offset = max(0, self.offset)

    def draw(self):
        if not self.count:
            return
        c = self.canvas
        view_width, view_height = c.winfo_width(), c.winfo_height()
        self.normalize(view_height)
        c.delete("all")

        widest = self.size(self.top)[0]
        limit = max(0, (widest - view_width) / 2 + GAP) if widest > view_width else 0
        self.xoffset = max(-limit, min(self.xoffset, limit))

        visible, number, y = [], self.top, -self.offset
        while number < self.count and y < view_height:
            width, height = self.size(number)
            x = (view_width - width) / 2 - self.xoffset
            if number in self.images:
                image, scale = self.images[number]
                self.images.move_to_end(number)
                c.create_image(x, y, image=image, anchor="nw")
                self.draw_hits(number, x, y, scale)
            else:
                c.create_rectangle(x, y, x + width, y + height, fill="white", outline="")
                note = "could not be displayed" if number in self.failed else "loading..."
                c.create_text(view_width / 2, max(y, 0) + 60, fill="#666",
                              text=f"Page {number + 1:,} {note}")
            visible.append(number)
            y += height + GAP
            number += 1

        self.request(visible)
        self.trim_cache(visible)

        first = (self.top + self.offset / (self.size(self.top)[1] + GAP)) / self.count
        self.scrollbar.set(first, min(1.0, first + len(visible) / self.count))
        if self.focus_get() is not self.page_entry:
            self.page_entry.delete(0, "end")
            self.page_entry.insert(0, str(self.top + 1))

    def trim_cache(self, visible):
        """Forget the least recently seen pages once over the memory budget."""
        pixels = {n: self.sizes[n][0] * self.sizes[n][1] for n in self.images}
        total = sum(pixels.values())
        keep = set(visible) | {visible[0] - 1, visible[-1] + 1}
        for number in list(self.images):
            if total <= CACHE_PIXELS:
                break
            if number not in keep:
                del self.images[number]
                total -= pixels[number]

    def draw_hits(self, number, x, y, scale):
        boxes, owners = self.hits.get(number, ((), ()))
        for i, owner in enumerate(owners):
            x0, y0, x1, y1 = (value * scale for value in boxes[i * 4:i * 4 + 4])
            selected = (number, owner) == self.current
            self.canvas.create_rectangle(
                x + x0 - 2, y + y0 - 1, x + x1 + 2, y + y1 + 1,
                outline="#e03131" if selected else "#f59f00", width=3 if selected else 2)

    def request(self, visible):
        """Ask for visible pages first, then one neighbour on each side."""
        nearby = list(visible)
        width, height = self.size(self.top)
        if width * height <= PRELOAD_PIXELS:
            nearby += [visible[-1] + 1, visible[0] - 1]
        missing = [n for n in nearby if 0 <= n < self.count
                   and n not in self.images and n not in self.failed]
        request = (missing, self.zoom)
        if request != self.last_request:
            self.last_request = request
            self.inbox.put(("render", missing, self.zoom))


if __name__ == "__main__":
    mp.freeze_support()
    if sys.platform == "win32":
        ctypes.windll.shcore.SetProcessDpiAwareness(1)   # sharp text on HiDPI
    Viewer(sys.argv[1] if len(sys.argv) > 1 else None).mainloop()
