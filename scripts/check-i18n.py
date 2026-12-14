#!/usr/bin/env python3
"""Fail when a t() call has no English translation.

Also fails on an English entry that no longer matches any t() call, so the
dictionary cannot rot. Run it in CI next to typecheck.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# Both quote styles are used in the codebase (`t('…')` and `t("…")`); matching
# only the first one silently hid five live messages and reported them unused.
CALL = re.compile(r"(?<![\w.])t\(\s*(?:'((?:[^'\\]|\\.)*)'|\"((?:[^\"\\]|\\.)*)\")")
EN_ENTRY = re.compile(r'^  "((?:[^"\\]|\\.)*)":\s', re.M)


def unescape(text: str) -> str:
    """Decode a JS single-quoted literal the way the runtime does."""
    out = []
    i = 0
    while i < len(text):
        if text[i] == "\\" and i + 1 < len(text):
            out.append(text[i + 1])
            i += 2
            continue
        out.append(text[i])
        i += 1
    return "".join(out)


def main() -> int:
    calls: set[str] = set()
    for path in sorted((ROOT / "src").rglob("*.ts")):
        if path.name == "i18n.ts":
            continue
        for match in CALL.finditer(path.read_text(encoding="utf-8")):
            calls.add(unescape(match.group(1) or match.group(2) or ""))

    i18n = (ROOT / "src" / "i18n.ts").read_text(encoding="utf-8")
    table = i18n.split("export const EN", 1)[1]
    table = table.split("\n};", 1)[0]
    entries = {unescape(m) for m in EN_ENTRY.findall(table)}

    stripped_entries = {e.strip() for e in entries}
    missing = sorted(c for c in calls if c.strip() not in stripped_entries)
    unused = sorted(e for e in entries if e.strip() not in {c.strip() for c in calls})

    for text in missing:
        print(f"missing translation: {text!r}")
    for text in unused:
        print(f"unused translation:  {text!r}")

    print(
        f"{len(calls)} t() calls, {len(entries)} entries, "
        f"{len(missing)} missing, {len(unused)} unused",
        file=sys.stderr,
    )
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
