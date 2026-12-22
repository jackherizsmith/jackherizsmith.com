import argparse
import fcntl
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
import traceback
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

import numpy as np
import requests

API = os.environ.get("READING_API", "https://reading.jackherizsmith.com")
HOME = Path.home()
ICLOUD = HOME / "Library/Mobile Documents/com~apple~CloudDocs/Reading"
INBOX = ICLOUD / "inbox"
FAILED = ICLOUD / "failed"
LIBRARY = HOME / "Reading/library"
MODELS = HOME / "Library/Caches/reading-pipeline/models"
LOCK = HOME / "Library/Caches/reading-pipeline/sync.lock"

VOICE = os.environ.get("READING_VOICE", "af_heart")
LANG = os.environ.get("READING_LANG", "en-us")
SPEED = float(os.environ.get("READING_SPEED", "1.0"))
WORKERS = int(os.environ.get("READING_WORKERS", "6"))
SAMPLE_RATE = 24000
BITRATE = 48
SUPPORTED = {".pdf", ".docx", ".md", ".txt", ".html", ".htm"}
URL = re.compile(r"^https?://\S+$")
USER_AGENT = "ReadingPipeline/1.0 (personal read-aloud of saved articles)"
PART_SIZE = 50 * 1024 * 1024
FEED_CHECK_SECONDS = 15 * 60


def log(*args):
    print(datetime.now().strftime("%H:%M:%S"), *args, flush=True)


def token():
    value = os.environ.get("READING_PIPELINE_TOKEN")
    if value:
        return value
    return subprocess.run(
        ["security", "find-generic-password", "-s", "reading-pipeline-token", "-w"],
        check=True, capture_output=True, text=True,
    ).stdout.strip()


class Api:
    def __init__(self):
        self.s = requests.Session()
        self.s.headers["Authorization"] = f"Bearer {token()}"

    def _url(self, path):
        return f"{API}/api/pipeline/{path}"

    def inbox(self):
        r = self.s.get(self._url("inbox"), timeout=30)
        r.raise_for_status()
        return r.json()["objects"]

    def download(self, key, dest):
        with self.s.get(self._url("object"), params={"key": key}, stream=True, timeout=120) as r:
            r.raise_for_status()
            with open(dest, "wb") as f:
                for chunk in r.iter_content(1 << 20):
                    f.write(chunk)

    def delete(self, key):
        self.s.delete(self._url("object"), params={"key": key}, timeout=30).raise_for_status()

    def upload(self, key, path, content_type):
        # A render can leave the pooled connection idle for hours; the server drops it and a POST on it isn't retried.
        self.s.close()
        size = path.stat().st_size
        headers = {"Content-Type": content_type}
        if size <= PART_SIZE:
            with open(path, "rb") as f:
                self.s.put(self._url("object"), params={"key": key}, data=f, headers=headers, timeout=600).raise_for_status()
            return
        r = self.s.post(self._url("mpu/create"), params={"key": key}, headers=headers, timeout=30)
        r.raise_for_status()
        upload_id = r.json()["uploadId"]
        parts = []
        with open(path, "rb") as f:
            number = 1
            while chunk := f.read(PART_SIZE):
                r = self.s.put(self._url("mpu/part"), params={"key": key, "uploadId": upload_id, "part": number}, data=chunk, timeout=600)
                r.raise_for_status()
                parts.append(r.json())
                number += 1
        self.s.post(self._url("mpu/complete"), params={"key": key, "uploadId": upload_id}, json={"parts": parts}, timeout=120).raise_for_status()

    def upsert(self, doc):
        self.s.post(self._url("doc"), json=doc, timeout=30).raise_for_status()

    def subscriptions(self):
        r = self.s.get(self._url("subscriptions"), timeout=30)
        r.raise_for_status()
        return r.json()["subscriptions"]

    def report_subscription(self, report):
        self.s.post(self._url("subscriptions"), json=report, timeout=30).raise_for_status()

    def progress(self, doc_id, fraction, seconds_left):
        self.s.post(self._url("progress"), json={"id": doc_id, "fraction": fraction, "secondsLeft": seconds_left}, timeout=10).raise_for_status()


