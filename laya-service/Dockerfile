FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    USE_TF=0 \
    HF_HOME=/models

WORKDIR /srv
# CPU-only torch first, so laya doesn't pull the multi-GB CUDA build.
RUN pip install --index-url https://download.pytorch.org/whl/cpu "torch>=2.0"
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY app ./app

# The model (~1.7 GB) downloads into /models on first start; compose keeps it in a volume.
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
