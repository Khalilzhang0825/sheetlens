from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

import fixture_builder as fb

REPO_ROOT = Path(__file__).resolve().parents[2]
PYTHONPATH = os.pathsep.join([str(REPO_ROOT / "python"), str(REPO_ROOT / "tests" / "python")])


@pytest.fixture(scope="session")
def fixtures_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return tmp_path_factory.mktemp("fixtures")


@pytest.fixture(scope="session")
def dirty_xlsx(fixtures_dir: Path) -> Path:
    return fb.build_dirty_xlsx(fixtures_dir / "dirty_sales.xlsx")


@pytest.fixture(scope="session")
def clean_xlsx(fixtures_dir: Path) -> Path:
    return fb.build_clean_xlsx(fixtures_dir / "clean.xlsx")


@pytest.fixture(scope="session")
def complex_xlsm(fixtures_dir: Path) -> Path:
    return fb.build_complex_xlsm(fixtures_dir / "complex.xlsm")


@pytest.fixture(scope="session")
def chart_xlsx(fixtures_dir: Path) -> Path:
    return fb.build_chart_only_xlsx(fixtures_dir / "chart.xlsx")


@pytest.fixture(scope="session")
def utf8_csv(fixtures_dir: Path) -> Path:
    return fb.write_csv(fixtures_dir / "stores_utf8.csv", "utf-8-sig")


@pytest.fixture(scope="session")
def gbk_csv(fixtures_dir: Path) -> Path:
    return fb.write_csv(fixtures_dir / "stores_gbk.csv", "gb18030")


@pytest.fixture
def worker_env() -> dict[str, str]:
    env = dict(os.environ)
    env["PYTHONPATH"] = PYTHONPATH
    env["PYTHONUNBUFFERED"] = "1"
    env.pop("SHEETLENS_PLUGINS", None)
    return env


@pytest.fixture(scope="session")
def python_exe() -> str:
    return sys.executable