# ---------- text extraction ----------

def slugify(text):
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:40].strip("-")
    return f"{slug or 'doc'}-{secrets.token_hex(2)}"


def strip_repeated_lines(pages):
    if len(pages) < 4:
        return pages
    norm = lambda line: re.sub(r"\d+", "#", line.strip().lower())
    edges = Counter()
    for page in pages:
        lines = [l for l in page.splitlines() if l.strip()]
        for line in set(lines[:3] + lines[-3:]):
            edges[norm(line)] += 1
    repeated = {k for k, n in edges.items() if n >= max(3, len(pages) * 0.4) and len(k) < 120}
    cleaned = []
    for page in pages:
        lines = [l for l in page.splitlines() if norm(l) not in repeated]
        cleaned.append("\n".join(lines))
    return cleaned


def extract_pdf(path):
    import pymupdf
    import pymupdf4llm

    doc = pymupdf.open(path)
    title = (doc.metadata or {}).get("title", "").strip()
    chunks = pymupdf4llm.to_markdown(doc, page_chunks=True, show_progress=False, ignore_images=True)
    pages = strip_repeated_lines([c["text"] for c in chunks])
    return title, "\n\n".join(pages)


def extract_docx(path):
    import docx

    d = docx.Document(path)
    title = (d.core_properties.title or "").strip()
    out = []
    for p in d.paragraphs:
        text = p.text.strip()
        if not text:
            continue
        style = (p.style.name or "").lower() if p.style is not None else ""
        if style == "title":
            title = title or text
            out.append(f"# {text}")
        elif style.startswith("heading"):
            level = re.findall(r"\d", style)
            out.append(f"{'#' * min(int(level[0]) if level else 1, 3)} {text}")
        else:
            out.append(text)
    return title, "\n\n".join(out)


def extract_html(path, url=None):
    import trafilatura

    html = path.read_text(errors="replace")
    meta = trafilatura.extract_metadata(html, default_url=url)
    body = trafilatura.extract(html, url=url, output_format="markdown", include_formatting=True,
                               include_tables=True, include_comments=False, include_links=False, favor_recall=True)
    if not body:
        raise ValueError("couldn't find an article on this page (it may need JavaScript or a login)")
    title = (meta.title if meta else "") or ""
    author = (meta.author if meta else "") or ""
    site = ((meta.sitename if meta else "") or "").rstrip(".")
    byline = f"By {author}, from {site}." if author and site else f"By {author}." if author else f"From {site}." if site else ""
    first_heading = re.match(r"\s*#{1,6}\s+(.+)", body)
    repeats_title = first_heading and first_heading.group(1).strip().lower() == title.strip().lower()
    if repeats_title:
        body = body[first_heading.end():]
    heading = f"# {title}\n\n" if title else ""
    return title, f"{heading}{byline}\n\n{body}"


def extract(path, url=None):
    ext = path.suffix.lower()
    if ext == ".pdf":
        return extract_pdf(path)
    if ext == ".docx":
        return extract_docx(path)
    if ext in {".html", ".htm"}:
        return extract_html(path, url)
    return "", path.read_text(errors="replace")


def fetch_page(url, dest):
    r = requests.get(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "en-GB,en;q=0.9"}, timeout=60)
    if r.status_code in (401, 403, 429):
        raise ValueError(f"{r.status_code}: this site doesn't allow automated fetching. Open the page and use the Save to Reading bookmark instead")
    r.raise_for_status()
    if "html" not in r.headers.get("Content-Type", "html"):
        raise ValueError(f"that link is {r.headers.get('Content-Type')}, not a web page")
    dest.write_bytes(r.content)
    return r.url


