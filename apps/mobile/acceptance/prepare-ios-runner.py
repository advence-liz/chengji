"""Prepare a separate, shipped Maestro XCTest runner for a local media simulator."""
import argparse
import io
import pathlib
import plistlib
import tempfile
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument("--jar", required=True)
parser.add_argument("--port", required=True, type=int)
args = parser.parse_args()
if not 1024 <= args.port <= 65535:
    raise SystemExit("Invalid local runner port")
root = pathlib.Path(tempfile.mkdtemp(prefix="ai-notes-media-ios-runner-")).resolve()
products = root / "Debug-iphonesimulator"
products.mkdir()
with zipfile.ZipFile(args.jar) as jar:
    for name in ["maestro-driver-ios", "maestro-driver-iosUITests-Runner"]:
        data = jar.read(f"driver-iPhoneSimulator/Debug-iphonesimulator/{name}.zip")
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for entry in archive.infolist():
                target = (products / entry.filename).resolve()
                if not target.is_relative_to(products):
                    raise SystemExit("Unsafe runner archive path")
                if entry.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(archive.read(entry))
                    mode = (entry.external_attr >> 16) & 0o777
                    if mode:
                        target.chmod(mode)
    configuration = plistlib.loads(jar.read("driver-iPhoneSimulator/maestro-driver-ios-config.xctestrun"))

def configure(value):
    if isinstance(value, dict):
        if "TestBundlePath" in value:
            value.setdefault("EnvironmentVariables", {})["PORT"] = str(args.port)
        for child in value.values():
            configure(child)
    elif isinstance(value, list):
        for child in value:
            configure(child)

configure(configuration)
config_path = root / "maestro-driver-ios-config.xctestrun"
config_path.write_bytes(plistlib.dumps(configuration))
print(config_path)
