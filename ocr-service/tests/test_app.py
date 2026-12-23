"""Run in the image: python -m unittest discover -s tests"""

import http.client
import json
import sys
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1]))
from app import MAX_BODY_BYTES, Reader, lines_of, make_server

PDF = (Path(__file__).parent / "hindi.pdf").read_bytes()


class LinesTest(unittest.TestCase):
    def test_a_table_row_stays_on_one_line(self):
        boxes = [[300, 12, 400, 32], [10, 50, 90, 70], [10, 10, 90, 30]]
        self.assertEqual(lines_of(boxes, ["49,000", "Fee", "EMD"]), "EMD 49,000\nFee")

    def test_no_text(self):
        self.assertEqual(lines_of([], []), "")


class ServiceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = make_server(Reader(), 0)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def send(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=60)
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        answer = response.status, json.loads(response.read())
        connection.close()
        return answer

    def test_health(self):
        self.assertEqual(self.send("GET", "/health")[0], 200)

    def test_reads_hindi_and_numbers(self):
        status, body = self.send("POST", "/ocr?page=1", PDF)
        self.assertEqual(status, 200)
        for text in ("निविदा सूचना संख्या 47/2026-27", "24,50,000", "49,000", "15.01.2027"):
            self.assertIn(text, body["text"])

    def test_reads_a_page_that_lies_on_its_side(self):
        import pypdfium2

        document = pypdfium2.PdfDocument(PDF)
        document[0].set_rotation(90)
        path = Path("/tmp/rotated.pdf")
        document.save(path)
        _, body = self.send("POST", "/ocr?page=1", path.read_bytes())
        self.assertIn("49,000", body["text"])

    def test_refuses_what_it_cannot_read(self):
        self.assertEqual(self.send("POST", "/ocr?page=2", PDF)[0], 422)
        self.assertEqual(self.send("POST", "/ocr?page=1", b"not a pdf")[0], 422)
        self.assertEqual(self.send("POST", "/ocr?page=x", PDF)[0], 400)
        too_large = {"Content-Length": str(MAX_BODY_BYTES + 1)}
        self.assertEqual(self.send("POST", "/ocr?page=1", None, too_large)[0], 413)


if __name__ == "__main__":
    unittest.main()
