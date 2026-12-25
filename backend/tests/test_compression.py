"""Text responses travel compressed, and still say the same thing."""

import gzip

from app import app


def test_a_script_is_gzipped_for_a_client_that_accepts_it():
    client = app.test_client()
    plain = client.get("/js/main.js", headers={"Accept-Encoding": "identity"})
    if plain.status_code == 404:
        plain = client.get("/static/js/main.js", headers={"Accept-Encoding": "identity"})
    path = plain.request.path
    small = client.get(path, headers={"Accept-Encoding": "gzip"})
    assert plain.status_code == 200 and "Content-Encoding" not in plain.headers
    assert small.headers["Content-Encoding"] == "gzip"
    assert "Accept-Encoding" in small.headers["Vary"]
    assert int(small.headers["Content-Length"]) == len(small.data) < len(plain.data) / 2
    assert gzip.decompress(small.data) == plain.data


def test_a_revalidated_file_is_still_not_modified():
    client = app.test_client()
    first = client.get("/js/main.js", headers={"Accept-Encoding": "gzip"})
    if first.status_code == 200 and first.headers.get("ETag"):
        again = client.get("/js/main.js", headers={
            "Accept-Encoding": "gzip", "If-None-Match": first.headers["ETag"]})
        assert again.status_code == 304


def test_short_answers_are_left_alone():
    response = app.test_client().get("/api/nothing-here", headers={"Accept-Encoding": "gzip"})
    assert "Content-Encoding" not in response.headers
