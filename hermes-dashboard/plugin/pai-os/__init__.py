"""Personal AI OS dashboard plugin.

Dashboard-only: the tab lives in dashboard/ (manifest.json, dist/, plugin_api.py). This package exists only so
the Hermes agent-side plugin loader has something to import; it registers no tools or hooks.
"""


def register(ctx):  # noqa: ARG001 - Hermes plugin entry point; nothing to register on the agent side
    return None
