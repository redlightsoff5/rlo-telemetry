"""Every local asset the page links must be served from the per-deploy prefix.

A stylesheet left on an unversioned URL can be served stale by the CDN against
new markup after a deploy, which is the failure the prefix exists to prevent.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import app as flaskapp  # noqa: E402


class AssetVersioningTests(unittest.TestCase):
    def setUp(self):
        self.client = flaskapp.app.test_client()
        self.html = self.client.get("/").get_data(as_text=True)

    def test_every_local_stylesheet_is_versioned(self):
        """Icons may stay unversioned; code that the markup depends on may not."""
        sheets = re.findall(r'<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"', self.html)
        sheets += re.findall(r'<link[^>]*href="([^"]+)"[^>]*rel="stylesheet"', self.html)
        local = [h for h in sheets if not h.startswith(("http://", "https://", "//"))]
        self.assertTrue(local, "no local stylesheets found in the page")
        unversioned = [h for h in local if not h.startswith("/v/")]
        self.assertEqual(unversioned, [], f"unversioned stylesheets: {unversioned}")

    def test_telemetry_stylesheet_is_versioned(self):
        self.assertNotIn('href="css/telemetry.css"', self.html)
        self.assertRegex(self.html, r'href="/v/[0-9a-f]{8}/css/telemetry\.css"')

    def test_entry_script_is_versioned(self):
        self.assertRegex(self.html, r'src="/v/[0-9a-f]{8}/js/main\.js"')

    def test_versioned_assets_are_served(self):
        for href in re.findall(r'href="(/v/[^"]+)"', self.html):
            with self.subTest(href=href):
                self.assertEqual(self.client.get(href).status_code, 200)


if __name__ == "__main__":
    unittest.main()
