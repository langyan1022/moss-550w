"""Route standalone diagnostics through the corresponding verification suite."""

import argparse
from collections.abc import Mapping
import os
from pathlib import Path
import subprocess
import sys


BILIBILI_SUITES = {
    "v104_subtraction_and_mobile_bili": "testkit.bilibili_checks.mobile",
    "v105_bili_multip_and_vision": "testkit.bilibili_checks.multi_page",
    "v106_brain_bili_and_holo_stage": "testkit.bilibili_checks.brain_stage",
}

SPEECH_SUITES = {
    "optional-imports": "testkit.speech_checks.omnivoice_optional_imports",
    "chat-prepare": "testkit.speech_checks.chat_prepare",
    "continuity": "testkit.speech_checks.continuity",
    "delivery": "testkit.speech_checks.delivery",
    "long-reading": "testkit.speech_checks.long_reading",
    "prepare-ab": "testkit.speech_checks.prepare_ab",
    "verse-asr": "testkit.speech_checks.verse_asr",
}

WEATHER_SUITES = {
    "access": "testkit.weather_checks.delegation_access",
    "location": "testkit.weather_checks.browser_location",
}


def bilibili_suite_registered(suite: str, module: str, gate_source: str) -> bool:
    return (
        BILIBILI_SUITES.get(suite) == module
        and "for suite in BILIBILI_SUITES:" in gate_source
        and '"verify_v103_bilibili_video.py", "--suite", suite' in gate_source
    )


def dispatch_domain_suite(suites: Mapping[str, str]) -> None:
    """Keep the default suite and pass a selected diagnostic its original CLI args."""
    if sys.argv[1:2] != ["--suite"]:
        return
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--suite", choices=suites, required=True)
    selected = parser.parse_args(sys.argv[1:3])
    root = Path(__file__).resolve().parents[1]
    python_path = os.pathsep.join(filter(None, (str(root), os.environ.get("PYTHONPATH"))))
    result = subprocess.run(
        [sys.executable, "-m", suites[selected.suite], *sys.argv[3:]],
        env={**os.environ, "PYTHONPATH": python_path},
        check=False,
    )
    raise SystemExit(result.returncode)
