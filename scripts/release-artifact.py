"""Seal hosted/build.mjs output and verify its handoff on a separate CI runner."""

import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time


ROOT = Path(__file__).resolve().parent.parent
FUNCTION = "functions/index.func"
HANDLER = "hosted/entry.mjs"
SOPS = "release-config/bin/sops"
INSTALLER = "tests/install-release-config-tools.sh"
CONFIGS = {f"{stage}.sops.json" for stage in ("local", "preview", "production")}
ARCHIVE = "vercel-output.tar.gz"
RELEASE_TARGETS = ("preview", "production")


def release_metadata(scope):
    if scope is None:
        return {}
    require(re.fullmatch(r"[1-9][0-9]*\.[1-9][0-9]*", scope), "invalid composed release run")
    return {"release": {"run": scope, "targets": list(RELEASE_TARGETS)}}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def revision(expected):
    require(re.fullmatch(r"[0-9a-f]{40}", expected) and git("rev-parse", "HEAD").decode().strip() == expected,
            "checkout differs from expected source revision")
    require(not git("status", "--porcelain", "--untracked-files=all"), "checkout must be clean")


def output_metadata(output, expected):
    """Check the packaged pins against Git, independently of the downloaded manifest."""
    function = output / FUNCTION
    require(json.loads((output / "config.json").read_text()) ==
            {"version": 3, "routes": [{"src": "^/$", "dest": "/index"}]}, "invalid Vercel output routes")
    settings = json.loads((function / ".vc-config.json").read_text())
    require(
        all(settings.get(key) == value for key, value in {
            "handler": HANDLER, "runtime": "nodejs24.x", "architecture": "x86_64", "launcherType": "Nodejs",
        }.items()) and settings.get("shouldAddHelpers") is False,
        "invalid packaged runtime or entry",
    )
    require((function / HANDLER).read_bytes() == git("show", f"{expected}:{HANDLER}"),
            "packaged entry differs from source")
    require({path.name for path in (function / "config").iterdir()} == CONFIGS, "unexpected packaged configuration")
    for path in ["package.json", "package-lock.json", *(f"config/{name}" for name in sorted(CONFIGS))]:
        require((function / path).read_bytes() == git("show", f"{expected}:{path}"),
                f"packaged {path} differs from source")
    installer = git("show", f"{expected}:{INSTALLER}")
    pin = re.search(rb"^echo '([0-9a-f]{64})  sops-v([0-9.]+)\.linux\.amd64'", installer, re.MULTILINE)
    require(pin is not None, "missing SOPS pin in installer")
    binary = function / SOPS
    require(digest(binary) == pin[1].decode() and binary.stat().st_mode & stat.S_IXUSR,
            "packaged SOPS differs from installer pin or is not executable")
    return {
        "schema": 1,
        "source_sha": expected,
        "output_path": ".vercel/output",
        "output_tree_sha256": hashlib.sha256(json.dumps(tree(output), sort_keys=True).encode()).hexdigest(),
        "entry_path": f"{FUNCTION}/{HANDLER}",
        "lock_sha256": digest(function / "package-lock.json"),
        "ciphertext_sha256": {name: digest(function / "config" / name) for name in sorted(CONFIGS)},
        "sops": {
            "path": f"{FUNCTION}/{SOPS}",
            "version": pin[2].decode(),
            "sha256": pin[1].decode(),
            "installer_sha256": hashlib.sha256(installer).hexdigest(),
        },
    }


def validate_members(members):
    """Accept files and directories plus the relative aliases emitted by hosted/build.mjs."""
    seen = {}
    for member in members:
        name = member.name
        require(
            all(re.fullmatch(r"[A-Za-z0-9_.@+-]+", part) and part not in (".", "..")
                for part in name.split("/")),
            "unsafe archive member path",
        )
        parent = posixpath.dirname(name)
        require(name not in seen and (not parent or seen.get(parent) == "directory"),
                "duplicate member or missing directory parent")
        require(not member.mode & 0o7000 and not member.issparse(), "unsupported archive metadata")
        if member.isdir():
            seen[name] = "directory"
        elif member.isreg():
            seen[name] = "file"
        else:
            require(
                member.issym() and name.startswith("functions/") and name.endswith(".func")
                and not name.startswith(FUNCTION + "/") and name != FUNCTION
                and member.linkname == posixpath.relpath(FUNCTION, parent),
                "unsafe archive link or member type",
            )
            seen[name] = "alias"
    require(seen.get(FUNCTION) == "directory" and seen.get("config.json") == "file",
            "archive lacks Vercel output")


