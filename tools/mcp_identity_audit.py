#!/usr/bin/env python3
"""Create and compare redacted Overleaf/MCP identity-preservation manifests.

The input settings and encrypted credential-binding files may contain secrets.
This tool reads them only to calculate counts and fingerprints; it never emits
usernames, MongoDB IDs, OAuth client IDs, tokens, cookies, or credential bytes.

Run it on a trusted host. Manifest outputs must stay outside the Git repository
with mode 0600. The MongoDB input is a user-ID-only export.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 2
OVERLEAF_USERNAME = re.compile(r"^ol_([0-9a-fA-F]{24})$")
MONGO_OBJECT_ID = re.compile(r"^[0-9a-fA-F]{24}$")

INVARIANT_FIELDS = (
    "mcphub_user_count",
    "other_hub_user_count",
    "overleaf_shadow_user_count",
    "overleaf_identity_set_sha256",
    "mongo_user_id_count",
    "mongo_user_id_set_sha256",
    "linked_ids_found",
    "linked_ids_missing",
    "overleaf_server_enabled",
    "overleaf_oauth_client_id_count",
    "overleaf_oauth_client_ids_sha256",
    "overleaf_oauth_token_count",
    "overleaf_oauth_associations_sha256",
    "overleaf_credential_binding_record_count",
    "overleaf_credential_bound_identity_count",
    "overleaf_credential_binding_missing_count",
    "overleaf_credential_bindings_sha256",
    "credential_binding_store_sha256",
    "per_identity_fingerprints",
)


class AuditError(ValueError):
    """Raised when an input cannot be safely inventoried."""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def stable_set_hash(values: set[str] | list[str]) -> str:
    normalized = sorted(set(values))
    return sha256("\n".join(normalized).encode("utf-8"))


def read_json(path: Path, label: str) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise AuditError(
            f"Cannot read {label} input ({exc.__class__.__name__})."
        ) from exc
    except json.JSONDecodeError as exc:
        raise AuditError(f"{label} input is not valid JSON.") from exc


def read_mongo_user_ids(path: Path) -> set[str]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        raise AuditError(
            f"Cannot read MongoDB ID inventory ({exc.__class__.__name__})."
        ) from exc

    ids: set[str] = set()
    for line_number, raw in enumerate(lines, start=1):
        value = raw.strip()
        if not value:
            continue
        if not MONGO_OBJECT_ID.fullmatch(value):
            raise AuditError(
                f"MongoDB ID inventory has an invalid value on line {line_number}."
            )
        ids.add(value.lower())
    if not ids:
        raise AuditError("MongoDB ID inventory is empty.")
    return ids


def _require_list(data: dict[str, Any], key: str) -> list[dict[str, Any]]:
    value = data.get(key)
    if not isinstance(value, list):
        raise AuditError(f"Settings field {key!r} must be a list.")
    if not all(isinstance(item, dict) for item in value):
        raise AuditError(f"Settings field {key!r} contains a non-object item.")
    return value


def _read_binding_records(path: Path) -> tuple[list[dict[str, Any]], bytes]:
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise AuditError(
            f"Cannot read encrypted credential-binding store ({exc.__class__.__name__})."
        ) from exc
    if not raw:
        raise AuditError("Encrypted credential-binding store is empty.")
    try:
        records = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise AuditError("Encrypted credential-binding store is not valid JSON.") from exc
    if not isinstance(records, list) or not all(
        isinstance(item, dict) for item in records
    ):
        raise AuditError("Credential-binding store must be a JSON list of objects.")
    return records, raw


def build_manifest(
    settings_path: Path,
    bindings_path: Path,
    mongo_ids_path: Path,
    label: str,
) -> dict[str, Any]:
    settings = read_json(settings_path, "MCPHub settings")
    if not isinstance(settings, dict):
        raise AuditError("MCPHub settings input must be a JSON object.")

    hub_users = _require_list(settings, "users")
    oauth_tokens = _require_list(settings, "oauthTokens")
    oauth_clients = _require_list(settings, "oauthClients")

    shadow_ids: set[str] = set()
    shadow_usernames: set[str] = set()
    for user in hub_users:
        username = user.get("username")
        if not isinstance(username, str):
            continue
        match = OVERLEAF_USERNAME.fullmatch(username)
        if match:
            normalized_id = match.group(1).lower()
            if normalized_id in shadow_ids:
                raise AuditError("Duplicate Overleaf shadow identity found.")
            shadow_ids.add(normalized_id)
            shadow_usernames.add("ol_" + normalized_id)

    if not shadow_ids:
        raise AuditError("No Overleaf shadow identities were found.")

    mongo_ids = read_mongo_user_ids(mongo_ids_path)
    linked_ids_found = len(shadow_ids & mongo_ids)
    linked_ids_missing = len(shadow_ids - mongo_ids)

    tokens_by_username: dict[str, list[tuple[str, str]]] = {
        username: [] for username in shadow_usernames
    }
    client_ids_from_tokens: set[str] = set()
    token_associations: list[tuple[str, str, str]] = []

    for token in oauth_tokens:
        username = token.get("username")
        if not isinstance(username, str):
            continue
        username = username.lower()
        if username not in shadow_usernames:
            continue

        client_id = token.get("clientId")
        scope = token.get("scope")
        if not isinstance(client_id, str):
            client_id = ""
        if not isinstance(scope, str):
            scope = ""
        normalized_scope = " ".join(scope.split())

        tokens_by_username[username].append((client_id, normalized_scope))
        if client_id:
            client_ids_from_tokens.add(client_id)

        token_associations.append(
            (
                sha256(username.encode("utf-8")),
                sha256(client_id.encode("utf-8")),
                sha256(normalized_scope.encode("utf-8")),
            )
        )

    # Include explicitly owned OAuth clients, even if they have no current token.
    clients_by_username: dict[str, set[str]] = {
        username: set() for username in shadow_usernames
    }
    for client in oauth_clients:
        owner = client.get("owner")
        client_id = client.get("clientId")
        if (
            isinstance(owner, str)
            and owner.lower() in shadow_usernames
            and isinstance(client_id, str)
            and client_id
        ):
            client_ids_from_tokens.add(client_id)
            clients_by_username[owner.lower()].add(client_id)

    binding_records, binding_bytes = _read_binding_records(bindings_path)
    overleaf_binding_by_username: dict[str, str] = {}
    overleaf_binding_record_count = 0

    for record in binding_records:
        server_name = record.get("serverName")
        username = record.get("username")
        ciphertext = record.get("encryptedValues")
        if server_name != "overleaf" or not isinstance(username, str):
            continue
        username = username.lower()
        if username not in shadow_usernames:
            continue
        if not isinstance(ciphertext, str) or not ciphertext:
            raise AuditError(
                "An Overleaf credential binding has no encrypted payload."
            )
        if username in overleaf_binding_by_username:
            raise AuditError("Duplicate Overleaf credential binding for one identity.")
        overleaf_binding_record_count += 1
        overleaf_binding_by_username[username] = sha256(
            ciphertext.encode("utf-8")
        )

    per_identity: list[dict[str, Any]] = []
    binding_fingerprints: list[tuple[str, str]] = []
    for normalized_id in sorted(shadow_ids):
        username = "ol_" + normalized_id
        identity_fingerprint = sha256(username.encode("utf-8"))
        binding_fingerprint = overleaf_binding_by_username.get(username, "")
        user_tokens = tokens_by_username[username]
        token_client_ids = {
            client_id for client_id, _ in user_tokens if client_id
        } | clients_by_username[username]
        scopes = sorted(
            {
                sha256(scope.encode("utf-8"))
                for _, scope in user_tokens
            }
        )

        per_identity.append(
            {
                "identity_sha256": identity_fingerprint,
                "mongo_id_sha256": sha256(normalized_id.encode("utf-8")),
                "mongo_user_exists": normalized_id in mongo_ids,
                "has_encrypted_overleaf_binding": bool(binding_fingerprint),
                "credential_ciphertext_sha256": binding_fingerprint or None,
                "oauth_token_count": len(user_tokens),
                "oauth_client_id_count": len(token_client_ids),
                "oauth_client_id_set_sha256": stable_set_hash(
                    {
                        sha256(value.encode("utf-8"))
                        for value in token_client_ids
                    }
                ),
                "oauth_scope_set_sha256": sha256(
                    "\n".join(scopes).encode("utf-8")
                ),
            }
        )
        if binding_fingerprint:
            binding_fingerprints.append(
                (identity_fingerprint, binding_fingerprint)
            )

    servers = settings.get("mcpServers")
    if not isinstance(servers, dict):
        raise AuditError("Settings field 'mcpServers' must be an object.")
    overleaf_server = servers.get("overleaf")
    if not isinstance(overleaf_server, dict):
        raise AuditError("The configured Overleaf MCP server is missing.")

    association_payload = "\n".join(
        "|".join(item) for item in sorted(token_associations)
    ).encode("utf-8")
    binding_payload = "\n".join(
        "|".join(item) for item in sorted(binding_fingerprints)
    ).encode("utf-8")

    return {
        "schema_version": SCHEMA_VERSION,
        "label": label,
        "captured_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "mcphub_user_count": len(hub_users),
        "other_hub_user_count": len(hub_users) - len(shadow_ids),
        "overleaf_shadow_user_count": len(shadow_ids),
        "overleaf_identity_set_sha256": stable_set_hash(shadow_ids),
        "mongo_user_id_count": len(mongo_ids),
        "mongo_user_id_set_sha256": stable_set_hash(mongo_ids),
        "linked_ids_found": linked_ids_found,
        "linked_ids_missing": linked_ids_missing,
        "overleaf_server_enabled": overleaf_server.get("enabled") is True,
        "overleaf_server_type": (
            overleaf_server.get("type")
            if isinstance(overleaf_server.get("type"), str)
            else "unknown"
        ),
        "overleaf_oauth_client_id_count": len(client_ids_from_tokens),
        "overleaf_oauth_client_ids_sha256": stable_set_hash(
            {
                sha256(value.encode("utf-8"))
                for value in client_ids_from_tokens
            }
        ),
        "overleaf_oauth_token_count": len(token_associations),
        "overleaf_oauth_associations_sha256": sha256(association_payload),
        "overleaf_credential_binding_record_count": overleaf_binding_record_count,
        "overleaf_credential_bound_identity_count": len(overleaf_binding_by_username),
        "overleaf_credential_binding_missing_count": len(shadow_ids)
        - len(overleaf_binding_by_username),
        "overleaf_credential_bindings_sha256": sha256(binding_payload),
        "credential_binding_store_sha256": sha256(binding_bytes),
        "credential_binding_store_bytes": len(binding_bytes),
        "per_identity_fingerprints": per_identity,
    }


def write_private_manifest(manifest: dict[str, Any], path: Path, overwrite: bool) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and not overwrite:
        raise AuditError("Output already exists; use --overwrite only after review.")

    payload = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
    fd, temporary_name = tempfile.mkstemp(prefix=".mcp-audit-", dir=str(path.parent))
    temporary_path = Path(temporary_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary_path, path)
        os.chmod(path, 0o600)
    except Exception:
        try:
            temporary_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def compare_manifests(before_path: Path, after_path: Path) -> dict[str, Any]:
    before = read_json(before_path, "Before manifest")
    after = read_json(after_path, "After manifest")
    if not isinstance(before, dict) or before.get("schema_version") != SCHEMA_VERSION:
        raise AuditError("Before manifest uses an unsupported schema version.")
    if not isinstance(after, dict) or after.get("schema_version") != SCHEMA_VERSION:
        raise AuditError("After manifest uses an unsupported schema version.")

    mismatches: list[str] = []
    for field in INVARIANT_FIELDS:
        if field not in before or field not in after:
            mismatches.append(field + ":missing")
        elif before[field] != after[field]:
            mismatches.append(field)

    if after.get("linked_ids_missing") != 0:
        if "linked_ids_missing" not in mismatches:
            mismatches.append("linked_ids_missing:nonzero")
    if after.get("linked_ids_found") != after.get("overleaf_shadow_user_count"):
        mismatches.append("linked_ids_found:incomplete")
    if after.get("overleaf_credential_binding_missing_count") != 0:
        mismatches.append("overleaf_credential_binding_missing_count:nonzero")
    if after.get("overleaf_credential_bound_identity_count") != after.get(
        "overleaf_shadow_user_count"
    ):
        mismatches.append("overleaf_credential_bound_identity_count:incomplete")
    if after.get("overleaf_server_enabled") is not True:
        mismatches.append("overleaf_server_enabled:false")

    return {
        "schema_version": SCHEMA_VERSION,
        "result": "PASS" if not mismatches else "FAIL",
        "before_label": before.get("label", "unknown"),
        "after_label": after.get("label", "unknown"),
        "invariants_checked": len(INVARIANT_FIELDS),
        "mismatches": sorted(set(mismatches)),
        "note": (
            "PASS means the recorded per-identity, MongoDB membership, OAuth "
            "association and encrypted credential-binding fingerprints match. "
            "It does not prove that every MCP tool or client can authenticate; "
            "perform the per-user acceptance tests."
        ),
    }


def make_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Capture or compare a redacted Overleaf/MCP identity manifest."
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    capture = subparsers.add_parser("capture", help="Create a private manifest.")
    capture.add_argument("--settings", type=Path, required=True)
    capture.add_argument("--bindings", type=Path, required=True)
    capture.add_argument("--mongo-user-ids", type=Path, required=True)
    capture.add_argument("--label", required=True)
    capture.add_argument("--output", type=Path, required=True)
    capture.add_argument("--overwrite", action="store_true")

    compare = subparsers.add_parser("compare", help="Compare before/after manifests.")
    compare.add_argument("--before", type=Path, required=True)
    compare.add_argument("--after", type=Path, required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = make_parser().parse_args(argv)
    try:
        if args.command == "capture":
            manifest = build_manifest(
                args.settings,
                args.bindings,
                args.mongo_user_ids,
                args.label,
            )
            write_private_manifest(manifest, args.output, args.overwrite)
            print(
                json.dumps(
                    {
                        "result": "CAPTURED",
                        "label": args.label,
                        "output": str(args.output),
                        "overleaf_shadow_user_count": manifest[
                            "overleaf_shadow_user_count"
                        ],
                        "linked_ids_found": manifest["linked_ids_found"],
                        "linked_ids_missing": manifest["linked_ids_missing"],
                        "overleaf_credential_bound_identity_count": manifest[
                            "overleaf_credential_bound_identity_count"
                        ],
                        "overleaf_credential_binding_missing_count": manifest[
                            "overleaf_credential_binding_missing_count"
                        ],
                        "raw_identities_or_tokens_emitted": False,
                    },
                    sort_keys=True,
                )
            )
            return 0
        result = compare_manifests(args.before, args.after)
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0 if result["result"] == "PASS" else 1
    except AuditError as exc:
        print("MCP identity audit error: " + str(exc), file=sys.stderr)
        return 2
    except OSError as exc:
        print(
            "MCP identity audit I/O error: " + exc.__class__.__name__,
            file=sys.stderr,
        )
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
