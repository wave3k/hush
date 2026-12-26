#!/usr/bin/env python3
"""Fail when a t() call has no English translation.

Also fails on an error message that never goes through t(), which would stay in
French in every language. English entries that match no t() call are listed, but
do not fail: some are looked up through a variable. Run it in CI next to
typecheck.
"""
import bisect
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# Both quote styles are used in the codebase (`t('…')` and `t("…")`); matching
# only the first one silently hid five live messages and reported them unused.
CALL = re.compile(r"(?<![\w.])t\(\s*(?:'((?:[^'\\]|\\.)*)'|\"((?:[^\"\\]|\\.)*)\")")
EN_ENTRY = re.compile(r'^  "((?:[^"\\]|\\.)*)":\s', re.M)

# count(n, 'one', 'many') and named(…) translate both words themselves.
PLURAL = re.compile(r"(?<![\w.])(?:count|named)\([^'\"`;]*?,\s*'((?:[^'\\]|\\.)*)',\s*'((?:[^'\\]|\\.)*)'")
RAISED = re.compile(r"new (?:Hush|Auth|NoDaemon)Error\(\s*(?=['\"`])")


def raw_text(source: str, start: int) -> str:
    """Literal text of the string at `start`, without its ${…} parts."""
    quote = source[start]
    out = []
    i = start + 1
    while i < len(source) and source[i] != quote:
        if source[i] == "\\":
            i += 2
            continue
        if quote == "`" and source.startswith("${", i):
            depth = 1
            i += 2
            while i < len(source) and depth:
                depth += {"{": 1, "}": -1}.get(source[i], 0)
                i += 1
            continue
        out.append(source[i])
        i += 1
    return "".join(out)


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
    raw: list[str] = []
    for path in sorted((ROOT / "src").rglob("*.ts")):
        if path.name == "i18n.ts":
            continue
        source = path.read_text(encoding="utf-8")
        for match in CALL.finditer(source):
            calls.add(unescape(match.group(1) or match.group(2) or ""))
        for match in PLURAL.finditer(source):
            calls.update(unescape(word) for word in match.groups())
        lines = [m.start() for m in re.finditer("\n", source)]
        for match in RAISED.finditer(source):
            text = raw_text(source, match.end())
            if re.search(r"[^\W\d_]", text):
                line = bisect.bisect_left(lines, match.start()) + 1
                raw.append(f"{path.relative_to(ROOT).as_posix()}:{line}: {text!r}")

    i18n = (ROOT / "src" / "i18n.ts").read_text(encoding="utf-8")
    table = i18n.split("export const EN", 1)[1]
    table = table.split("\n};", 1)[0]
    entries = {unescape(m) for m in EN_ENTRY.findall(table)}

    stripped_entries = {e.strip() for e in entries}
    missing = sorted(c for c in calls if c.strip() not in stripped_entries)
    unused = sorted(e for e in entries if e.strip() not in {c.strip() for c in calls})

    for text in missing:
        print(f"missing translation: {text!r}")
    for text in raw:
        print(f"error outside t():   {text}")
    for text in unused:
        print(f"unused translation:  {text!r}")

    print(
        f"{len(calls)} t() calls, {len(entries)} entries, "
        f"{len(missing)} missing, {len(unused)} unused, {len(raw)} raw errors",
        file=sys.stderr,
    )
    return 1 if missing or raw else 0


if __name__ == "__main__":
    sys.exit(main())
