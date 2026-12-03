FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Pre-download models at build time (not at every container start)
RUN python -c "from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8')"

COPY download_models.sh .
RUN apt-get update && apt-get install -y --no-install-recommends curl bzip2 \
    && ./download_models.sh \
    && apt-get purge -y curl bzip2 && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# WARNING: every NEW module must be added here, otherwise the container
# starts with a ModuleNotFoundError. On 2026-07-24 a missing accounts.py
# caused a production outage. (2026-12: dictionary.py was missing the same way.)
COPY app.py accounts.py diarize.py dictionary.py meetings.py fusion.py introductions.py identify.py shares.py ./
# Build-time guard: every unconditional top-level import of app.py must resolve
# inside the image, so a forgotten module fails the BUILD, not production.
# (memory.py is imported inside try/except on purpose and is not checked.)
RUN python -c "import ast,importlib.util as u;t=ast.parse(open('app.py').read());n=[a.name.split('.')[0] for s in t.body if isinstance(s,ast.Import) for a in s.names]+[s.module.split('.')[0] for s in t.body if isinstance(s,ast.ImportFrom) and s.module and not s.level];m=sorted({x for x in n if u.find_spec(x) is None});assert not m,f'modules missing from the image: {m}'"

EXPOSE 8040

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8040", "--workers", "1"]