def snapshot(html_path, url):
    """Make the stored copy of a page safe and self-locating: no scripts, links resolve to the live site."""
    import lxml.html

    doc = lxml.html.fromstring(html_path.read_bytes())
    for el in doc.xpath("//script | //iframe | //object | //embed | //base"):
        el.drop_tree()
    for el in doc.xpath("//meta[@http-equiv]"):
        el.drop_tree()
    for el in doc.iter():
        for attr in [a for a in el.attrib if a.lower().startswith("on")]:
            del el.attrib[attr]
    for img in doc.xpath("//img[@data-src and not(@src)] | //img[@data-src][contains(@src, 'data:')]"):
        img.set("src", img.get("data-src"))
    head = doc.find("head")
    if head is None:
        head = lxml.html.Element("head")
        doc.insert(0, head)
    head.insert(0, lxml.html.Element("base", href=url, target="_blank"))
    head.insert(0, lxml.html.Element("meta", charset="utf-8"))
    html_path.write_bytes(lxml.html.tostring(doc, doctype="<!DOCTYPE html>", encoding="utf-8"))


def clean_inline(text):
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"https?://\S+|www\.\S+|\S+@\S+\.\w+", "", text)
    text = re.sub(r"[∗†‡§¶]", "", text)
    text = re.sub(r"\[\d+(?:[,–-]\s*\d+)*\]", "", text)
    text = re.sub(r"[*_`~]+", "", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def join_lines(lines):
    out = ""
    for line in lines:
        line = line.strip()
        if not line:
            continue
        if out.endswith("-") and line[:1].islower():
            out = out[:-1] + line
        else:
            out = f"{out} {line}" if out else line
    return out


SKIPPED_SECTIONS = re.compile(r"(?:\d+\.?\s*)?(references|bibliography|works cited|notes and references|contents|table of contents)", re.I)
END_MATTER = re.compile(r"(copyright|also by .*|about the publisher|endorsements|praise for .*|about the author|newsletter.*|discover great authors.*)", re.I)


def looks_like_heading(text):
    if not text or text[0].islower() or len(text) >= 120 or re.search(r"[.,;:!?]?[\"”’]$|[,;]$", text):
        return False
    return not (text.endswith(".") and len(text.split()) > 4) and not re.match(r"^[B-HJ-Z] [a-z]", text)


def to_script(markdown):
    """Turn extracted markdown into the speech script: '# Heading' lines and plain paragraphs."""
    blocks = []
    in_references = False
    for raw in re.split(r"\n\s*\n", markdown):
        lines = [l for l in raw.splitlines() if l.strip()]
        if not lines:
            continue
        if all(l.lstrip().startswith(">") for l in lines):
            lines = [l.lstrip()[1:].strip() for l in lines]
            if re.match(r"[∗†‡§¶*\d]", lines[0]):
                continue
        heading_text = re.match(r"^#{1,6}\s+(.*)", lines[0].strip())
        if heading_text and END_MATTER.fullmatch(clean_inline(heading_text.group(1))):
            break
        if heading_text:
            in_references = bool(SKIPPED_SECTIONS.fullmatch(clean_inline(heading_text.group(1))))
        if in_references:
            continue
        if all(l.strip().startswith("|") for l in lines):
            rows = [l for l in lines if not re.fullmatch(r"[\s|:-]+", l)]
            text = ". ".join(", ".join(c.strip() for c in r.strip("|").split("|") if c.strip()) for r in rows)
            if text:
                blocks.append(clean_inline(text))
            continue
        heading = re.match(r"^(#{1,6})\s+(.*)", lines[0].strip())
        if heading:
            title = clean_inline(heading.group(2))
            if looks_like_heading(title):
                blocks.append(f"# {title}")
                lines = lines[1:]
            else:
                lines[0] = heading.group(2)
        bullet = re.compile(r"^\s*(?:[-*+•▪◦●]|\d+[.)])\s+")
        if sum(bool(bullet.match(l)) for l in lines) >= 2:
            items = []
            for l in lines:
                if bullet.match(l) or not items:
                    items.append([bullet.sub("", l)])
                else:
                    items[-1].append(l)
            for item in items:
                text = clean_inline(join_lines(item))
                if text and re.search(r"[A-Za-z]", text):
                    blocks.append(text)
            continue
        lines = [bullet.sub("", l) for l in lines]
        lines = [l for l in lines if not re.fullmatch(r"\s*(?:[-*_]{3,}|\d{1,4}|page \d+( of \d+)?)\s*", l, re.I)]
        text = clean_inline(join_lines(lines))
        text = re.sub(r"^([B-HJ-Z]) ([a-z]{2,})", r"\1\2", text)
        trailing = re.search(r"(?<=[.!?])\s+(References|Bibliography)\b", text)
        if trailing:
            text = text[: trailing.start()]
            in_references = True
        if text and re.search(r"[A-Za-z]", text):
            blocks.append(text)
    return "\n\n".join(blocks) + "\n"


def parse_script(script):
    chapters = []
    for block in re.split(r"\n\s*\n", script.strip()):
        block = block.strip()
        if not block:
            continue
        if block.startswith("# "):
            chapters.append({"title": block[2:].strip(), "paragraphs": [block[2:].strip()]})
        else:
            if not chapters:
                chapters.append({"title": "Beginning", "paragraphs": []})
            chapters[-1]["paragraphs"].append(block)

    merged = []
    for ch in chapters:
        words = sum(len(p.split()) for p in ch["paragraphs"])
        if merged and merged[-1]["_words"] < 40:
            short = merged.pop()
            merged.append({"title": ch["title"], "paragraphs": short["paragraphs"] + ch["paragraphs"], "_words": short["_words"] + words})
        else:
            merged.append({**ch, "_words": words})

    if len(merged) <= 1 or (len(merged) == 2 and merged[0]["_words"] < 60):
        paragraphs = [piece for ch in merged for p in ch["paragraphs"] for piece in split_long(p, 2500)]
        merged, words = [], 10**9
        for p in paragraphs:
            if words >= 1200:
                merged.append({"title": f"Part {len(merged) + 1}", "paragraphs": [], "_words": 0})
                words = 0
            merged[-1]["paragraphs"].append(p)
            words += len(p.split())
    return [{"title": c["title"], "paragraphs": c["paragraphs"]} for c in merged]


def split_long(paragraph, limit=250):
    if len(paragraph) <= limit:
        return [paragraph]
    sentences = re.split(r"(?<=[.!?;:])\s+", paragraph)
    out, current = [], ""
    for s in sentences:
        if current and len(current) + len(s) > limit:
            out.append(current)
            current = s
        else:
            current = f"{current} {s}".strip()
    if current:
        out.append(current)
    return out


# ---------- speech ----------

_kokoro = None


def _init_worker():
    global _kokoro
    import onnxruntime as ort
    from kokoro_onnx import Kokoro

    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    session = ort.InferenceSession(str(MODELS / "kokoro-v1.0.onnx"), options, providers=["CPUExecutionProvider"])
    _kokoro = Kokoro.from_session(session, str(MODELS / "voices-v1.0.bin"))


def _speak(args):
    text, voice, lang, speed = args
    try:
        samples, _ = _kokoro.create(text, voice=voice, speed=speed, lang=lang)
    except Exception as e:
        print(f"  skipped a segment the voice could not read: {e}", file=sys.stderr)
        return np.zeros(0, dtype=np.float32)
    return samples.astype(np.float32)


def render_audio(chapters, out_path, title, report=None, voice=VOICE, lang=LANG, speed=SPEED):
    import lameenc

    segments = []
    for ci, ch in enumerate(chapters):
        for pi, para in enumerate(ch["paragraphs"]):
            pieces = split_long(para)
            for k, piece in enumerate(pieces):
                segments.append((ci, k == len(pieces) - 1, piece))

    encoder = lameenc.Encoder()
    encoder.set_bit_rate(BITRATE)
    encoder.set_in_sample_rate(SAMPLE_RATE)
    encoder.set_channels(1)
    encoder.set_quality(2)

    pause_para = np.zeros(int(SAMPLE_RATE * 0.35), dtype=np.int16)
    pause_sentence = np.zeros(int(SAMPLE_RATE * 0.12), dtype=np.int16)
    pause_chapter = np.zeros(int(SAMPLE_RATE * 1.0), dtype=np.int16)
    starts = {}
    total = 0
    chars_total = sum(len(text) for _, _, text in segments)
    chars_done = 0
    t0 = last_report = time.time()
    with open(out_path, "wb") as f, ProcessPoolExecutor(WORKERS, initializer=_init_worker) as pool:
        results = pool.map(_speak, [(text, voice, lang, speed) for _, _, text in segments], chunksize=1)
        for n, ((ci, ends_paragraph, text), samples) in enumerate(zip(segments, results), 1):
            if ci not in starts:
                if total:
                    f.write(encoder.encode(pause_chapter.tobytes()))
                    total += len(pause_chapter)
                starts[ci] = total
            pcm = (np.clip(samples, -1, 1) * 32767).astype(np.int16)
            f.write(encoder.encode(pcm.tobytes()))
            pause = pause_para if ends_paragraph else pause_sentence
            f.write(encoder.encode(pause.tobytes()))
            total += len(pcm) + len(pause)
            chars_done += len(text)
            if report and (time.time() - last_report >= 10 or n == len(segments)):
                last_report = time.time()
                fraction = chars_done / chars_total
                elapsed = last_report - t0
                report(fraction, round(elapsed * (1 - fraction) / fraction) if fraction >= 0.02 else None)
            if n % 25 == 0 or n == len(segments):
                done = total / SAMPLE_RATE
                log(f"  {n}/{len(segments)} segments, {done / 60:.1f} min audio, {done / max(time.time() - t0, 1):.1f}x realtime")
        f.write(encoder.flush())

    duration = total / SAMPLE_RATE
    marks = [{"title": chapters[ci]["title"], "start": round(starts[ci] / SAMPLE_RATE, 2)} for ci in sorted(starts)]
    tag_chapters(out_path, title, marks, duration)
    return duration, marks


def tag_chapters(path, title, marks, duration):
    from mutagen.id3 import CHAP, CTOC, ID3, TALB, TIT2, TPE1, CTOCFlags

    tags = ID3()
    tags.add(TIT2(encoding=3, text=[title]))
    tags.add(TPE1(encoding=3, text=["Reading"]))
    tags.add(TALB(encoding=3, text=["Reading"]))
    ids = [f"chp{i}" for i in range(len(marks))]
    tags.add(CTOC(element_id="toc", flags=CTOCFlags.TOP_LEVEL | CTOCFlags.ORDERED, child_element_ids=ids,
                  sub_frames=[TIT2(encoding=3, text=["Contents"])]))
    for i, mark in enumerate(marks):
        end = marks[i + 1]["start"] if i + 1 < len(marks) else duration
        tags.add(CHAP(element_id=ids[i], start_time=int(mark["start"] * 1000), end_time=int(end * 1000),
                      sub_frames=[TIT2(encoding=3, text=[mark["title"]])]))
    tags.save(path)


# ---------- jobs ----------

CONTENT_TYPES = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
}


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def ingest_url(api, url, on_listed=None):
    from urllib.parse import urlparse

    tmp = HOME / "Library/Caches/reading-pipeline/download/page.html"
    tmp.parent.mkdir(parents=True, exist_ok=True)
    final = fetch_page(url, tmp)
    parsed = urlparse(final)
    name = (parsed.netloc.removeprefix("www.") + parsed.path).rstrip("/").replace("/", " › ")
    try:
        return ingest(api, tmp, f"{name}.html", source_url=final, on_listed=on_listed)
    finally:
        tmp.unlink(missing_ok=True)


