"""Reads one page of a PDF with PaddleOCR (Hindi and English).

POST /ocr?page=3   body: the PDF; answer: {"text": "..."}. 422: this page cannot be read.
GET  /health       200 when the models are loaded.

Only for the internal network: there is no authentication. Pages are read one at a time.
"""

import json
import logging
import os
import statistics
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

MAX_BODY_BYTES = 50 * 1024 * 1024
MAX_WAITING = 10
DPI = 200
MAX_SIDE_PX = 2400  # large drawings are made smaller; A4 at 200 dpi is 2339
# A file that hangs the reader must not block the others: the process ends and Docker restarts it.
MAX_PAGE_SECONDS = 60

DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")
log = logging.getLogger("ocr")


def lines_of(boxes, texts):
    """Joins the pieces that stand next to each other, so a table row stays on one line."""
    pieces = sorted(zip(boxes, texts), key=lambda piece: piece[0][1] + piece[0][3])
    rows = []
    for (left, top, right, bottom), text in pieces:
        middle, height = (top + bottom) / 2, bottom - top
        if rows and abs(middle - statistics.mean(rows[-1]["middles"])) < 0.5 * min(
            height, rows[-1]["height"]
        ):
            rows[-1]["middles"].append(middle)
            rows[-1]["pieces"].append((left, text))
        else:
            rows.append({"middles": [middle], "height": height, "pieces": [(left, text)]})
    return "\n".join(" ".join(text for _, text in sorted(row["pieces"])) for row in rows)


class Reader:
    def __init__(self):
        from paddleocr import PaddleOCR

        self._ocr = PaddleOCR(
            engine="onnxruntime",
            engine_config={
                "intra_op_num_threads": int(os.environ.get("OCR_THREADS", "2")),
                "enable_cpu_mem_arena": False,  # gives memory back after every page
                "log_severity_level": 3,
            },
            text_detection_model_name="PP-OCRv5_mobile_det",
            text_recognition_model_name="devanagari_PP-OCRv5_mobile_rec",
            doc_orientation_classify_model_name="PP-LCNet_x1_0_doc_ori",
            use_doc_orientation_classify=True,  # pages scanned sideways
            use_doc_unwarping=False,
            use_textline_orientation=False,
            text_det_limit_side_len=1280,
            text_det_limit_type="max",
            text_rec_score_thresh=0.5,
        )

    def read(self, pdf, page):
        """The text of a page (counted from 1), or None when it cannot be opened."""
        import pypdfium2

        try:
            document = pypdfium2.PdfDocument(pdf)
        except pypdfium2.PdfiumError:
            return None
        try:
            if not 1 <= page <= len(document):
                return None
            sheet = document[page - 1]
            scale = min(DPI / 72, MAX_SIDE_PX / max(*sheet.get_size(), 1))
            image = sheet.render(scale=scale, rev_byteorder=False).to_numpy()[:, :, :3].copy()
        except pypdfium2.PdfiumError:
            return None
        finally:
            document.close()
        result = self._ocr.predict(image)[0]
        return lines_of(result["rec_boxes"].tolist(), result["rec_texts"]).translate(DIGITS)


def make_server(reader, port):
    waiting = threading.BoundedSemaphore(MAX_WAITING)
    one_at_a_time = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        timeout = 30  # for a client that stops sending

        def do_GET(self):
            self._answer(200 if self.path == "/health" else 404, {})

        def do_POST(self):
            url = urlparse(self.path)
            page = parse_qs(url.query).get("page", [""])[0]
            length = self.headers.get("Content-Length", "")
            if url.path != "/ocr":
                return self._answer(404, {})
            if not (page.isascii() and page.isdigit() and length.isascii() and length.isdigit()):
                return self._answer(400, {"error": "page and Content-Length are required"})
            if int(length) > MAX_BODY_BYTES:
                return self._answer(413, {"error": "the file is too large"})
            if not waiting.acquire(blocking=False):
                return self._answer(503, {"error": "too many pages are waiting"})
            try:
                pdf = self.rfile.read(int(length))
                with one_at_a_time:
                    watchdog = threading.Timer(MAX_PAGE_SECONDS, give_up)
                    watchdog.daemon = True
                    watchdog.start()
                    try:
                        text = reader.read(pdf, int(page))
                    finally:
                        watchdog.cancel()
            except Exception:
                log.exception("a page could not be read")
                return self._answer(500, {"error": "the page could not be read"})
            finally:
                waiting.release()
            if text is None:
                return self._answer(422, {"error": "the page cannot be opened"})
            self._answer(200, {"text": text})

        def _answer(self, status, body):
            data = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_args):
            pass  # no line per request

    return ThreadingHTTPServer(("0.0.0.0", port), Handler)


def give_up():
    log.error("a page took more than %d seconds; restarting", MAX_PAGE_SECONDS)
    os._exit(1)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    server = make_server(Reader(), int(os.environ.get("PORT", "8868")))
    log.info("ready")
    server.serve_forever()
