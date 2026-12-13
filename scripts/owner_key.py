"""Print a new owner API key for a fresh `axe server`, from its ops token.

The server has no instance token: its first credential is the ops token,
which only mints login links. This signs a session in with one (as a
browser would) and creates an API key from it (as the portal's Access page
does). For disposable CI servers (release smoke checks).

Usage: python3 owner_key.py <server url> <ops token file>
"""

import http.cookiejar
import json
import sys
import urllib.error
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Keep the sign-in's 303 (its cookie is all we need, not the page)."""

    def redirect_request(self, *args, **kwargs):
        return None


def main() -> None:
    base, ops_file = sys.argv[1].rstrip("/"), sys.argv[2]
    with open(ops_file) as f:
        ops = f.read().strip()
    jar = http.cookiejar.CookieJar()
    web = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect)

    def post(path: str, body: dict, headers: dict) -> dict:
        req = urllib.request.Request(
            base + path,
            method="POST",
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json", **headers},
        )
        with web.open(req) as r:
            return json.load(r)

    link = post("/api/login-links", {}, {"Authorization": f"Bearer {ops}"})
    # Redeeming the one-time code sets the session cookie (a 303 to `/`).
    try:
        web.open(base + link["path"]).close()
    except urllib.error.HTTPError as e:
        if e.code != 303:
            raise
    if not len(jar):
        raise SystemExit("the login link set no session cookie")
    key = post("/api/tokens", {"label": "ci"}, {"Origin": base})
    print(key["secret"])


if __name__ == "__main__":
    main()
