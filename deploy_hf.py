"""One-shot deploy of RLO Telemetry to the HuggingFace Space.

Run AFTER `hf auth login` (so your write token is cached):

    .venv\\Scripts\\python.exe deploy_hf.py

Does a CLEAN replace of redlightsoff5/rlotelemetry: deletes the old files and
uploads this folder (minus the venv/cache/etc.). No shell-quoting headaches.
"""

from huggingface_hub import HfApi

REPO_ID = "redlightsoff5/rlotelemetry"

IGNORE = [
    ".venv/*", "cache/*", ".git/*", ".claude/*",
    "**/__pycache__/*", "*.pyc", "*.log",
    # pytest writes these wherever it is run from. They are gitignored, and the
    # upload reads the folder rather than the repo, so they need naming here
    # too — a public Space has no business carrying a list of test node ids.
    # "**/" needs a folder above it, so the one at the root is named on its own.
    ".pytest_cache/*", "**/.pytest_cache/*",
    # Local-only working artifacts. These are gitignored, so keeping them out
    # of git alone was never enough: this upload reads the FOLDER, not the
    # repo, and would publish ~10 MB of generated evidence renders to a public
    # Space. Anything added to .gitignore for that reason belongs here too.
    "audit-evidence/*", "export-review/*",
    # Feed captures and scraped pages from the F2/F3 timing investigation:
    # working material, not part of the app, and the Space is public.
    "tools/f2f3-feed-audit/*",
]

api = HfApi()
try:
    who = api.whoami()
except Exception:
    raise SystemExit(
        "Not logged in. Run this first, then re-run the script:\n"
        "    .venv\\Scripts\\hf.exe auth login"
    )
print(f"Logged in as: {who.get('name')}")

print(f"Uploading this folder to Space '{REPO_ID}' (clean replace)...")
commit = api.upload_folder(
    folder_path=".",
    repo_id=REPO_ID,
    repo_type="space",
    ignore_patterns=IGNORE,
    delete_patterns=["*"],  # remove everything else that's currently in the Space
    commit_message="Replace with RLO Telemetry (Docker)",
)
print("Done ->", getattr(commit, "commit_url", commit))
print("Now watch the build at https://huggingface.co/spaces/" + REPO_ID)
