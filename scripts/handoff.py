#!/usr/bin/env python3
"""Ship a verified Linux build to an Apple checkout at the same commit."""
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

target = Path("target")
payload = {"mobile": Path("mobile/target/swift"), "bundle": target / "portable"}


def require(ok, message):
    if not ok:
        sys.exit(message)


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def snapshot(folder):
    require(folder.is_dir() and not folder.is_symlink(), f"Missing directory {folder}")
    result = {}
    for path in sorted(folder.rglob("*")):
        require(not path.is_symlink(), f"Unexpected symlink {path}")
        if path.is_file():
            result[str(path)] = digest(path)
    require(result, f"No files under {folder}")
    return result


def verify_catalog(folder, kind):
    subprocess.run(["./truman", "verify", *(["--signed"] if kind == "bundle" else []),
                    str(folder)], check=True)


def main(action, kind, *args):
    linux = action in ("record", "export")
    required = "Linux" if linux else "Darwin"
    require(platform.system() == required, f"Run {action} on {required}")
    revision = git("rev-parse", "HEAD")
    dirty = git("status", "--porcelain", "--untracked-files=all")
    catalog = Path("dist")
    build = target / "catalog-source.json"
    if action == "record" and kind == "catalog":
        build.unlink(missing_ok=True)
        if not dirty and args == (revision,):
            build.write_text(json.dumps([revision, snapshot(catalog)]))
        return

    require(not dirty, "Commit changes before handing off or checking Apple artifacts")
    require(kind in payload, "Expected mobile or bundle")
    directory = payload[kind]
    receipt = target / f"{kind}-receipt.json"
    if linux:
        require(build.exists(), "Run ./truman build from a clean commit before packaging")
        files = snapshot(catalog)
        files.pop("dist/release.sig", None)
        require(json.loads(build.read_text()) == [revision, files],
                "Catalog source mismatch. Build and sign again at this commit.")
        verify_catalog(catalog, kind)
        data = [revision, snapshot(catalog), snapshot(directory)]
        if action == "record":
            receipt.write_text(json.dumps(data))
            return
        require(receipt.exists() and json.loads(receipt.read_text()) == data,
                "Rebuild the Linux payload for this catalog before export")
        archive = target / f"truman-{kind}-{revision}.zip"
        with ZipFile(archive, "w", ZIP_DEFLATED) as out:
            out.writestr("commit", revision)
            for name in [*data[1], *data[2]]:
                out.write(name)
        print(digest(archive), archive)
        return

    if action == "import":
        require(len(args) == 2, "Expected archive path and SHA-256 from the Linux builder")
        archive = Path(args[0])
        require(digest(archive) == args[1], "Archive checksum mismatch")
        with TemporaryDirectory(dir=target) as tmp, ZipFile(archive) as incoming:
            require(incoming.read("commit").decode() == revision, "Wrong Git revision")
            stage = Path(tmp)
            for name in incoming.namelist():
                if name == "commit":
                    continue
                path = Path(name)
                require(".." not in path.parts and (catalog in path.parents or directory in path.parents),
                        f"Unexpected archive entry {name}")
                (stage / path).parent.mkdir(parents=True, exist_ok=True)
                with (stage / path).open("xb") as output:
                    output.write(incoming.read(name))
            verify_catalog(stage / catalog, kind)
            require((stage / directory).is_dir(), "Missing platform payload")
            for folder in (catalog, directory):
                folder.parent.mkdir(parents=True, exist_ok=True)
                if folder.exists():
                    folder.rename(stage / ("old-" + folder.name))
                (stage / folder).rename(folder)
        receipt.write_text(json.dumps([revision, snapshot(catalog), snapshot(directory)]))
    require(receipt.exists() and json.loads(receipt.read_text()) ==
            [revision, snapshot(catalog), snapshot(directory)],
            "Missing or stale Apple inputs. Import the matching Linux export.")
    verify_catalog(catalog, kind)
    print(kind, revision, digest(catalog / "catalog.json"))


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parents[1])
    target.mkdir(exist_ok=True)
    if len(sys.argv) < 3 or sys.argv[1] not in ("record", "export", "import", "verify"):
        sys.exit("Usage: scripts/handoff.py export|import|verify mobile|bundle [FILE SHA256]")
    main(*sys.argv[1:])