def ingest(api, source, display_name, source_url=None, on_listed=None):
    ext = source.suffix.lower()
    if ext not in SUPPORTED:
        raise ValueError(f"{ext or 'this file type'} is not supported (use PDF, Word, HTML, Markdown or plain text)")
    if ext in {".txt", ".md"} and URL.match(text := source.read_text(errors="replace").strip()):
        return ingest_url(api, text, on_listed)
    stem = Path(display_name).stem
    doc_id = slugify(stem)
    folder = LIBRARY / doc_id
    folder.mkdir(parents=True, exist_ok=True)
    original = folder / f"original{ext}"
    shutil.copy2(source, original)
    if ext in {".html", ".htm"}:
        shutil.copy2(source, folder / "page.html")
        snapshot(original, source_url or "about:blank")

    doc = {
        "id": doc_id,
        "title": stem.replace("_", " "),
        "fileName": display_name,
        "kind": ext[1:],
        "addedAt": now(),
        "status": "processing",
        "originalKey": f"docs/{doc_id}/original{ext}",
        "sourceUrl": source_url,
    }
    log(f"{display_name} → {doc_id}")
    api.upload(doc["originalKey"], original, CONTENT_TYPES[ext])
    api.upsert(doc)
    if on_listed:
        on_listed()

    try:
        write_script(doc, folder)
        (folder / "doc.json").write_text(json.dumps(doc, indent=2))
        render(api, doc_id)
    except Exception as e:
        doc.update(status="failed", error=str(e))
        (folder / "doc.json").write_text(json.dumps(doc, indent=2))
        api.upsert(doc)
        raise
    return doc_id


