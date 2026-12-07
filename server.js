require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const express = require('express');

const DIRECTION_PATTERNS = {
  income: /\b(pemasukan|masuk|income|terima|diterima|penjualan|jual)\b/i,
  expense: /\b(pengeluaran|keluar|expense|bayar|beli|belanja)\b/i,
};
const CLASSIFIER_PATTERN =
  /\b(pemasukan|masuk|income|terima|diterima|pengeluaran|keluar|expense)\b/gi;
const AMOUNT_PATTERN = /(?:rp\.?\s*)?(\d(?:[\d.,]*\d)?)(?:\s*(rb|ribu|k|jt|juta))?/i;
const ITEM_LINE_PATTERN = /^\s*(\d+)\s*[.)]\s*(.+?)\s*$/;
const RATE_PATTERN = /(\d+(?:[.,]\d+)?)\s*(m|b)\s*\/\s*s\b/i;
const TRAILING_PRICE_PATTERN =
  /(?:rp\.?\s*)?(\d(?:[\d.,]*\d)?)(?:\s*(rb|ribu|k|jt|juta))?\s*$/i;
const TRANSACTION_NUMBER_PATTERN =
  /\btransaksi\b[^\n#]*#\s*(\d+)|\btransaksi\s+(?:beli|jual|pemasukan|pengeluaran)\s+(\d+)\b/i;
const INCOME_LABEL_PATTERN = /\b(?:income|rate)\s+brainrot\b/gi;
const MULTIPLIERS = { rb: 1000, ribu: 1000, k: 1000, jt: 1000000, juta: 1000000 };

function parseAmount(number, suffix) {
  let normalized = number;
  if (number.includes('.') && number.includes(',')) {
    const decimalSeparator = number.lastIndexOf('.') > number.lastIndexOf(',') ? '.' : ',';
    const groupingSeparator = decimalSeparator === '.' ? ',' : '.';
    normalized = number.split(groupingSeparator).join('').replace(decimalSeparator, '.');
  } else if (number.includes('.') || number.includes(',')) {
    const separator = number.includes('.') ? '.' : ',';
    const splitAt = number.lastIndexOf(separator);
    const left = number.slice(0, splitAt);
    const right = number.slice(splitAt + 1);
    if (right.length === 3 && !suffix) {
      normalized = left + right;
    } else if (suffix || right.length < 3) {
      normalized = left.replace(/[.,]/g, '') + '.' + right;
    } else {
      normalized = number.replace(/[.,]/g, '');
    }
  }

  const amount = Math.round(Number(normalized) * (MULTIPLIERS[(suffix || '').toLowerCase()] || 1));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

function parseTransaction(text) {
  const lines = text.split(/\r?\n/);
  const numberedLines = lines
    .map((line, index) => ({ index, match: line.match(ITEM_LINE_PATTERN) }))
    .filter(({ match }) => match);
  const numberMatch = text.match(TRANSACTION_NUMBER_PATTERN);
  const transactionNumber = numberMatch ? numberMatch[1] || numberMatch[2] : null;

  if (numberedLines.length) {
    const header = lines.slice(0, numberedLines[0].index).join('\n');
    const directions = Object.entries(DIRECTION_PATTERNS)
      .filter(([, pattern]) => pattern.test(header))
      .map(([direction]) => direction);
    if (directions.length !== 1) return null;

    const items = [];
    for (const { match } of numberedLines) {
      const itemText = match[2];
      const rateMatch = RATE_PATTERN.exec(itemText);
      const priceMatch = TRAILING_PRICE_PATTERN.exec(itemText);
      if (!rateMatch || !priceMatch || rateMatch.index >= priceMatch.index) return null;

      const unitPrice = parseAmount(priceMatch[1], priceMatch[2]);
      const rateNumber = Number(rateMatch[1].replace(',', '.'));
      if (!unitPrice || !Number.isFinite(rateNumber)) return null;
      const rateValue = String(rateNumber);
      const name = itemText
        .slice(0, rateMatch.index) + ' ' + itemText.slice(rateMatch.index + rateMatch[0].length, priceMatch.index);
      const cleanName = name
        .replace(INCOME_LABEL_PATTERN, ' ')
        .replace(/[|()\s:;,-]+/g, ' ')
        .trim();
      if (!cleanName) return null;

      items.push({
        itemNumber: Number(match[1]),
        name: cleanName,
        incomeRate: rateValue + rateMatch[2].toLowerCase() + '/s',
        unitPrice,
      });
    }

    return {
      transactionNumber,
      direction: directions[0],
      amount: items.reduce((total, item) => total + item.unitPrice, 0),
      description: items.map((item) => item.name).join('; '),
      items,
    };
  }

  const directions = Object.entries(DIRECTION_PATTERNS)
    .filter(([, pattern]) => pattern.test(text))
    .map(([direction]) => direction);
  if (directions.length !== 1) return null;

  const amountText = text.replace(/#\s*\d+/g, ' ');
  const amountMatch = AMOUNT_PATTERN.exec(amountText);
  if (!amountMatch) return null;
  const amount = parseAmount(amountMatch[1], amountMatch[2]);
  if (!amount) return null;

  const description = (amountText.slice(0, amountMatch.index) + ' ' + amountText.slice(amountMatch.index + amountMatch[0].length))
    .replace(CLASSIFIER_PATTERN, ' ')
    .replace(/\b(transaksi|rp\.?|rb|ribu|k|jt|juta)\b/gi, ' ')
    .replace(/[\s:;,|-]+/g, ' ')
    .trim();

  return {
    transactionNumber,
    direction: directions[0],
    amount,
    description: description || 'Transaksi',
    items: [],
  };
}

function verifySignature(body, signature, appSecret) {
  if (!Buffer.isBuffer(body) || !signature || !signature.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(body).digest('hex');
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

function webhookTransactions(payload, allowedGroupId) {
  const transactions = [];
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const message of value.messages || []) {
        const groupId = message.group_id || message.group?.id || value.group_id;
        if (groupId !== allowedGroupId) continue;

        const text = message.text?.body || message.image?.caption || message.document?.caption;
        if (!text) continue;
        const transaction = parseTransaction(text);
        if (!transaction) continue;

        const timestamp = Number(message.timestamp);
        const createdAt = Number.isFinite(timestamp) && timestamp > 0
          ? new Date(timestamp * 1000).toISOString()
          : new Date().toISOString();
        transactions.push({
          messageId: message.id || '',
          groupId,
          sender: message.from || '',
          createdAt,
          rawText: text,
          ...transaction,
        });
      }
    }
  }
  return transactions;
}

function initializeDatabase(databasePath) {
  fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  const database = new Database(databasePath);
  database.pragma('foreign_keys = ON');
  database.exec(`
    CREATE TABLE IF NOT EXISTS transactions (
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
    );
    CREATE TABLE IF NOT EXISTS transaction_items (
      transaction_id INTEGER NOT NULL,
      item_number INTEGER NOT NULL,
      name TEXT NOT NULL,
      income_rate TEXT NOT NULL,
      unit_price INTEGER NOT NULL,
      PRIMARY KEY (transaction_id, item_number),
      FOREIGN KEY (transaction_id) REFERENCES transactions(id)
    );
  `);

  const columns = database.prepare('PRAGMA table_info(transactions)').all().map((column) => column.name);
  if (!columns.includes('transaction_number')) {
    database.exec('ALTER TABLE transactions ADD COLUMN transaction_number TEXT');
  }
  return database;
}

function saveTransactions(database, transactions) {
  const insertTransaction = database.prepare(`
    INSERT OR IGNORE INTO transactions
      (message_id, group_id, sender, created_at, direction, amount, description, raw_text, transaction_number)
    VALUES
      (@messageId, @groupId, @sender, @createdAt, @direction, @amount, @description, @rawText, @transactionNumber)
  `);
  const insertItem = database.prepare(`
    INSERT INTO transaction_items (transaction_id, item_number, name, income_rate, unit_price)
    VALUES (@transactionId, @itemNumber, @name, @incomeRate, @unitPrice)
  `);
  const saveBatch = database.transaction((records) => {
    let saved = 0;
    for (const transaction of records) {
      const result = insertTransaction.run({
        ...transaction,
        transactionNumber: transaction.transactionNumber || null,
      });
      if (!result.changes) continue;
      saved += 1;
      for (const item of transaction.items || []) {
        insertItem.run({ transactionId: result.lastInsertRowid, ...item });
      }
    }
    return saved;
  });
  return saveBatch(transactions);
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

function exportCsv(database) {
  const header = [
    'waktu_utc', 'grup', 'pengirim', 'nomor_transaksi', 'jenis', 'total_idr',
    'nomor_item', 'nama_item', 'income_brainrot_per_detik', 'harga_satuan_idr', 'keterangan', 'pesan',
  ];
  const rows = database.prepare(`
    SELECT t.created_at, t.group_id, t.sender, t.transaction_number, t.direction, t.amount,
      i.item_number, i.name, i.income_rate, i.unit_price, t.description, t.raw_text
    FROM transactions AS t
    LEFT JOIN transaction_items AS i ON i.transaction_id = t.id
    ORDER BY t.created_at, t.id, i.item_number
  `).all();
  return [header, ...rows.map((row) => Object.values(row))]
    .map((row) => row.map(csvCell).join(','))
    .join('\r\n') + '\r\n';
}

function createApp(config, database) {
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_request, response) => response.json({ status: 'ok' }));
  app.get('/webhook', (request, response) => {
    const mode = request.query['hub.mode'];
    const token = request.query['hub.verify_token'];
    const challenge = request.query['hub.challenge'];
    if (mode === 'subscribe' && token === config.verifyToken && challenge) {
      return response.status(200).type('text/plain').send(challenge);
    }
    return response.sendStatus(403);
  });

  app.post('/webhook', express.raw({ type: 'application/json', limit: '1mb' }), (request, response) => {
    if (!verifySignature(request.body, request.get('x-hub-signature-256'), config.appSecret)) {
      return response.status(401).json({ error: 'invalid signature' });
    }
    let payload;
    try {
      payload = JSON.parse(request.body.toString('utf8'));
    } catch {
      return response.status(400).json({ error: 'invalid JSON' });
    }

    const transactions = webhookTransactions(payload, config.groupId);
    const saved = saveTransactions(database, transactions);
    return response.json({ received: transactions.length, saved });
  });

  app.get('/transactions.csv', (request, response) => {
    const authorization = request.get('authorization') || '';
    const expected = 'Bearer ' + config.adminToken;
    const actualBuffer = Buffer.from(authorization);
    const expectedBuffer = Buffer.from(expected);
    const authorized = actualBuffer.length === expectedBuffer.length
      && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
    if (!authorized) return response.sendStatus(401);
    return response
      .type('text/csv; charset=utf-8')
      .attachment('transaksi.csv')
      .send('\ufeff' + exportCsv(database));
  });

  return app;
}

function loadConfig(environment = process.env) {
  const required = {
    appSecret: 'META_APP_SECRET',
    verifyToken: 'META_VERIFY_TOKEN',
    groupId: 'WHATSAPP_GROUP_ID',
    adminToken: 'ADMIN_TOKEN',
  };
  const config = {};
  const missing = [];
  for (const [key, variable] of Object.entries(required)) {
    if (!environment[variable]) missing.push(variable);
    else config[key] = environment[variable];
  }
  if (missing.length) throw new Error('Missing required environment variables: ' + missing.join(', '));
  config.port = Number(environment.PORT || 8080);
  config.databasePath = environment.DATABASE_PATH || 'transactions.sqlite3';
  return config;
}

if (require.main === module) {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const database = initializeDatabase(config.databasePath);
  const app = createApp(config, database);
  app.listen(config.port, '0.0.0.0', () => {
    console.log(`WhatsApp webhook listening on port ${config.port}`);
  });
}

module.exports = {
  createApp,
  exportCsv,
  initializeDatabase,
  loadConfig,
  parseAmount,
  parseTransaction,
  saveTransactions,
  verifySignature,
  webhookTransactions,
};