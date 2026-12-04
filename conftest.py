"""Collect Vitest `*.test.ts` files for the project's pytest `test_command`.

PactBoard verification runs pytest against TypeScript paths (xunit1 `file`
attributes). This collector lists and runs those files with Vitest and exposes
each Vitest `it(...)` as a pytest item so AC node ids such as
`find.test.ts::raw and preview give the same count for a literal query` match.
"""

from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path

import pytest


def pytest_collect_file(parent, file_path=None, path=None):
    p = Path(file_path) if file_path is not None else Path(str(path))
    if p.suffix == ".ts" and p.name.endswith(".test.ts"):
        return VitestFile.from_parent(parent, path=p)
    return None


def _desktop_root(ts_path: Path) -> Path:
    for candidate in (ts_path.parent, *ts_path.parents):
        pkg = candidate / "package.json"
        if not pkg.is_file():
            continue
        text = pkg.read_text(encoding="utf-8")
        if '"vitest"' in text:
            return candidate
    raise pytest.UsageError(f"no package.json with vitest above {ts_path}")


def _vitest_bin(desktop: Path) -> Path:
    bin_path = desktop / "node_modules" / ".bin" / "vitest"
    if not bin_path.exists():
        subprocess.run(["npm", "ci"], cwd=desktop, check=True)
    if not bin_path.exists():
        raise pytest.UsageError(f"vitest missing after npm ci in {desktop}")
    return bin_path


def _list_names(ts_path: Path, desktop: Path, vitest: Path) -> list[str]:
    rel = ts_path.resolve().relative_to(desktop.resolve()).as_posix()
    proc = subprocess.run(
        [str(vitest), "list", rel],
        cwd=desktop,
        check=False,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise pytest.UsageError(
            f"vitest list failed ({proc.returncode}) for {rel}:\n{proc.stderr or proc.stdout}"
        )
    prefix = f"{rel} > "
    names: list[str] = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.startswith(prefix):
            names.append(line[len(prefix) :])
    if not names:
        raise pytest.UsageError(f"vitest list produced no tests for {rel}:\n{proc.stdout}")
    return names


def _run_vitest(ts_path: Path, desktop: Path, vitest: Path) -> dict[str, dict]:
    rel = ts_path.resolve().relative_to(desktop.resolve()).as_posix()
    with tempfile.NamedTemporaryFile(prefix="vitest-", suffix=".json", delete=False) as tmp:
        out_path = Path(tmp.name)
    try:
        proc = subprocess.run(
            [str(vitest), "run", rel, "--reporter=json", f"--outputFile={out_path}"],
            cwd=desktop,
            check=False,
            capture_output=True,
            text=True,
        )
        try:
            payload = json.loads(out_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as err:
            raise pytest.UsageError(
                f"vitest json report missing for {rel} (exit {proc.returncode}): "
                f"{err}\n{proc.stderr or proc.stdout}"
            ) from err
    finally:
        out_path.unlink(missing_ok=True)

    results: dict[str, dict] = {}
    for suite in payload.get("testResults") or []:
        for case in suite.get("assertionResults") or []:
            ancestors = case.get("ancestorTitles") or []
            title = case.get("title") or ""
            name = " > ".join([*ancestors, title]) if title else ""
            if name:
                results[name] = case
    if proc.returncode != 0 and not results:
        raise pytest.UsageError(
            f"vitest run failed ({proc.returncode}) for {rel}:\n{proc.stderr or proc.stdout}"
        )
    return results


class VitestFile(pytest.File):
    def collect(self):
        self._desktop = _desktop_root(self.path)
        self._vitest = _vitest_bin(self._desktop)
        self._results = None
        for name in _list_names(self.path, self._desktop, self._vitest):
            yield VitestItem.from_parent(self, name=name)

    def results(self) -> dict[str, dict]:
        if self._results is None:
            self._results = _run_vitest(self.path, self._desktop, self._vitest)
        return self._results


class VitestItem(pytest.Item):
    def runtest(self):
        case = self.parent.results().get(self.name)
        if case is None:
            raise VitestFailure(f"vitest produced no result for {self.name!r}")
        status = case.get("status")
        if status == "passed":
            return
        messages = case.get("failureMessages") or []
        detail = "\n".join(messages) if messages else f"status={status}"
        raise VitestFailure(detail)

    def repr_failure(self, excinfo):
        if excinfo.errisinstance(VitestFailure):
            return str(excinfo.value)
        return super().repr_failure(excinfo)

    def reportinfo(self):
        return self.path, None, self.name


class VitestFailure(Exception):
    pass
