import hashlib
import hmac
import json
import os
import tempfile
import unittest

from bot import (
    export_csv,
    initialize_database,
    parse_transaction,
    save_transactions,
    verify_signature,
    webhook_transactions,
)


class TransactionParserTests(unittest.TestCase):
    def test_parses_rupiah_thousands(self):
        result = parse_transaction("Pengeluaran Rp 25.000 beli bahan baku")
        self.assertEqual(result, {
            "transaction_number": None,
            "direction": "expense",
            "amount": 25000,
            "description": "beli bahan baku",
            "items": [],
        })

    def test_parses_decimal_suffix(self):
        result = parse_transaction("Pemasukan 1,5 jt penjualan")
        self.assertEqual(result["amount"], 1500000)
        self.assertEqual(result["direction"], "income")

    def test_ignores_ambiguous_or_non_transaction_text(self):
        self.assertIsNone(parse_transaction("Rp 25.000 untuk bahan baku"))
        self.assertIsNone(parse_transaction("masuk 25000 keluar 5000"))

    def test_parses_brainrot_purchase_list(self):
        result = parse_transaction(
            "Transaksi beli#46\nList item\n"
            "1. Dragon diamon | income brainrot 2b/s | 165k"
        )
        self.assertEqual(result["transaction_number"], "46")
        self.assertEqual(result["direction"], "expense")
        self.assertEqual(result["amount"], 165000)
        self.assertEqual(result["items"], [{
            "item_number": 1,
            "name": "Dragon diamon",
            "income_rate": "2b/s",
            "unit_price": 165000,
        }])


class WebhookTests(unittest.TestCase):
    def test_signature_is_verified(self):
        body = b'{"object":"whatsapp_business_account"}'
        signature = "sha256=" + hmac.new(b"secret", body, hashlib.sha256).hexdigest()
        self.assertTrue(verify_signature(body, signature, "secret"))
        self.assertFalse(verify_signature(body, signature, "wrong"))

    def test_only_allowed_group_transactions_are_extracted(self):
        payload = {
            "entry": [{"changes": [{"value": {"messages": [
                {"id": "m1", "group_id": "group-1", "from": "user-1", "timestamp": "1700000000",
                 "text": {"body": "Masuk 50rb penjualan"}},
                {"id": "m2", "group_id": "other-group", "text": {"body": "Keluar 20rb bensin"}},
            ]}}]}]
        }
        transactions = list(webhook_transactions(payload, "group-1"))
        self.assertEqual(len(transactions), 1)
        self.assertEqual(transactions[0]["message_id"], "m1")
        self.assertEqual(transactions[0]["amount"], 50000)

    def test_duplicate_webhook_message_is_saved_once(self):
        transaction = {
            "message_id": "m1", "group_id": "group-1", "sender": "user-1",
            "created_at": "2026-01-01T00:00:00+00:00", "direction": "income",
            "amount": 50000, "description": "penjualan", "raw_text": "Masuk 50rb penjualan",
        }
        with tempfile.TemporaryDirectory() as directory:
            database_path = os.path.join(directory, "transactions.sqlite3")
            initialize_database(database_path)
            self.assertEqual(save_transactions(database_path, [transaction]), 1)
            self.assertEqual(save_transactions(database_path, [transaction]), 0)

    def test_brainrot_items_are_saved_and_exported(self):
        transaction = {
            "message_id": "m2", "group_id": "group-1", "sender": "user-1",
            "created_at": "2026-01-01T00:00:00+00:00", "direction": "expense",
            "amount": 165000, "description": "Dragon diamon", "raw_text": "Transaksi beli#46",
            "transaction_number": "46",
            "items": [{
                "item_number": 1, "name": "Dragon diamon",
                "income_rate": "2b/s", "unit_price": 165000,
            }],
        }
        with tempfile.TemporaryDirectory() as directory:
            database_path = os.path.join(directory, "transactions.sqlite3")
            initialize_database(database_path)
            self.assertEqual(save_transactions(database_path, [transaction]), 1)
            exported = export_csv(database_path).decode("utf-8-sig")
            self.assertIn("46,expense,165000,1,Dragon diamon,2b/s,165000", exported)

    def test_image_caption_is_parsed_as_transaction_text(self):
        payload = {
            "entry": [{"changes": [{"value": {"messages": [{
                "id": "m3", "group_id": "group-1", "from": "user-1",
                "image": {"caption": "Transaksi beli#46\nList item\n1. Dragon diamon 2b/s 165k"},
            }]}}]}]
        }
        transactions = list(webhook_transactions(payload, "group-1"))
        self.assertEqual(transactions[0]["transaction_number"], "46")
        self.assertEqual(transactions[0]["items"][0]["unit_price"], 165000)


if __name__ == "__main__":
    unittest.main()