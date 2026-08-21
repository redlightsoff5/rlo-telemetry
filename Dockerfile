# RLO Telemetry — HuggingFace Spaces (Docker SDK) image
FROM python:3.11-slim

# HuggingFace Spaces best practice: run as a non-root user (uid 1000).
RUN useradd -m -u 1000 user
USER user
ENV HOME=/home/user \
    PATH=/home/user/.local/bin:$PATH \
    F1IH_HOST=0.0.0.0 \
    PORT=7860 \
    F1IH_CACHE=/home/user/app/cache \
    PYTHONUNBUFFERED=1

WORKDIR /home/user/app

# Install dependencies first (better layer caching).
COPY --chown=user requirements.txt ./
RUN pip install --no-cache-dir --user -r requirements.txt

# App code.
COPY --chown=user . .

EXPOSE 7860
CMD ["python", "backend/app.py"]
