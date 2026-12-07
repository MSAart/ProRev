const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const {
  createApp,
  exportCsv,
  initializeDatabase,
  parseTransaction,
  saveTransactions,
  verifySignature,
  webhookTransactions,
} = require('./server');

test('parses the numbered brainrot purchase example', () => {
  const result = parseTransaction(
    'Transaksi beli#46\nList item\n1. Dragon Diamond | income brainrot 2b/s | 165k',
  );
  assert.deepEqual(result, {
    transactionNumber: '46',
    direction: 'expense',
    amount: 165000,
    description: 'Dragon Diamond',
    items: [{ itemNumber: 1, name: 'Dragon Diamond', incomeRate: '2b/s', unitPrice: 165000 }],
  });
});

test('sums multiple item prices and parses common rupiah values', () => {
  const result = parseTransaction(
    'Transaksi beli#47\n1. Item satu | 2b/s | 165k\n2. Item dua | 450m/s | 25 ribu',
  );
  assert.equal(result.amount, 190000);
  assert.equal(result.items.length, 2);
  assert.equal(parseTransaction('Pemasukan 1,5 jt penjualan').amount, 1500000);
});

test('ignores ambiguous, unnumbered item text', () => {
  assert.equal(parseTransaction('Rp 25.000 untuk bahan baku'), null);
  assert.equal(parseTransaction('Transaksi beli#48\n1. Item tanpa harga'), null);
});

test('verifies Meta SHA-256 signatures', () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');
  const signature = 'sha256=' + crypto.createHmac('sha256', 'secret').update(body).digest('hex');
  assert.equal(verifySignature(body, signature, 'secret'), true);
  assert.equal(verifySignature(body, signature, 'wrong'), false);
});

test('accepts only the configured group and extracts image captions', () => {
  const payload = {
    entry: [{ changes: [{ value: { messages: [
      { id: 'm1', group_id: 'group-1', from: 'user-1', image: { caption: 'Transaksi beli#46\n1. Item 2b/s 165k' } },
      { id: 'm2', group_id: 'other-group', text: { body: 'Pemasukan 10k' } },
    ] } }] }],
  };
  const transactions = webhookTransactions(payload, 'group-1');
  assert.equal(transactions.length, 1);
  assert.equal(transactions[0].transactionNumber, '46');
  assert.equal(transactions[0].items[0].unitPrice, 165000);
});

test('stores items once and exports transaction details to CSV', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-'));
  const databasePath = path.join(directory, 'transactions.sqlite3');
  const database = initializeDatabase(databasePath);
  const transaction = {
    messageId: 'm1', groupId: 'group-1', sender: 'user-1', createdAt: '2026-01-01T00:00:00.000Z',
    transactionNumber: '46', direction: 'expense', amount: 165000, description: 'Dragon Diamond',
    rawText: 'Transaksi beli#46',
    items: [{ itemNumber: 1, name: 'Dragon Diamond', incomeRate: '2b/s', unitPrice: 165000 }],
  };
  assert.equal(saveTransactions(database, [transaction]), 1);
  assert.equal(saveTransactions(database, [transaction]), 0);
  assert.match(exportCsv(database), /"46","expense","165000","1","Dragon Diamond","2b\/s","165000"/);
  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('webhook verifies callback, rejects bad signatures, and exports behind admin token', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-http-'));
  const database = initializeDatabase(path.join(directory, 'transactions.sqlite3'));
  const config = { appSecret: 'secret', verifyToken: 'verify-me', groupId: 'group-1', adminToken: 'admin-secret' };
  const app = createApp(config, database);

  const challenge = await request(app)
    .get('/webhook')
    .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': 'challenge-123' });
  assert.equal(challenge.status, 200);
  assert.equal(challenge.text, 'challenge-123');

  const payload = Buffer.from(JSON.stringify({
    entry: [{ changes: [{ value: { messages: [{
      id: 'm1', group_id: 'group-1', text: { body: 'Transaksi beli#46\n1. Dragon Diamond 2b/s 165k' },
    }] } }] }],
  }));
  const signature = 'sha256=' + crypto.createHmac('sha256', 'secret').update(payload).digest('hex');
  const accepted = await request(app).post('/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signature).send(payload.toString('utf8'));
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body, { received: 1, saved: 1 });

  const rejected = await request(app).post('/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', 'sha256=invalid').send(payload.toString('utf8'));
  assert.equal(rejected.status, 401);
  assert.equal((await request(app).get('/transactions.csv')).status, 401);
  const csv = await request(app).get('/transactions.csv').set('Authorization', 'Bearer admin-secret');
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Dragon Diamond/);

  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});