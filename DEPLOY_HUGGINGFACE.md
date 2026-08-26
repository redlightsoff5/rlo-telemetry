# Deploying RLO Telemetry to your HuggingFace Space

This replaces the app at **huggingface.co/spaces/redlightsoff5/rlotelemetry**
with this version, running as a **Docker Space**.

The repo is already set up for it:
- `Dockerfile` — builds the image, runs the Flask app on port **7860**.
- `README.md` — has the HuggingFace front matter (`sdk: docker`, `app_port: 7860`).
- `.dockerignore` — keeps the big `.venv/` and `cache/` out of the image.

The `hf` CLI and `pip-system-certs` (the SSL fix for this machine) are already
installed in `.venv`, so there's nothing else to install.

## 1. Get a write token (once)

Go to <https://huggingface.co/settings/tokens> → **Create new token** →
type **Write** → copy it. (You stay logged into your own account.)

## 2. Log in and push (PowerShell, in this folder)

```powershell
cd "C:\Users\apari\Claude code\f1-insights-hub"

.venv\Scripts\hf.exe auth login          # paste your WRITE token (it stays hidden), answer n to the git-credential question
.venv\Scripts\hf.exe auth whoami         # should print: redlightsoff5

# Clean replace: --delete "*" removes the old files, the upload adds the new ones
.venv\Scripts\hf.exe upload redlightsoff5/rlotelemetry . . --repo-type=space --delete "*" --exclude ".venv/*" --exclude "cache/*" --exclude ".git/*" --exclude ".claude/*" --exclude "**/__pycache__/*" --exclude "audit-evidence/*" --exclude "export-review/*"
```

HuggingFace detects the `Dockerfile`, rebuilds the Space automatically (watch the
**Building** logs on the Space page), and goes live in a few minutes.

## 3. (Important) About live F1 data on HuggingFace

The app pulls data from two places:

- **Ergast** (results, standings, season overview, driver ranking) — always works.
- **F1 live-timing CDN** (lap times, telemetry, tyres, sectors, track map, weather,
  dominance) — this CDN **blocks some datacenter IPs with a 403**. It may work fine
  from HuggingFace's servers, or it may not — we can only know by testing the live
  Space.

**Plan:** deploy first and open a race session.
- If telemetry/laps load → done, everything works. 🎉
- If they fail with a 403 / "couldn't fetch" message → we add a **cache-warming**
  step (pre-fetch the sessions you care about into `cache/` and ship that in the
  image), which is exactly what your previous Space did with `warm_cache.py`. Tell
  me and I'll set it up.

## Note
I can't push to your Space for you — that needs your HuggingFace login. The two
commands above do it under your own account. If anything errors during the build,
paste me the log and I'll fix it.