def write_script(doc, folder):
    ext = "." + doc["kind"]
    source = folder / "page.html" if ext in {".html", ".htm"} else folder / f"original{ext}"
    title, markdown = extract(source, doc.get("sourceUrl"))
    script = to_script(markdown)
    if not title or len(title) <= 3 or re.fullmatch(r"(untitled|microsoft word.*|document\d*)", title, re.I):
        first = re.search(r"^# (.+)$", script[:3000], re.M)
        title = first.group(1) if first else ""
    if title:
        doc["title"] = title
    if len(script.split()) < 20:
        raise ValueError("no readable text found (a scanned PDF needs OCR first)")
    (folder / "text.md").write_text(script)


def refresh(api, doc_id):
    folder = LIBRARY / doc_id
    doc = json.loads((folder / "doc.json").read_text())
    log(f"{doc['title']}: extracting the text again")
    write_script(doc, folder)
    (folder / "doc.json").write_text(json.dumps(doc, indent=2))
    render(api, doc_id)


def render(api, doc_id):
    folder = LIBRARY / doc_id
    doc = json.loads((folder / "doc.json").read_text())
    chapters = parse_script((folder / "text.md").read_text())
    words = sum(len(p.split()) for ch in chapters for p in ch["paragraphs"])
    log(f"  {words:,} words, {len(chapters)} chapters, voice {VOICE}")
    if not doc.get("audioKey"):
        doc.update(status="processing", error=None)
        api.upsert(doc)

    def report(fraction, seconds_left):
        try:
            api.progress(doc_id, fraction, seconds_left)
        except requests.RequestException as e:
            log(f"  couldn't report progress: {e}")

    audio = folder / "audio.mp3"
    duration, marks = render_audio(chapters, audio, doc["title"], report)
    upload_audio(api, folder, doc, duration, marks, words)


