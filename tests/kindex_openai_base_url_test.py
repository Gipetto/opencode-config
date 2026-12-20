"""Regression tests for kindex OpenAI provider OPENAI_BASE_URL support (AC1/AC2).

Stdlib-only unittest. Bootstraps imports from the nix-built kindex package and
monkeypatches urllib.request.urlopen to capture the Request; no network calls.
Run with the nix python 3.13 interpreter, e.g.:

  OUT=$(nix build --no-link --print-out-paths .#kindex)
  PY=$(head -1 "$OUT/bin/.kin-wrapped" | cut -c3-)
  "$PY" tests/kindex_openai_base_url_test.py
"""

import json
import os
import re
import site
import subprocess
import unittest
import urllib.request

REPO = "/Users/shawn/.config/opencode"

FAKE_PAYLOAD = {
    "object": "response",
    "status": "completed",
    "output": [
        {
            "type": "message",
            "content": [{"type": "output_text", "text": "ok"}],
        }
    ],
    "usage": {"input_tokens": 1, "output_tokens": 1},
}


def _bootstrap_kindex():
    """Build .#kindex, add every dependency site-packages dir to sys.path."""
    out = subprocess.run(
        ["nix", "build", "--no-link", "--print-out-paths", ".#kindex"],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    with open(os.path.join(out, "bin", ".kin-wrapped")) as fh:
        content = fh.read()
    # The wrapper embeds a Python list of dependency site-packages dirs in
    # /nix/store (line position varies: shebang, coding comment, then the
    # import sys;import site;... line), so scan the whole file.
    for path in re.findall(r"/nix/store/[^\s'\"\]]+", content):
        site.addsitedir(path)
    from kindex import llm

    return llm


class _FakeResponse:
    """Minimal context-manager response returning a fixed JSON body."""

    def __init__(self, payload):
        self._body = json.dumps(payload).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self):
        return self._body


class OpenAIBaseUrlTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.llm = _bootstrap_kindex()

    def setUp(self):
        self.captured = []
        self._orig_urlopen = urllib.request.urlopen
        urllib.request.urlopen = self._fake_urlopen

    def tearDown(self):
        urllib.request.urlopen = self._orig_urlopen

    def _fake_urlopen(self, request, timeout=None):
        self.captured.append(request)
        return _FakeResponse(FAKE_PAYLOAD)

    def _create(self):
        client = self.llm._OpenAIResponsesMessages("test-key")
        return client.create(
            model="gpt-5-nano",
            max_tokens=10,
            messages=[{"role": "user", "content": "hi"}],
        )

    def test_openai_base_url_env_var(self):
        """AC1: OPENAI_BASE_URL set -> POST to <OPENAI_BASE_URL>/responses with
        Authorization: Bearer <api key>.
        Red when: the provider ignores OPENAI_BASE_URL and the hardcoded
        build() URL sends the request to https://api.openai.com/v1/responses.
        """
        os.environ["OPENAI_BASE_URL"] = "http://127.0.0.1:9/v1"
        try:
            self._create()
        finally:
            del os.environ["OPENAI_BASE_URL"]
        request = self.captured[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:9/v1/responses")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-key")

    def test_default_url_unchanged(self):
        """AC2: OPENAI_BASE_URL unset -> URL stays
        https://api.openai.com/v1/responses (default behavior unchanged).
        Red when: a patch changes the default URL or makes the env var
        mandatory.
        """
        os.environ.pop("OPENAI_BASE_URL", None)
        self._create()
        request = self.captured[0]
        self.assertEqual(request.full_url, "https://api.openai.com/v1/responses")

    def test_trailing_slash_normalized(self):
        """AC1 trailing-slash normalization: OPENAI_BASE_URL with a trailing
        slash still yields <base>/responses with exactly one slash.
        Red when: .rstrip("/") is removed from the patch.
        """
        os.environ["OPENAI_BASE_URL"] = "http://127.0.0.1:9/v1/"
        try:
            self._create()
        finally:
            del os.environ["OPENAI_BASE_URL"]
        request = self.captured[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:9/v1/responses")

    def test_empty_env_var_uses_default(self):
        """AC2 default-unchanged for empty env: OPENAI_BASE_URL="" must behave
        as unset and keep https://api.openai.com/v1/responses.
        EXPECTED RED against the current patch (empty string produces
        "/responses") until the patch treats empty as unset.
        """
        os.environ["OPENAI_BASE_URL"] = ""
        try:
            self._create()
        finally:
            del os.environ["OPENAI_BASE_URL"]
        request = self.captured[0]
        self.assertEqual(request.full_url, "https://api.openai.com/v1/responses")


if __name__ == "__main__":
    unittest.main()
