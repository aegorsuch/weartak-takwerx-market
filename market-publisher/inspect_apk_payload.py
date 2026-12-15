import hashlib
import json
import re
import sys
import zipfile


def inspect(path):
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        if len(entries) > 20000 or len(names) != len(set(names)):
            raise ValueError("APK archive has too many or duplicate entries")
        if sum(entry.file_size for entry in entries) > 1024 * 1024 * 1024:
            raise ValueError("APK uncompressed size exceeds limit")
        if not {"AndroidManifest.xml", "resources.arsc", "classes.dex"}.issubset(names):
            raise ValueError("APK lacks required manifest, resources or DEX")

        common = hashlib.sha256()
        native = {}
        for entry in sorted(entries, key=lambda item: item.filename):
            name = entry.filename
            if entry.is_dir():
                continue
            if entry.file_size > 250 * 1024 * 1024:
                raise ValueError("APK entry exceeds size limit")
            if re.fullmatch(r"META-INF/[^/]+\.(?:MF|SF|RSA|DSA|EC)", name, re.I):
                continue
            parts = name.split("/")
            if parts[0] == "lib" and (len(parts) != 3 or not parts[1] or not parts[2]):
                raise ValueError("APK native library path is invalid")
            digest = hashlib.sha256()
            with archive.open(entry) as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            if parts[0] == "lib":
                native.setdefault(parts[1], {})[parts[2]] = digest.hexdigest()
            else:
                encoded = name.encode("utf-8")
                common.update(len(encoded).to_bytes(4, "big"))
                common.update(encoded)
                common.update(digest.digest())
        if not native:
            raise ValueError("APK has no native libraries")
        return {"commonSha256": common.hexdigest(), "native": native}


if __name__ == "__main__":
    try:
        print(json.dumps(inspect(sys.argv[1]), sort_keys=True))
    except (IndexError, OSError, ValueError, zipfile.BadZipFile, RuntimeError) as error:
        print(f"APK payload inspection failed: {error}", file=sys.stderr)
        sys.exit(1)