def publish(api, doc_id):
    from mutagen.id3 import ID3
    from mutagen.mp3 import MP3

    folder = LIBRARY / doc_id
    doc = json.loads((folder / "doc.json").read_text())
    chapters = parse_script((folder / "text.md").read_text())
    words = sum(len(p.split()) for ch in chapters for p in ch["paragraphs"])
    audio = folder / "audio.mp3"
    frames = sorted(ID3(audio).getall("CHAP"), key=lambda f: f.start_time)
    marks = [{"title": f.sub_frames["TIT2"].text[0], "start": round(f.start_time / 1000, 2)} for f in frames]
    log(f"{doc['title']}: uploading the existing audio")
    upload_audio(api, folder, doc, MP3(audio).info.length, marks, words)


def upload_audio(api, folder, doc, duration, marks, words):
    doc_id = doc["id"]
    audio = folder / "audio.mp3"
    version = secrets.token_hex(3)
    doc.update(
        status="ready",
        audioKey=f"docs/{doc_id}/audio-{version}.mp3",
        audioBytes=audio.stat().st_size,
        duration=round(duration, 1),
        chapters=marks,
        words=words,
        voice=VOICE,
        renderedAt=now(),
    )
    api.upload(doc["audioKey"], audio, "audio/mpeg")
    api.upsert(doc)
    (folder / "doc.json").write_text(json.dumps(doc, indent=2))
    log(f"  ready: {duration / 60:.1f} min, {audio.stat().st_size / 1e6:.1f} MB")