def unpack(archive, destination):
    with tarfile.open(archive, "r:gz") as contents:
        members = contents.getmembers()
        validate_members(members)
        destination.mkdir()
        contents.extractall(destination, members=members, filter="data")


def seal(expected, output, artifact, scope=None):
    revision(expected)
    require(output.parent.name == ".vercel" and output.name == "output", "expected .vercel/output")
    manifest = {**output_metadata(output, expected), **release_metadata(scope)}
    artifact.mkdir()
    archive = artifact / ARCHIVE
    # Fix both gzip header fields independently of the tar member metadata.
    with (
        archive.open("wb") as raw,
        gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as compressed,
        tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as contents,
    ):
        paths = sorted(output.rglob("*"))
        members = [contents.gettarinfo(str(path), path.relative_to(output).as_posix()) for path in paths]
        validate_members(members)
        for path, member in zip(paths, members, strict=True):
            member.uid = member.gid = 0
            member.uname = member.gname = ""
            member.mtime = 0
            if member.isreg():
                with path.open("rb") as stream:
                    contents.addfile(member, stream)
            else:
                contents.addfile(member)
    manifest["archive"] = {"name": ARCHIVE, "sha256": digest(archive), "bytes": archive.stat().st_size}
    (artifact / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Sealed {expected}: {manifest['archive']['sha256']}", flush=True)


def verify(expected, artifact, manifest_sha, destination, scope=None):
    manifest_path = artifact / "manifest.json"
    archive = artifact / ARCHIVE
    require(manifest_path.is_file() and archive.is_file(), "artifact files missing")
    require(digest(manifest_path) == manifest_sha, "manifest digest mismatch")
    manifest = json.loads(manifest_path.read_text())
    require(manifest.get("source_sha") == expected, "artifact source revision mismatch")
    required_release = release_metadata(scope).get("release")
    require(manifest.get("release") == required_release, "artifact run or targets mismatch")
    archive_metadata = {"name": ARCHIVE, "sha256": digest(archive), "bytes": archive.stat().st_size}
    require(manifest.get("archive") == archive_metadata, "archive digest or size mismatch")
    unpack(archive, destination)
    require(manifest == {**output_metadata(destination, expected), **release_metadata(scope), "archive": archive_metadata},
            "extracted output differs from manifest")
    return manifest


def expect_refusal(action, message):
    try:
        action()
    except ValueError as error:
        require(str(error) == message, "artifact was refused for an unexpected reason")
    else:
        raise ValueError("invalid artifact was accepted")


def exercise_refusals(expected, artifact, manifest_sha, work, scope=None):
    refused = work / "refused"
    tampered = work / "tampered"
    shutil.copytree(artifact, tampered)
    manifest_path = tampered / "manifest.json"
    with manifest_path.open("ab") as stream:
        stream.write(b" ")
    expect_refusal(lambda: verify(expected, tampered, manifest_sha, refused, scope), "manifest digest mismatch")
    stale = ("1" if expected.startswith("0") else "0") + expected[1:]
    expect_refusal(lambda: verify(stale, artifact, manifest_sha, refused, scope), "artifact source revision mismatch")

    shutil.copyfile(artifact / "manifest.json", manifest_path)
    with (tampered / ARCHIVE).open("r+b") as stream:
        stream.seek(-1, os.SEEK_END)
        value = stream.read(1)
        stream.seek(-1, os.SEEK_END)
        stream.write(bytes([value[0] ^ 1]))
    expect_refusal(lambda: verify(expected, tampered, manifest_sha, refused, scope), "archive digest or size mismatch")

    if scope is not None:
        expect_refusal(lambda: verify(expected, work / "missing", manifest_sha, refused, scope),
                       "artifact files missing")
        run, attempt = scope.split(".")
        expect_refusal(lambda: verify(expected, artifact, manifest_sha, refused, f"{run}.{int(attempt) + 1}"),
                       "artifact run or targets mismatch")
        manifest = json.loads((artifact / "manifest.json").read_text())
        manifest["release"]["targets"] = ["production"]
        manifest_path.write_text(json.dumps(manifest))
        expect_refusal(lambda: verify(expected, tampered, digest(manifest_path), refused, scope),
                       "artifact run or targets mismatch")
        print("Refused missing artifact, stale run attempt and wrong target selection", flush=True)

    unsafe = work / "unsafe.tar.gz"
    with tarfile.open(unsafe, "w:gz") as contents:
        contents.addfile(tarfile.TarInfo("../outside"), io.BytesIO())
    expect_refusal(lambda: unpack(unsafe, refused), "unsafe archive member path")
    with tarfile.open(unsafe, "w:gz") as contents:
        directory = tarfile.TarInfo("functions")
        directory.type = tarfile.DIRTYPE
        contents.addfile(directory)
        alias = tarfile.TarInfo("functions/route.func")
        alias.type = tarfile.SYMTYPE
        alias.linkname = "../../outside"
        contents.addfile(alias)
    expect_refusal(lambda: unpack(unsafe, refused), "unsafe archive link or member type")
    require(not refused.exists() and not (work / "outside").exists(),
            "archive rejection wrote to disk")
    print("Refused altered manifest and archive, stale source, parent traversal and escaping symlink", flush=True)


def tree(output):
    """Fingerprint bytes, modes, and link targets without following route aliases."""
    entries = {}
    for path in output.rglob("*"):
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            entry = ("alias", path.readlink().as_posix())
        elif stat.S_ISREG(mode):
            entry = ("file", stat.S_IMODE(mode), digest(path))
        else:
            require(stat.S_ISDIR(mode), "unsupported output file type")
            entry = ("directory",)
        entries[path.relative_to(output).as_posix()] = entry
    return entries


def run(args, *, env=None, data=None, cwd=None):
    return subprocess.run(args, env={} if env is None else env, input=data, cwd=cwd,
                          capture_output=True, timeout=20)


def fixture_boot(output, artifact, manifest, age_keygen, work):
    original = tree(output)
    generated = run([age_keygen])
    recipient = re.search(rb"^# public key: (age1[0-9a-z]{58})$", generated.stdout, re.MULTILINE)
    identity = re.search(rb"^AGE-SECRET-KEY-1[A-Z0-9]{58}$", generated.stdout, re.MULTILINE)
    require(generated.returncode == 0 and recipient and identity, "could not generate disposable fixture identity")
    node = shutil.which("node")
    entry = manifest["entry_path"]
    import_entry = """
        import assert from 'node:assert/strict'
        import {sign} from 'node:crypto'
        import {readFileSync} from 'node:fs'
        import {pathToFileURL} from 'node:url'
        const {default: handler} = await import(pathToFileURL(process.argv[1]))
        assert.equal(process.env.SOPS_AGE_KEY, undefined)

        // Invoke the signed static GET in memory. This probe opens no sockets.
        const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
        const now = Math.floor(Date.now() / 1000)
        const unsigned = encode({alg: 'RS256', kid: 'fixture'}) + '.' + encode({
            iss: 'https://issuer.invalid', aud: ['synthetic-artifact'], sub: 'synthetic:artifact-owner',
            email: 'owner@fixture.invalid', type: 'app', iat: now, nbf: now, exp: now + 600,
        })
        const assertion = unsigned + '.' + sign('sha256', Buffer.from(unsigned),
            readFileSync(process.argv[2])).toString('base64url')
        let status, body
        await handler({method: 'GET', url: '/', rawHeaders: [
            'host', 'fixture.invalid', 'cf-access-jwt-assertion', assertion,
        ]}, {
            writeHead(code) { status = code },
            end(value) { body = value },
        })
        assert.equal(status, 200)
        assert.match(body, /Synthetic signed-owner edit-only rehearsal/)
        process.stdout.write('packaged handler ready')
    """
    private_key = work / "fixture.key"

    def boot(directory, with_identity):
        env = {"RELEASE_STAGE": "local"}
        if with_identity:
            env["SOPS_AGE_KEY"] = identity[0].decode()
        return run([node, "--input-type=module", "--eval", import_entry, directory / entry, private_key], env=env)

    missing = boot(output, False)
    require(missing.returncode != 0 and b"Error: Release configuration identity is missing or invalid" in missing.stderr,
            "canonical output did not refuse a missing identity")
    mismatch = boot(output, True)
    require(mismatch.returncode != 0 and b"Error: Release configuration decryption failed" in mismatch.stderr,
            "canonical output did not refuse the disposable identity")

    copy = work / "fixture-output"
    shutil.copytree(output, copy, symlinks=True)
    certificate = work / "fixture.crt"
    openssl = shutil.which("openssl")
    cert = run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                "-subj", "/CN=fixture.invalid", "-keyout", private_key, "-out", certificate])
    require(cert.returncode == 0, "could not generate disposable certificate")
    public = run([openssl, "x509", "-pubkey", "-noout", "-in", certificate])
    require(public.returncode == 0, "could not read disposable public key")
    filename = "local.sops.json"

    def connection(role):
        return f"postgresql://easywind_candidate_{role}:synthetic-only@127.0.0.1:1/easywind_synthetic"

    document = {
        "schemaVersion": 2,
        "target": filename,
        "database": {"connectionUrl": connection("read")},
        "auth": {"mode": "signed-owner", "ownerSubject": "synthetic:artifact-owner"},
        "assets": {"faviconUrl": "/icons/easy-wind-preview-v1.svg"},
        "features": {"forecastRead": False},
        "fixtureHosting": {
            "origin": "https://fixture.invalid",
            "issuer": "https://issuer.invalid",
            "audience": "synthetic-artifact",
            "kid": "fixture",
            "publicKey": public.stdout.decode(),
            "expiresAt": int(time.time()) + 900,
            "editConnectionUrl": connection("edit"),
            "databaseCa": certificate.read_text(),
        },
    }
    binary = copy / manifest["sops"]["path"]
    version = run([binary, "--disable-version-check", "--version"])
    require(version.returncode == 0 and version.stdout.decode().splitlines()[:1] == ["sops " + manifest["sops"]["version"]],
            "packaged SOPS did not execute at the pinned version")
    encrypted = run([binary, "encrypt", "--age", recipient[1].decode(), "--input-type", "json",
                     "--output-type", "json", "--filename-override", "release.sops.json"],
                    data=json.dumps(document).encode(), cwd=work)
    require(encrypted.returncode == 0, "could not encrypt disposable fixture")
    substitute = f"{FUNCTION}/config/{filename}"
    (copy / substitute).write_bytes(encrypted.stdout)
    modified = tree(copy)
    require(original.keys() == modified.keys() and {name for name in original if original[name] != modified[name]}
            == {substitute}, "disposable output changed beyond the selected ciphertext")
    success = boot(copy, True)
    require(success.returncode == 0 and success.stdout == b"packaged handler ready" and not success.stderr,
            "disposable output did not boot the packaged handler")
    require(tree(copy) == modified and tree(output) == original
            and digest(artifact / ARCHIVE) == manifest["archive"]["sha256"],
            "boot changed the disposable copy or verified artifact")
    print("Canonical output refused both missing and unrelated identities", flush=True)
    print("Stock Node and packaged SOPS booted a disposable copy; signed static GET returned 200", flush=True)
    print(f"Only {substitute} was substituted; verified output and archive hashes are unchanged", flush=True)


