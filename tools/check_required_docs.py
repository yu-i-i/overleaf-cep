#!/usr/bin/env python3
"""Check that the public project documentation entry points exist and are non-empty."""

from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
REQUIRED = (
    "README.md",
    "AGENTS.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "CODE_OF_CONDUCT.md",
    "SECURITY.md",
    "docs/START-HERE.md",
    "docs/ARCHITECTURE.md",
    "docs/FEATURES.md",
    "docs/INSTALLATION.md",
    "docs/CONFIGURATION.md",
    "docs/UPGRADING.md",
    "docs/MIGRATION.md",
    "docs/ROLLBACK.md",
    "docs/SECURITY.md",
    "docs/MULTIUSER.md",
    "docs/COMPILATION.md",
    "docs/TEXRES.md",
    "docs/PYTHON.md",
    "docs/NEXTCLOUD.md",
    "docs/GITHUB.md",
    "docs/MCP-COMPATIBILITY.md",
    "docs/TESTING.md",
    "docs/UPSTREAM-SYNC.md",
    "docs/ROADMAP.md",
    "docs/DECISIONS.md",
)

def main() -> int:
    errors: list[str] = []
    for relative in REQUIRED:
        path = ROOT / relative
        if not path.is_file():
            errors.append(f"missing: {relative}")
            continue
        content = path.read_text(encoding="utf-8").strip()
        if not content:
            errors.append(f"empty: {relative}")
        elif not re.search(r"^#\s+\S", content, flags=re.MULTILINE):
            errors.append(f"missing top-level heading: {relative}")

    if errors:
        print("Documentation check failed:")
        for error in errors:
            print(f" - {error}")
        return 1

    print(f"Documentation check passed ({len(REQUIRED)} required files).")
    return 0

if __name__ == "__main__":
    sys.exit(main())