def resolve_feed_url(url):
    handle = re.fullmatch(r"https://substack\.com/@([\w-]+)", url)
    if not handle:
        return url
    r = requests.get(f"https://substack.com/api/v1/user/{handle.group(1)}/public_profile", headers={"User-Agent": USER_AGENT}, timeout=30)
    if r.status_code == 404:
        raise ValueError("there's no Substack profile with that handle")
    r.raise_for_status()
    publication = r.json().get("primaryPublication")
    if not publication:
        raise ValueError("that profile has no newsletter of its own; paste the newsletter's link instead")
    return f"https://{publication.get('custom_domain') or publication['subdomain'] + '.substack.com'}/feed"


def read_feed(subscription):
    from lxml import etree

    r = requests.get(resolve_feed_url(subscription["feedUrl"]), headers={"User-Agent": USER_AGENT}, timeout=60)
    if r.status_code == 404:
        raise ValueError("there's no newsletter at this address")
    r.raise_for_status()
    try:
        channel = etree.fromstring(r.content, etree.XMLParser(resolve_entities=False)).find("channel")
    except etree.XMLSyntaxError:
        channel = None
    if channel is None:
        raise ValueError("this site has no feed to follow")

    posts = []
    for item in channel.findall("item"):
        url, published = (item.findtext("link") or "").strip(), item.findtext("pubDate")
        if not URL.match(url) or not published:
            continue
        body = item.findtext("{http://purl.org/rss/1.0/modules/content/}encoded") or ""
        posts.append({
            "title": (item.findtext("title") or url).strip(),
            "url": url,
            "publishedAt": parsedate_to_datetime(published).astimezone(timezone.utc).isoformat(),
            "guid": item.findtext("guid") or url,
            "is_paid": bool(re.search(r">\s*Read more\s*</a>\s*</p>\s*$", body)),
        })
    posts.sort(key=lambda p: datetime.fromisoformat(p["publishedAt"]))

    seen = subscription.get("seen") or []
    followed_at = datetime.fromisoformat(subscription["addedAt"])
    new = [p for p in posts if datetime.fromisoformat(p["publishedAt"]) > followed_at and p["guid"] not in seen]
    public = lambda p: {k: p[k] for k in ("title", "url", "publishedAt")}
    report = {
        "feedUrl": r.url,
        "title": (channel.findtext("title") or "").strip() or subscription["title"],
        "error": None,
        "latest": public(posts[-1]) if posts else None,
        "seen": (seen + [p["guid"] for p in new])[-200:],
        "queue": [public(p) for p in new if not p["is_paid"]],
    }
    paid = [p for p in new if p["is_paid"]]
    if paid:
        report["skipped"] = public(paid[-1])
    return report


def check_subscriptions(api):
    for subscription in api.subscriptions():
        checked_at = subscription.get("checkedAt")
        if checked_at and time.time() - datetime.fromisoformat(checked_at).timestamp() < FEED_CHECK_SECONDS:
            continue
        try:
            report = read_feed(subscription)
        except Exception as e:
            log(f"couldn't check {subscription['title']}: {e}")
            is_unreachable = isinstance(e, (requests.ConnectionError, requests.Timeout))
            report = {"error": "couldn't reach this site" if is_unreachable else str(e)}
        for post in report.get("queue", []):
            log(f"new post from {report['title']}: {post['title']}")
        api.report_subscription({"id": subscription["id"], **report})


def sync(api):
    INBOX.mkdir(parents=True, exist_ok=True)
    FAILED.mkdir(parents=True, exist_ok=True)
    for path in sorted(INBOX.iterdir()):
        if path.name.startswith(".") or path.suffix == ".icloud" or not path.is_file():
            continue
        try:
            ingest(api, path, path.name)
            path.unlink()
        except Exception as e:
            log(f"failed: {path.name}: {e}")
            shutil.move(path, FAILED / path.name)
            (FAILED / f"{path.name}.error.txt").write_text(f"{e}\n\n{traceback.format_exc()}")

    try:
        check_subscriptions(api)
    except requests.RequestException as e:
        log(f"couldn't check subscriptions: {e}")

    for obj in api.inbox():
        process_inbox_item(api, obj)


