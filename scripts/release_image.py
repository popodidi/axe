#!/usr/bin/env python3
"""Build, smoke-test, and promote the Axe release container image (stdlib only).

Used by .github/workflows/release.yml so the exact container image built for a
release is smoke-tested before any public registry push, and the tested image is
promoted without rebuilding:

  1. build-and-smoke: builds once via `docker buildx build --load` (never
     --push), verifies platform and local image ID, runs scripts/smoke_image.sh
     against that image, re-verifies image ID, and records state JSON. Any
     build or smoke failure exits non-zero before login or push.
  2. promote: verifies the recorded state JSON and current local image ID and
     platform (fail closed on drift or missing smoke pass). On --dry-run, skips
     login/push and records an empty digest. On publish, logs in to the
     registry, pushes the exact tested local image without rebuilding, extracts
     the pushed manifest digest from RepoDigests, and verifies that the pushed
     digest resolves to the exact same local image ID.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

DEFAULT_PLATFORM = "linux/amd64"
DEFAULT_REGISTRY = "ghcr.io"


def _run(cmd: list[str], *, input_text: str | None = None, capture: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        input=input_text,
        text=True,
        capture_output=capture,
        check=True,
    )


def inspect_image_id(ref: str, *, runner=_run) -> str:
    proc = runner(["docker", "image", "inspect", "--format", "{{.Id}}", ref], capture=True)
    image_id = proc.stdout.strip()
    if not image_id.startswith("sha256:"):
        raise RuntimeError(f"unexpected image id for {ref!r}: {image_id!r}")
    return image_id


def inspect_platform(ref: str, *, runner=_run) -> str:
    proc = runner(["docker", "image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", ref], capture=True)
    platform = proc.stdout.strip()
    if "/" not in platform:
        raise RuntimeError(f"unexpected platform for {ref!r}: {platform!r}")
    return platform


def extract_repo_digest(ref: str, image: str, *, runner=_run) -> str:
    proc = runner(["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", ref], capture=True)
    digests = json.loads(proc.stdout.strip() or "[]")
    prefix = f"{image}@"
    for entry in digests:
        if isinstance(entry, str) and entry.startswith(prefix):
            digest = entry.split("@", 1)[1]
            if digest.startswith("sha256:"):
                return digest
    raise RuntimeError(f"no promoted RepoDigest for {image!r} on {ref!r}: {digests!r}")


def build_and_smoke(
    *,
    image: str,
    tag: str,
    commit: str,
    version: str,
    repo: str,
    artifact: str,
    platform: str,
    smoke_script: str,
    state_file: Path,
    jobs: str,
    context: str = ".",
    runner=_run,
) -> dict[str, object]:
    ref = f"{image}:{tag}"
    if state_file.exists():
        state_file.unlink()

    build_cmd = [
        "docker",
        "buildx",
        "build",
        context,
        "--platform",
        platform,
        "--provenance=false",
        "--sbom=false",
        "--build-arg",
        f"GIT_COMMIT={commit}",
        "--build-arg",
        f"AXE_ARTIFACT={artifact}",
        "--build-arg",
        f"CARGO_BUILD_JOBS={jobs}",
        "--label",
        f"org.opencontainers.image.source=https://github.com/{repo}",
        "--label",
        f"org.opencontainers.image.revision={commit}",
        "--label",
        f"org.opencontainers.image.version={version}",
        "--tag",
        ref,
        "--load",
    ]
    runner(build_cmd)

    tested_image_id = inspect_image_id(ref, runner=runner)
    actual_platform = inspect_platform(ref, runner=runner)
    if actual_platform != platform:
        raise RuntimeError(f"built image platform {actual_platform!r} does not match expected {platform!r}")

    runner([smoke_script, ref, commit, version])

    post_smoke_id = inspect_image_id(ref, runner=runner)
    if post_smoke_id != tested_image_id:
        raise RuntimeError(f"image ID changed during smoke test: {tested_image_id} != {post_smoke_id}")

    state: dict[str, object] = {
        "image": image,
        "tag": tag,
        "ref": ref,
        "platform": platform,
        "commit": commit,
        "version": version,
        "tested_image_id": tested_image_id,
        "smoke_passed": True,
    }
    state_file.parent.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    print(f"build-and-smoke ok: {ref} ({platform}, id={tested_image_id})")
    return state


def verify_state(state_file: Path, *, runner=_run) -> dict[str, object]:
    if not state_file.exists():
        raise RuntimeError(f"missing smoke state file: {state_file}")
    state = json.loads(state_file.read_text(encoding="utf-8"))
    if state.get("smoke_passed") is not True:
        raise RuntimeError("refusing to continue: smoke_passed is not true")
    ref = str(state["ref"])
    expected_id = str(state["tested_image_id"])
    expected_platform = str(state["platform"])
    if not expected_id.startswith("sha256:"):
        raise RuntimeError(f"invalid tested_image_id: {expected_id!r}")

    current_id = inspect_image_id(ref, runner=runner)
    if current_id != expected_id:
        raise RuntimeError(f"image identity drift for {ref}: tested {expected_id}, current {current_id}")
    current_platform = inspect_platform(ref, runner=runner)
    if current_platform != expected_platform:
        raise RuntimeError(f"platform drift for {ref}: expected {expected_platform}, current {current_platform}")
    return state


def _write_github_env(github_env: Path | None, values: dict[str, str]) -> None:
    if github_env is None:
        return
    with github_env.open("a", encoding="utf-8") as fh:
        for key, value in values.items():
            fh.write(f"{key}={value}\n")


def promote(
    *,
    state_file: Path,
    dry_run: bool,
    registry: str,
    registry_user: str | None,
    registry_token: str | None,
    github_env: Path | None,
    runner=_run,
) -> dict[str, object]:
    state = verify_state(state_file, runner=runner)
    image = str(state["image"])
    ref = str(state["ref"])
    expected_id = str(state["tested_image_id"])

    if dry_run:
        result: dict[str, object] = {
            **state,
            "promoted": False,
            "image_digest": "",
            "image_ref": ref,
        }
        _write_github_env(
            github_env,
            {
                "IMAGE_DIGEST": "",
                "IMAGE_REF": ref,
                "TESTED_IMAGE_ID": expected_id,
            },
        )
        print(f"promote dry-run ok: {ref} (id={expected_id}, no push)")
        return result

    if not registry_user or not registry_token:
        raise RuntimeError("REGISTRY_USER and REGISTRY_TOKEN are required when publishing")

    runner(
        ["docker", "login", registry, "--username", registry_user, "--password-stdin"],
        input_text=registry_token,
    )
    try:
        runner(["docker", "push", ref])
    finally:
        runner(["docker", "logout", registry])

    digest = extract_repo_digest(ref, image, runner=runner)
    promoted_ref = f"{image}@{digest}"
    promoted_id = inspect_image_id(promoted_ref, runner=runner)
    if promoted_id != expected_id:
        raise RuntimeError(
            f"promoted digest {promoted_ref} resolved to {promoted_id}, expected tested {expected_id}"
        )

    result = {
        **state,
        "promoted": True,
        "image_digest": digest,
        "image_ref": promoted_ref,
    }
    state_file.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    _write_github_env(
        github_env,
        {
            "IMAGE_DIGEST": digest,
            "IMAGE_REF": promoted_ref,
            "TESTED_IMAGE_ID": expected_id,
        },
    )
    print(f"promote ok: {promoted_ref} (id={promoted_id})")
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build, smoke-test, and promote the Axe release image.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_build = sub.add_parser("build-and-smoke", help="Build once (--load) and smoke-test before any push.")
    p_build.add_argument("--image", required=True)
    p_build.add_argument("--tag", required=True)
    p_build.add_argument("--commit", required=True)
    p_build.add_argument("--version", required=True)
    p_build.add_argument("--repo", required=True)
    p_build.add_argument("--artifact", default="")
    p_build.add_argument("--platform", default=DEFAULT_PLATFORM)
    p_build.add_argument("--smoke-script", default="scripts/smoke_image.sh")
    p_build.add_argument("--state-file", required=True, type=Path)
    p_build.add_argument("--jobs", default=str(os.cpu_count() or 2))
    p_build.add_argument("--context", default=".")

    p_verify = sub.add_parser("verify", help="Verify tested local image identity before packaging or promotion.")
    p_verify.add_argument("--state-file", required=True, type=Path)

    p_promote = sub.add_parser("promote", help="Promote the exact smoke-tested image without rebuilding.")
    p_promote.add_argument("--state-file", required=True, type=Path)
    p_promote.add_argument("--dry-run", action="store_true")
    p_promote.add_argument("--registry", default=DEFAULT_REGISTRY)
    p_promote.add_argument("--github-env", type=Path, default=None)

    args = parser.parse_args(argv)
    try:
        if args.cmd == "build-and-smoke":
            build_and_smoke(
                image=args.image,
                tag=args.tag,
                commit=args.commit,
                version=args.version,
                repo=args.repo,
                artifact=args.artifact,
                platform=args.platform,
                smoke_script=args.smoke_script,
                state_file=args.state_file,
                jobs=args.jobs,
                context=args.context,
            )
        elif args.cmd == "verify":
            state = verify_state(args.state_file)
            print(f"verify ok: {state['ref']} (id={state['tested_image_id']})")
        elif args.cmd == "promote":
            promote(
                state_file=args.state_file,
                dry_run=args.dry_run,
                registry=args.registry,
                registry_user=os.environ.get("REGISTRY_USER"),
                registry_token=os.environ.get("REGISTRY_TOKEN"),
                github_env=args.github_env,
            )
    except (RuntimeError, subprocess.CalledProcessError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