def composed_smoke(output, artifact, manifest, args, work):
    original = tree(output)
    bundle = {"sha": args.revision, "runId": args.release_run, "digest": args.archive_sha256,
              "manifest": args.manifest_sha256, "artifactId": args.artifact_id}
    receipts = {}
    for target in manifest["release"]["targets"]:
        copy = work / target
        shutil.copytree(output, copy, symlinks=True)
        ciphertext = f"{FUNCTION}/config/{target}.sops.json"
        target_receipt = work / f"{target}.json"
        env = {name: os.environ[name] for name in (
            "PATH", "HOME", "TMPDIR", "FIXTURE_CHROMIUM_VERSION", "HOSTED_TEST_CHROMIUM"
        ) if name in os.environ}
        env.update(FIXTURE_RELEASE_TARGET=target, FIXTURE_RELEASE_COPY=str(copy),
                   FIXTURE_RELEASE_CONTEXT=json.dumps({**bundle, "target": target}),
                   FIXTURE_RELEASE_RECEIPT=str(target_receipt))
        result = subprocess.run(["bash", "tests/managed-release.sh", str(args.age_keygen.resolve().parent)],
                                env=env, cwd=ROOT, capture_output=True, text=True, timeout=240)
        # Allowlist fixed outcomes without relaying fixture values or subprocess diagnostics.
        lines = result.stdout.splitlines()
        for prefix, message in (
            ("PASS PostgreSQL 18.6", "PostgreSQL 18.6 verified over verify-full TLS"),
            ("PASS Applied 9 of 9", "Applied the nine core migrations"),
            ("PASS Applied 6 of 6", "Applied the six managed scoped installation files"),
            ("PASS binding preserved", "Binding preserved the original database receipts"),
            ("PASS Verified provisioned managed release", "Post-provision read-only verifier passed"),
            ("PASS Unsigned request refused", "Unsigned HTTPS admission was denied and the signed profile matched"),
            ("PASS Signed packaged register saved", "Signed packaged register edited the disposable database"),
            ("PASS Signed packaged statement preview", "Signed packaged statement preview and confirm passed"),
            ("PASS PostgreSQL shows the browser", "PostgreSQL confirmed the browser writes"),
            ("PASS repeat releases", "Repeat verification preserved rows, receipts and privileges"),
            ("PASS drift refusals", "Actual database drift and target refusals preserved state"),
        ):
            if any(line.startswith(prefix) for line in lines):
                print(f"{target}: {message}", flush=True)
        require(result.returncode == 0 and target_receipt.is_file(),
                f"{target} installed database or signed HTTPS smoke failed")
        changed = tree(copy)
        require(changed.keys() == original.keys() and
                {path for path in original if original[path] != changed[path]} == {ciphertext},
                f"{target} smoke changed files beyond its disposable ciphertext")
        require(tree(output) == original and digest(artifact / ARCHIVE) == bundle["digest"] and
                digest(artifact / "manifest.json") == bundle["manifest"],
                f"{target} smoke changed the canonical bytes")
        receipts[target] = json.loads(target_receipt.read_text())
        print(f"{target}: Verified the disposable ciphertext delta and unchanged canonical archive, manifest and output",
              flush=True)
    with args.receipts.open("x") as stream:
        json.dump({"artifact": {**bundle, "targets": manifest["release"]["targets"]},
                   "receipts": receipts}, stream)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pack = commands.add_parser("seal")
    pack.add_argument("revision")
    pack.add_argument("output", type=Path)
    pack.add_argument("artifact", type=Path)
    pack.add_argument("--release-run")
    check = commands.add_parser("verify")
    check.add_argument("revision")
    check.add_argument("artifact", type=Path)
    check.add_argument("manifest_sha256")
    check.add_argument("age_keygen", type=Path)
    check.add_argument("--release-run")
    check.add_argument("--archive-sha256")
    check.add_argument("--artifact-id")
    check.add_argument("--receipts", type=Path)
    args = parser.parse_args()
    if args.command == "seal":
        seal(args.revision, args.output.resolve(), args.artifact.resolve(), args.release_run)
        return

    revision(args.revision)
    require(re.fullmatch(r"[0-9a-f]{64}", args.manifest_sha256), "expected a manifest SHA-256")
    require(all((args.archive_sha256, args.artifact_id, args.receipts)) if args.release_run is not None
            else not any((args.archive_sha256, args.artifact_id, args.receipts)), "incomplete composed artifact inputs")
    if args.release_run is not None:
        require(re.fullmatch(r"[0-9a-f]{64}", args.archive_sha256) and
                re.fullmatch(r"[1-9][0-9]*", args.artifact_id), "invalid composed artifact pins")
    with tempfile.TemporaryDirectory(prefix="release-verify-") as directory:
        work = Path(directory)
        artifact = args.artifact.resolve()
        output = work / ".vercel" / "output"
        output.parent.mkdir()
        manifest = verify(args.revision, artifact, args.manifest_sha256, output, args.release_run)
        if args.release_run is not None:
            require(manifest["archive"]["sha256"] == args.archive_sha256, "archive differs from build output pin")
        print(f"Verified {args.revision}: {manifest['archive']['sha256']}", flush=True)
        exercise_refusals(args.revision, artifact, args.manifest_sha256, work, args.release_run)
        fixture_boot(output, artifact, manifest, args.age_keygen.resolve(), work)
        if args.release_run is not None:
            composed_smoke(output, artifact, manifest, args, work)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, tarfile.TarError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Release artifact refused: {error}") from None
