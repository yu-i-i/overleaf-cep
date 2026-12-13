import json
import tempfile
import unittest
from pathlib import Path

from tools.mcp_identity_audit import (
    AuditError,
    build_manifest,
    compare_manifests,
    write_private_manifest,
)


class McpIdentityAuditTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.settings_path = self.root / "settings.json"
        self.bindings_path = self.root / "bindings.enc.json"
        self.mongo_ids_path = self.root / "mongo-user-ids.txt"
        self.before_path = self.root / "before.private.json"
        self.after_path = self.root / "after.private.json"

        self.id_a = "a" * 24
        self.id_b = "b" * 24
        settings = {
            "users": [
                {"username": "ol_" + self.id_a, "isAdmin": False, "password": "do-not-export"},
                {"username": "ol_" + self.id_b, "isAdmin": False, "password": "do-not-export"},
                {"username": "hub-admin", "isAdmin": True, "password": "do-not-export"},
            ],
            "oauthTokens": [
                {
                    "username": "ol_" + self.id_a,
                    "clientId": "client-a",
                    "scope": "projects files compile",
                    "accessToken": "token-secret-a",
                },
                {
                    "username": "ol_" + self.id_b,
                    "clientId": "client-b",
                    "scope": "projects files",
                    "accessToken": "token-secret-b",
                },
                {
                    "username": "hub-admin",
                    "clientId": "admin-client",
                    "scope": "profile",
                    "accessToken": "must-not-be-exported",
                },
            ],
            "oauthClients": [
                {"clientId": "client-a", "owner": "ol_" + self.id_a},
                {"clientId": "client-b", "owner": "ol_" + self.id_b},
                {"clientId": "admin-client", "owner": "hub-admin"},
            ],
            "mcpServers": {"overleaf": {"enabled": True, "type": "stdio"}},
        }
        bindings = [
            {
                "serverName": "overleaf",
                "username": "ol_" + self.id_a,
                "encryptedValues": "ciphertext-a",
            },
            {
                "serverName": "overleaf",
                "username": "ol_" + self.id_b,
                "encryptedValues": "ciphertext-b",
            },
            {
                "serverName": "overleaf",
                "username": "legacy-admin",
                "encryptedValues": "ciphertext-legacy",
            },
            {
                "serverName": "laposte",
                "username": "some-user",
                "encryptedValues": "ciphertext-other",
            },
        ]
        self.settings_path.write_text(json.dumps(settings), encoding="utf-8")
        self.bindings_path.write_text(json.dumps(bindings), encoding="utf-8")
        self.mongo_ids_path.write_text(
            self.id_a + "\n" + self.id_b + "\n" + "c" * 24 + "\n",
            encoding="utf-8",
        )

    def tearDown(self):
        self.temp.cleanup()

    def capture(self, label):
        return build_manifest(
            self.settings_path,
            self.bindings_path,
            self.mongo_ids_path,
            label,
        )

    def test_capture_counts_only_overleaf_identities_and_tokens(self):
        result = self.capture("before")
        self.assertEqual(result["mcphub_user_count"], 3)
        self.assertEqual(result["other_hub_user_count"], 1)
        self.assertEqual(result["overleaf_shadow_user_count"], 2)
        self.assertEqual(result["linked_ids_found"], 2)
        self.assertEqual(result["linked_ids_missing"], 0)
        self.assertEqual(result["overleaf_oauth_token_count"], 2)
        self.assertEqual(result["overleaf_oauth_client_id_count"], 2)
        self.assertTrue(result["overleaf_server_enabled"])

    def test_each_overleaf_identity_has_matching_encrypted_binding(self):
        result = self.capture("before")
        self.assertEqual(result["overleaf_credential_binding_record_count"], 2)
        self.assertEqual(result["overleaf_credential_bound_identity_count"], 2)
        self.assertEqual(result["overleaf_credential_binding_missing_count"], 0)
        self.assertEqual(len(result["per_identity_fingerprints"]), 2)
        self.assertTrue(
            all(x["has_encrypted_overleaf_binding"] for x in result["per_identity_fingerprints"])
        )

    def test_manifest_contains_no_usernames_ids_clients_or_tokens(self):
        result = self.capture("before")
        serialized = json.dumps(result)
        for value in (
            "ol_" + self.id_a,
            "ol_" + self.id_b,
            self.id_a,
            self.id_b,
            "client-a",
            "ciphertext-a",
            "token-secret-a",
            "do-not-export",
        ):
            self.assertNotIn(value, serialized)

    def test_private_manifest_is_mode_600(self):
        write_private_manifest(self.capture("before"), self.before_path, False)
        self.assertEqual(self.before_path.stat().st_mode & 0o777, 0o600)

    def test_identical_snapshots_pass(self):
        before = self.capture("before")
        after = self.capture("after")
        write_private_manifest(before, self.before_path, False)
        write_private_manifest(after, self.after_path, False)
        result = compare_manifests(self.before_path, self.after_path)
        self.assertEqual(result["result"], "PASS")
        self.assertEqual(result["mismatches"], [])

    def test_changed_binding_ciphertext_fails(self):
        before = self.capture("before")
        write_private_manifest(before, self.before_path, False)
        bindings = json.loads(self.bindings_path.read_text(encoding="utf-8"))
        bindings[0]["encryptedValues"] = "changed-ciphertext"
        self.bindings_path.write_text(json.dumps(bindings), encoding="utf-8")
        after = self.capture("after")
        write_private_manifest(after, self.after_path, False)
        result = compare_manifests(self.before_path, self.after_path)
        self.assertEqual(result["result"], "FAIL")
        self.assertIn("per_identity_fingerprints", result["mismatches"])

    def test_missing_mongo_identity_fails(self):
        before = self.capture("before")
        write_private_manifest(before, self.before_path, False)
        self.mongo_ids_path.write_text(self.id_a + "\n", encoding="utf-8")
        after = self.capture("after")
        write_private_manifest(after, self.after_path, False)
        result = compare_manifests(self.before_path, self.after_path)
        self.assertEqual(result["result"], "FAIL")
        self.assertIn("linked_ids_missing", result["mismatches"])

    def test_missing_credential_binding_fails(self):
        before = self.capture("before")
        write_private_manifest(before, self.before_path, False)
        bindings = json.loads(self.bindings_path.read_text(encoding="utf-8"))
        bindings = [x for x in bindings if x["username"] != "ol_" + self.id_b]
        self.bindings_path.write_text(json.dumps(bindings), encoding="utf-8")
        after = self.capture("after")
        write_private_manifest(after, self.after_path, False)
        result = compare_manifests(self.before_path, self.after_path)
        self.assertEqual(result["result"], "FAIL")
        self.assertIn("per_identity_fingerprints", result["mismatches"])
        self.assertIn("overleaf_credential_binding_missing_count:nonzero", result["mismatches"])

    def test_duplicate_shadow_identity_is_rejected(self):
        settings = json.loads(self.settings_path.read_text(encoding="utf-8"))
        settings["users"].append(
            {"username": "ol_" + self.id_a, "isAdmin": False}
        )
        self.settings_path.write_text(json.dumps(settings), encoding="utf-8")
        with self.assertRaises(AuditError):
            self.capture("duplicate")

    def test_duplicate_credential_binding_is_rejected(self):
        bindings = json.loads(self.bindings_path.read_text(encoding="utf-8"))
        bindings.append(bindings[0])
        self.bindings_path.write_text(json.dumps(bindings), encoding="utf-8")
        with self.assertRaises(AuditError):
            self.capture("duplicate-binding")

    def test_invalid_mongo_id_is_rejected(self):
        self.mongo_ids_path.write_text("not-an-object-id\n", encoding="utf-8")
        with self.assertRaises(AuditError):
            self.capture("invalid")

    def test_existing_output_is_not_overwritten_without_opt_in(self):
        write_private_manifest(self.capture("before"), self.before_path, False)
        with self.assertRaises(AuditError):
            write_private_manifest(self.capture("after"), self.before_path, False)


if __name__ == "__main__":
    unittest.main()