def retry(api, doc_id):
    from mutagen.id3 import ID3, ID3NoHeaderError

    folder = LIBRARY / doc_id
    if not (folder / "doc.json").exists():
        raise ValueError("this Mac has no copy of the document; delete it and add it again")
    doc = json.loads((folder / "doc.json").read_text())
    if doc["status"] == "ready":
        log(f"{doc['title']}: already ready, nothing to retry")
        api.upsert(doc)
        return
    audio, script = folder / "audio.mp3", folder / "text.md"
    try:
        is_audio_complete = script.exists() and audio.stat().st_mtime > script.stat().st_mtime and bool(ID3(audio).getall("CHAP"))
    except (FileNotFoundError, ID3NoHeaderError):
        is_audio_complete = False
    try:
        if is_audio_complete:
            publish(api, doc_id)
        elif script.exists():
            log(f"{doc['title']}: rendering again")
            render(api, doc_id)
        else:
            refresh(api, doc_id)
    except Exception as e:
        doc.update(status="failed", error=str(e))
        (folder / "doc.json").write_text(json.dumps(doc, indent=2))
        api.upsert(doc)
        raise


def process_inbox_item(api, obj):
    key = obj["key"]
    if obj.get("retry"):
        api.delete(key)
        try:
            retry(api, obj["retry"])
        except Exception as e:
            log(f"retry failed: {obj['retry']}: {e}")
        return
    name = obj.get("fileName") or key.rsplit("/", 1)[-1]
    url = obj.get("url")
    listed = []

    def on_listed():
        api.delete(key)
        listed.append(True)

    tmp = HOME / "Library/Caches/reading-pipeline/download"
    tmp.mkdir(parents=True, exist_ok=True)
    try:
        if url and not obj.get("captured"):
            ingest_url(api, url, on_listed)
            return
        if obj.get("captured"):
            name = f"{slugify(name)[:-5]}.html"
        local = tmp / name
        api.download(key, local)
        try:
            ingest(api, local, name, source_url=url, on_listed=on_listed)
        finally:
            local.unlink(missing_ok=True)
    except Exception as e:
        log(f"failed: {name}: {e}")
        if url and not listed:
            api.upsert({"id": slugify(name), "title": name, "fileName": name, "kind": "link", "addedAt": now(),
                        "status": "failed", "error": str(e), "originalKey": "", "sourceUrl": url})
    finally:
        if not listed:
            api.delete(key)


def main():
    parser = argparse.ArgumentParser(prog="reading")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("sync", help="process the iCloud inbox and files uploaded on the site")
    add = sub.add_parser("add", help="process a local file or a web page now")
    add.add_argument("file")
    rend = sub.add_parser("render", help="re-render audio after editing ~/Reading/library/<id>/text.md")
    rend.add_argument("id")
    ref = sub.add_parser("refresh", help="extract the text again from the original (losing edits to text.md), then re-render")
    ref.add_argument("id")
    pub = sub.add_parser("publish", help="upload ~/Reading/library/<id>/audio.mp3 as it is, after a render whose upload failed")
    pub.add_argument("id")
    sub.add_parser("list", help="list local documents")
    args = parser.parse_args()

    if args.cmd == "list":
        for doc_json in sorted(LIBRARY.glob("*/doc.json")):
            d = json.loads(doc_json.read_text())
            print(f"{d['id']:<48} {d['status']:<10} {d['title']}")
        return

    LOCK.parent.mkdir(parents=True, exist_ok=True)
    with open(LOCK, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if args.cmd == "sync":
                log("another run is in progress")
                return
            log("waiting for the current run to finish")
            fcntl.flock(lock, fcntl.LOCK_EX)
        api = Api()
        if args.cmd == "sync":
            sync(api)
        elif args.cmd == "add":
            if URL.match(args.file):
                ingest_url(api, args.file)
            else:
                path = Path(args.file).expanduser().resolve()
                ingest(api, path, path.name)
        elif args.cmd == "render":
            render(api, args.id)
        elif args.cmd == "refresh":
            refresh(api, args.id)
        elif args.cmd == "publish":
            publish(api, args.id)


if __name__ == "__main__":
    main()
