import csv
import hashlib
import hmac
import io
import json
import os
import re
import sqlite3
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse


DIRECTION_PATTERNS = {
    "income": re.compile(
        r"\b(pemasukan|masuk|income|terima|diterima|penjualan|jual)\b", re.I
    ),
    "expense": re.compile(
        r"\b(pengeluaran|keluar|expense|bayar|beli|belanja)\b", re.I
    ),
}
CLASSIFIER_PATTERN = re.compile(
    r"\b(pemasukan|masuk|income|terima|diterima|pengeluaran|keluar|expense)\b", re.I
)
AMOUNT_PATTERN = re.compile(
    r"(?i)(?:rp\.?\s*)?(\d(?:[\d.,]*\d)?)(?:\s*(rb|ribu|k|jt|juta))?"
)
ITEM_LINE_PATTERN = re.compile(r"^\s*(\d+)\s*[.)]\s*(.+?)\s*$")
RATE_PATTERN = re.compile(r"(?i)(\d+(?:[.,]\d+)?)\s*(m|b)\s*/\s*s\b")
TRAILING_PRICE_PATTERN = re.compile(
    r"(?i)(?:rp\.?\s*)?(\d(?:[\d.,]*\d)?)(?:\s*(rb|ribu|k|jt|juta))?\s*$"
)
TRANSACTION_NUMBER_PATTERN = re.compile(
    r"(?i)\btransaksi\b[^\n#]*#\s*(\d+)"
    r"|\btransaksi\s+(?:beli|jual|pemasukan|pengeluaran)\s+(\d+)\b"
)
INCOME_LABEL_PATTERN = re.compile(r"(?i)\b(?:income|rate)\s+brainrot\b")
MULTIPLIERS = {"rb": 1_000, "ribu": 1_000, "k": 1_000, "jt": 1_000_000, "juta": 1_000_000}


