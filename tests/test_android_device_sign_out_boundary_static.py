"""Static contracts for the device sign-out steps of the registry process-boundary lane."""

from pathlib import Path
import importlib.util
import re


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "android/scripts/run-registry-process-boundary.sh"
RUNTIME = ROOT / "android/app/src/androidTest/java/io/silentsuite/sync/ui/webapp/DeviceSignOutProcessBoundaryRuntimeTest.kt"


def _checker():
    spec = importlib.util.spec_from_file_location(
        "check_device_sign_out_process_boundary", ROOT / "android/scripts/check-device-sign-out-process-boundary.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_device_sign_out_steps_run_in_separate_processes_with_their_own_inventory():
    script = SCRIPT.read_text(encoding="utf-8")
    checker = _checker()
    assert tuple(re.findall(r"^run_device_step (\S+) (\S+)$", script, flags=re.MULTILINE)) == checker.EXPECTED_STEPS
    body = script.split("run_device_step() {", 1)[1].split("\n}\n", 1)[0]
    assert body.index("terminate_app_process") < body.index("adb shell am instrument -w -r")
    assert '-e class "${device_class}#${method}"' in body
    assert checker.TEST_CLASS == "io.silentsuite.sync.ui.webapp.DeviceSignOutProcessBoundaryRuntimeTest"
    assert f'device_class="{checker.TEST_CLASS}"' in script
    inventory = script.split("write_inventory() {", 1)[1].split("\n}\n", 1)[0]
    assert ('python3 "${script_dir}/check-device-sign-out-process-boundary.py" "${device_output}" "${api_level}" '
            "|| status=1") in inventory
    # Before the registry's steps, which end with an unreadable registry.
    assert script.index("run_device_step step11") < script.index("run_step empty-write")
    methods = set(re.findall(r"@Test fun (\w+)\(", RUNTIME.read_text(encoding="utf-8")))
    assert methods == {method for _, method in checker.EXPECTED_STEPS}


def test_device_sign_out_checker_fails_closed_on_a_missing_step():
    import tempfile
    checker = _checker()
    with tempfile.TemporaryDirectory() as directory:
        inventory = checker.evaluate(directory, 36)
    assert inventory["outcome"] == "FAIL"
    assert all(step["problem"] == "missing command exit status" for step in inventory["steps"])
