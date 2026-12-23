# PaddleOCR as a small HTTP service. The models are part of the image, so it needs no internet.
FROM python:3.12-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 \
 && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home ocr
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
# ONNX Runtime would send usage data to Microsoft.
ENV ORT_DISABLE_TELEMETRY=1 PADDLE_PDX_CACHE_HOME=/app/models PYTHONUNBUFFERED=1
COPY app.py ./
RUN python -c "import app; app.Reader()" && chown -R ocr /app/models
ENV PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True HF_HUB_OFFLINE=1
USER ocr
EXPOSE 8868
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=3 \
  CMD ["python", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:8868/health', timeout=4)"]
CMD ["python", "app.py"]
