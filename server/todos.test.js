// To-do sheet of the report export: which to-dos fall in a range, filters, and the .xlsx writer.
// Uses a throwaway SQLite file — never touches the real data/ folder.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-todo-test-'));
const { initDb, q } = await import('./db.js');
const { todoRows } = await import('./routes/reports.js');
const { createXlsx, sheetNames } = await import('./lib/xlsx.js');

const day = (s) => Date.parse(`${s}T09:00:00Z`);
let alice;
let bob;
let kemenkeu;
let kominfo;

async function todo(userId, text, { projects = [], start = null, end = null, created, done = null }) {
  await q.run(
    `INSERT INTO todos (workspace_id, user_id, text, project_ids, start_day, end_day, done_at, created_at, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    userId, text, JSON.stringify(projects), start, end, done, created, created,
  );
}

before(async () => {
  await initDb();
  await q.run("INSERT INTO workspaces (id, name, slug, created_at) VALUES (1, 'W', 'w', 0)");
  alice = (await q.run("INSERT INTO users (name, email, created_at) VALUES ('Alice', 'a@x.io', 0) RETURNING id")).rows[0].id;
  bob = (await q.run("INSERT INTO users (name, email, created_at) VALUES ('Bob', 'b@x.io', 0) RETURNING id")).rows[0].id;
  const client = (await q.run("INSERT INTO clients (workspace_id, name, created_at) VALUES (1, 'Gov', 0) RETURNING id")).rows[0].id;
  kemenkeu = (await q.run('INSERT INTO projects (workspace_id, name, client_id, created_at) VALUES (1, ?, ?, 0) RETURNING id', 'Kemenkeu', client)).rows[0].id;
  kominfo = (await q.run("INSERT INTO projects (workspace_id, name, created_at) VALUES (1, 'Kominfo', 0) RETURNING id")).rows[0].id;

  await todo(alice, 'Open since last week', { projects: [kominfo], created: day('2026-12-01') });
  await todo(alice, 'Done before range', { created: day('2026-11-20'), done: day('2026-11-25') });
  await todo(alice, 'Planned next month', { start: '2027-01-05', end: '2027-01-09', created: day('2026-12-08') });
  await todo(alice, 'Planned this week', { projects: [kemenkeu], start: '2026-12-07', end: '2026-12-11', created: day('2026-11-30'), done: day('2026-12-09') });
  await todo(alice, 'No project', { created: day('2026-12-08') });
  await todo(bob, 'Bob task', { projects: [kemenkeu], created: day('2026-12-08') });
});

const week = { start: Date.parse('2026-12-07T00:00:00Z'), end: Date.parse('2026-12-14T00:00:00Z'), users: null, projects: null, clients: null };
const texts = (rows) => rows.slice(1).map((r) => r[2]);

// Time entries of the report, as reportEntries gives them (only the project ids matter here).
const onKemenkeu = () => ({ projectId: kemenkeu, projects: [{ id: kemenkeu }] });
const both = () => [{ projectId: kemenkeu, projects: [{ id: kemenkeu }] }, { projectId: kominfo, projects: [{ id: kominfo }] }];

test('range overlap: open to-dos carry on, done and future ones drop out', async () => {
  const rows = await todoRows({ id: alice, wsId: 1, role: 'member' }, week, 'UTC', both());
  assert.deepEqual(rows[0], ['Project', 'Client', 'To-do', 'Status', 'Planned From', 'Planned To', 'Added', 'Completed', 'User']);
  // Sorted by project, without project last.
  assert.deepEqual(texts(rows), ['Planned this week', 'Open since last week', 'No project']);
  assert.deepEqual(rows[1].slice(0, 6), ['Kemenkeu', 'Gov', 'Planned this week', 'Done', '2026-12-07', '2026-12-11']);
});

test('only projects that have time entries in the report; to-dos without a project stay', async () => {
  const member = { id: alice, wsId: 1, role: 'member' };
  assert.deepEqual(texts(await todoRows(member, week, 'UTC', [onKemenkeu()])), ['Planned this week', 'No project']);
  assert.deepEqual(texts(await todoRows(member, week, 'UTC', [])), ['No project']);
});

test('members see only their own; admins see the team and the user filter', async () => {
  const admin = { id: alice, wsId: 1, role: 'admin' };
  assert.equal((await todoRows(admin, week, 'UTC', both())).length - 1, 4);
  assert.deepEqual(texts(await todoRows(admin, { ...week, users: [bob] }, 'UTC', both())), ['Bob task']);
});

test('a project/client filter that excludes "without" drops to-dos without a project', async () => {
  const admin = { id: alice, wsId: 1, role: 'admin' };
  assert.deepEqual(texts(await todoRows(admin, { ...week, projects: [kemenkeu] }, 'UTC', [onKemenkeu()])), ['Planned this week', 'Bob task']);
  assert.deepEqual(texts(await todoRows(admin, { ...week, projects: [0] }, 'UTC', [])), ['No project']);
  assert.deepEqual(texts(await todoRows(admin, { ...week, clients: [0] }, 'UTC', [{ projectId: kominfo, projects: [{ id: kominfo }] }])), ['Open since last week', 'No project']);
});

test('xlsx: valid zip with one sheet per tab, numbers as numbers, text escaped', () => {
  const buf = createXlsx([
    { name: 'Detailed report', rows: [['A', 'B'], ['<x & "y">', 1.5]] },
    { name: 'To-do', rows: [['T'], ['=SUM(A1)']] },
  ]);
  // Walk local file headers and inflate each part.
  const parts = {};
  for (let i = 0; buf.readUInt32LE(i) === 0x04034b50;) {
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const name = buf.subarray(i + 30, i + 30 + nameLen).toString();
    parts[name] = zlib.inflateRawSync(buf.subarray(i + 30 + nameLen, i + 30 + nameLen + size)).toString();
    i += 30 + nameLen + size;
  }
  assert.match(parts['xl/workbook.xml'], /name="Detailed report".*name="To-do"/);
  assert.match(parts['xl/worksheets/sheet1.xml'], /&lt;x &amp; &quot;y&quot;&gt;/);
  assert.match(parts['xl/worksheets/sheet1.xml'], /<c r="B2"><v>1.5<\/v><\/c>/);
  assert.match(parts['xl/worksheets/sheet2.xml'], /t="inlineStr"><is><t xml:space="preserve">=SUM\(A1\)/);
});

test('sheet names are cleaned, trimmed to 31 and unique', () => {
  assert.deepEqual(sheetNames(['a/b', 'A/B', 'x'.repeat(40)]), ['a b', 'A B 2', 'x'.repeat(31)]);
});
