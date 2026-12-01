"""Serve the app under a URL prefix, e.g. http://localhost/dataforge when it is an IIS application."""


class PrefixMiddleware:
    """Strip ``prefix`` from incoming paths and set SCRIPT_NAME, so Flask's url_for() includes it.

    Paths without the prefix are passed through unchanged, so the app works whether or not the
    proxy in front of it forwards the prefix.
    """

    def __init__(self, app, prefix: str):
        self.app = app
        self.prefix = prefix.rstrip("/")
        self._prefix_lower = self.prefix.lower()

    def __call__(self, environ, start_response):
        path = environ.get("PATH_INFO", "") or "/"
        lower = path.lower()  # IIS paths are case-insensitive
        if lower == self._prefix_lower or lower.startswith(self._prefix_lower + "/"):
            path = path[len(self.prefix):] or "/"
        environ["PATH_INFO"] = path
        environ["SCRIPT_NAME"] = self.prefix
        return self.app(environ, start_response)