def parse_amount(number, suffix):
    normalized = number
    if "." in number and "," in number:
        decimal_separator = "." if number.rfind(".") > number.rfind(",") else ","
        grouping_separator = "," if decimal_separator == "." else "."
        normalized = number.replace(grouping_separator, "").replace(decimal_separator, ".")
    elif "." in number or "," in number:
        separator = "." if "." in number else ","
        left, right = number.rsplit(separator, 1)
        if len(right) == 3 and not suffix:
            normalized = left + right
        elif suffix or len(right) < 3:
            normalized = left.replace(".", "").replace(",", "") + "." + right
        else:
            normalized = number.replace(".", "").replace(",", "")

    try:
        amount = Decimal(normalized) * MULTIPLIERS.get((suffix or "").lower(), 1)
    except InvalidOperation:
        return None
    return int(amount.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def parse_transaction(text):
    lines = text.splitlines()
    numbered_lines = [(index, ITEM_LINE_PATTERN.match(line)) for index, line in enumerate(lines)]
    numbered_lines = [(index, match) for index, match in numbered_lines if match]
    number_match = TRANSACTION_NUMBER_PATTERN.search(text)
    transaction_number = next((value for value in number_match.groups() if value), None) if number_match else None

    if numbered_lines:
        header = "\n".join(lines[: numbered_lines[0][0]])
        directions = [kind for kind, pattern in DIRECTION_PATTERNS.items() if pattern.search(header)]
        if len(directions) != 1:
            return None

        items = []
        for _, line_match in numbered_lines:
            item_text = line_match.group(2)
            rate_match = RATE_PATTERN.search(item_text)
            price_match = TRAILING_PRICE_PATTERN.search(item_text)
            if not rate_match or not price_match or rate_match.start() >= price_match.start():
                return None

            unit_price = parse_amount(price_match.group(1), price_match.group(2))
            if unit_price is None or unit_price <= 0:
                return None
            rate_value = rate_match.group(1).replace(",", ".")
            try:
                rate_value = format(Decimal(rate_value).normalize(), "f")
            except InvalidOperation:
                return None
            name = item_text[: rate_match.start()] + " " + item_text[rate_match.end() : price_match.start()]
            name = INCOME_LABEL_PATTERN.sub(" ", name)
            name = re.sub(r"[|()\s:;,\-]+", " ", name).strip()
            if not name:
                return None
            items.append({
                "item_number": int(line_match.group(1)),
                "name": name,
                "income_rate": rate_value + rate_match.group(2).lower() + "/s",
                "unit_price": unit_price,
            })

        return {
            "transaction_number": transaction_number,
            "direction": directions[0],
            "amount": sum(item["unit_price"] for item in items),
            "description": "; ".join(item["name"] for item in items),
            "items": items,
        }

    directions = [kind for kind, pattern in DIRECTION_PATTERNS.items() if pattern.search(text)]
    if len(directions) != 1:
        return None
    amount_text = re.sub(r"#\s*\d+", " ", text)
    amount_match = AMOUNT_PATTERN.search(amount_text)
    if not amount_match:
        return None
    amount = parse_amount(amount_match.group(1), amount_match.group(2))
    if amount is None or amount <= 0:
        return None

    description = amount_text[: amount_match.start()] + " " + amount_text[amount_match.end() :]
    description = CLASSIFIER_PATTERN.sub(" ", description)
    description = re.sub(r"\b(transaksi|rp\.?|rb|ribu|k|jt|juta)\b", " ", description, flags=re.I)
    description = re.sub(r"[\s:;,|\-]+", " ", description).strip()
    return {
        "transaction_number": transaction_number,
        "direction": directions[0],
        "amount": amount,
        "description": description or "Transaksi",
        "items": [],
    }


def verify_signature(body, signature, app_secret):
    if not signature or not signature.startswith("sha256="):
        return False
    expected = "sha256=" + hmac.new(app_secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature, expected)


def webhook_transactions(payload, allowed_group_id):
    for entry in payload.get("entry", []):
        for change in entry.get("changes", []):
            value = change.get("value", {})
            for message in value.get("messages", []):
                group = message.get("group") or {}
                group_id = message.get("group_id") or group.get("id") or value.get("group_id")
                if group_id != allowed_group_id:
                    continue

                message_content = message.get("text", {})
                text = message_content.get("body")
                if text is None:
                    message_content = message.get("image", {})
                    text = message_content.get("caption")
                if text is None:
                    message_content = message.get("document", {})
                    text = message_content.get("caption")
                if not text:
                    continue

                transaction = parse_transaction(text)
                if not transaction:
                    continue
                try:
                    created_at = datetime.fromtimestamp(
                        int(message.get("timestamp", "0")), tz=timezone.utc
                    ).isoformat()
                except (ValueError, TypeError, OverflowError):
                    created_at = datetime.now(timezone.utc).isoformat()
                yield {
                    "message_id": message.get("id", ""),
                    "group_id": group_id,
                    "sender": message.get("from", ""),
                    "created_at": created_at,
                    "raw_text": text,
                    **transaction,
                }


def initialize_database(database_path):
    parent = os.path.dirname(os.path.abspath(database_path))
    os.makedirs(parent, exist_ok=True)
    with sqlite3.connect(database_path) as connection:
        connection.execute(
            """CREATE TABLE IF NOT EXISTS transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id TEXT NOT NULL UNIQUE,
                group_id TEXT NOT NULL,
                sender TEXT NOT NULL,
                created_at TEXT NOT NULL,
                direction TEXT NOT NULL,
                amount INTEGER NOT NULL,
                description TEXT NOT NULL,
                raw_text TEXT NOT NULL,
                transaction_number TEXT
            )"""
        )
        columns = {row[1] for row in connection.execute("PRAGMA table_info(transactions)")}
        if "transaction_number" not in columns:
            connection.execute("ALTER TABLE transactions ADD COLUMN transaction_number TEXT")
        connection.execute(
            """CREATE TABLE IF NOT EXISTS transaction_items (
                transaction_id INTEGER NOT NULL,
                item_number INTEGER NOT NULL,
                name TEXT NOT NULL,
                income_rate TEXT NOT NULL,
                unit_price INTEGER NOT NULL,
                PRIMARY KEY (transaction_id, item_number),
                FOREIGN KEY (transaction_id) REFERENCES transactions(id)
            )"""
        )


def save_transactions(database_path, transactions):
    saved = 0
    with sqlite3.connect(database_path) as connection:
        for transaction in transactions:
            cursor = connection.execute(
                """INSERT OR IGNORE INTO transactions
                (message_id, group_id, sender, created_at, direction, amount, description, raw_text,
                 transaction_number)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                tuple(
                    transaction[key]
                    for key in (
                        "message_id",
                        "group_id",
                        "sender",
                        "created_at",
                        "direction",
                        "amount",
                        "description",
                        "raw_text",
                    )
                ) + (transaction.get("transaction_number"),),
            )
            saved += cursor.rowcount
            if cursor.rowcount:
                transaction_id = cursor.lastrowid
                connection.executemany(
                    """INSERT INTO transaction_items
                    (transaction_id, item_number, name, income_rate, unit_price)
                    VALUES (?, ?, ?, ?, ?)""",
                    [
                        (
                            transaction_id,
                            item["item_number"],
                            item["name"],
                            item["income_rate"],
                            item["unit_price"],
                        )
                        for item in transaction.get("items", [])
                    ],
                )
    return saved


def export_csv(database_path):
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow([
        "waktu_utc", "grup", "pengirim", "nomor_transaksi", "jenis",
        "total_idr", "nomor_item", "nama_item", "income_brainrot_per_detik",
        "harga_satuan_idr", "keterangan", "pesan",
    ])
    with sqlite3.connect(database_path) as connection:
        rows = connection.execute(
            """SELECT t.created_at, t.group_id, t.sender, t.transaction_number, t.direction,
            t.amount, i.item_number, i.name, i.income_rate, i.unit_price, t.description, t.raw_text
            FROM transactions AS t LEFT JOIN transaction_items AS i ON i.transaction_id = t.id
            ORDER BY t.created_at, t.id, i.item_number"""
        )
        writer.writerows(rows)
    return output.getvalue().encode("utf-8-sig")


class WebhookHandler(BaseHTTPRequestHandler):
    def respond(self, status, body, content_type="application/json"):
        encoded = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self.respond(200, '{"status":"ok"}')
            return
        if parsed.path == "/webhook":
            query = parse_qs(parsed.query)
            if (
                query.get("hub.mode") == ["subscribe"]
                and query.get("hub.verify_token") == [self.server.verify_token]
            ):
                self.respond(200, query.get("hub.challenge", [""])[0], "text/plain")
            else:
                self.respond(403, '{"error":"verification failed"}')
            return
        if parsed.path == "/transactions.csv":
            authorization = self.headers.get("Authorization", "")
            expected = "Bearer " + self.server.admin_token
            if not hmac.compare_digest(authorization, expected):
                self.respond(401, '{"error":"unauthorized"}')
                return
            self.respond(
                200,
                export_csv(self.server.database_path),
                "text/csv; charset=utf-8",
            )
            return
        self.respond(404, '{"error":"not found"}')

    def do_POST(self):
        if urlparse(self.path).path != "/webhook":
            self.respond(404, '{"error":"not found"}')
            return
        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length <= 0 or content_length > 1_000_000:
            self.respond(400, '{"error":"invalid payload size"}')
            return
        body = self.rfile.read(content_length)
        if not verify_signature(
            body, self.headers.get("X-Hub-Signature-256"), self.server.app_secret
        ):
            self.respond(401, '{"error":"invalid signature"}')
            return
        try:
            payload = json.loads(body)
        except (json.JSONDecodeError, UnicodeDecodeError):
            self.respond(400, '{"error":"invalid JSON"}')
            return

        transactions = list(webhook_transactions(payload, self.server.group_id))
        saved = save_transactions(self.server.database_path, transactions)
        self.respond(200, json.dumps({"received": len(transactions), "saved": saved}))

    def log_message(self, format_string, *args):
        print("%s - %s" % (self.address_string(), format_string % args))


def main():
    required = ["META_APP_SECRET", "META_VERIFY_TOKEN", "WHATSAPP_GROUP_ID", "ADMIN_TOKEN"]
    missing = [name for name in required if not os.environ.get(name)]
    if missing:
        raise SystemExit("Missing required environment variables: " + ", ".join(missing))

    database_path = os.environ.get("DATABASE_PATH", "transactions.sqlite3")
    initialize_database(database_path)
    server = ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), WebhookHandler)
    server.app_secret = os.environ["META_APP_SECRET"]
    server.verify_token = os.environ["META_VERIFY_TOKEN"]
    server.group_id = os.environ["WHATSAPP_GROUP_ID"]
    server.admin_token = os.environ["ADMIN_TOKEN"]
    server.database_path = database_path
    print("Webhook listening on port %s" % server.server_port)
    server.serve_forever()


if __name__ == "__main__":
    main()