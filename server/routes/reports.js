import { Router } from 'express';
import { q, getSettings } from '../db.js';
import { requireAuth } from '../auth.js';
import { bad, idList, str } from '../util.js';
import { ENTRY_SELECT, mapEntry } from '../lib/entries.js';
import { toCsv } from '../lib/csv.js';
import { createXlsx } from '../lib/xlsx.js';
import { mapTodo } from './todos.js';
import { dayKey, dayKeysInRange, clockTime, formatDuration, hoursDecimal, validTimeZone } from '../../shared/time.js';
import { summarize, weekly, entryDuration, entryAmount, entryRate, totals, groupLabel, GROUP_OPTIONS } from '../../shared/report.js';

const r = Router();
r.use(requireAuth);

function readFilters(query) {
  const start = Number(query.start);
  const end = Number(query.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw bad('Please choose a valid date range');
  return {
    start,
    end,
    users: idList(query.users),
    clients: idList(query.clients),
    projects: idList(query.projects),
    tags: idList(query.tags),
    billable: query.billable === '1' || query.billable === '0' ? Number(query.billable) : null,
    description: str(query.description, 200),
  };
}

/**
 * Finished entries matching the filters. Members are limited to their own time, except for the
 * team Dashboard when the workspace allows it (`teamView`).
 */
export async function reportEntries(user, f, { teamView = false } = {}) {
  const where = ['e.workspace_id = ?', 'e.end_at IS NOT NULL', 'e.start_at >= ?', 'e.start_at < ?'];
  const params = [user.wsId, f.start, f.end];
  const marks = (list) => list.map(() => '?').join(',');

  const seesTeam = user.role === 'admin' || (teamView && (await getSettings(user.wsId)).membersSeeTeamDashboard);
  if (!seesTeam) {
    where.push('e.user_id = ?');
    params.push(user.id);
  } else if (f.users) {
    where.push(f.users.length ? `e.user_id IN (${marks(f.users)})` : '0');
    params.push(...f.users);
  }

  // id 0 in a filter list means "without client / project / tag".
  const inOrNull = (col, ids) => {
    const real = ids.filter(Boolean);
    const parts = [];
    if (real.length) {
      parts.push(`${col} IN (${marks(real)})`);
      params.push(...real);
    }
    if (ids.includes(0)) parts.push(`${col} IS NULL`);
    where.push(parts.length ? `(${parts.join(' OR ')})` : '0');
  };
  if (f.clients) inOrNull('c.id', f.clients);
  if (f.projects) {
    // Match any linked project; e.project_id covers rows written before the upgrade.
    const real = f.projects.filter(Boolean);
    const parts = [];
    if (real.length) {
      parts.push(`(EXISTS (SELECT 1 FROM entry_projects ep WHERE ep.entry_id = e.id AND ep.project_id IN (${marks(real)}))
        OR e.project_id IN (${marks(real)}))`);
      params.push(...real, ...real);
    }
    if (f.projects.includes(0)) parts.push('(NOT EXISTS (SELECT 1 FROM entry_projects ep WHERE ep.entry_id = e.id) AND e.project_id IS NULL)');
    where.push(parts.length ? `(${parts.join(' OR ')})` : '0');
  }
  if (f.tags) {
    const real = f.tags.filter(Boolean);
    const parts = [];
    if (real.length) {
      parts.push(`EXISTS (SELECT 1 FROM entry_tags et WHERE et.entry_id = e.id AND et.tag_id IN (${marks(real)}))`);
      params.push(...real);
    }
    if (f.tags.includes(0)) parts.push('NOT EXISTS (SELECT 1 FROM entry_tags et WHERE et.entry_id = e.id)');
    where.push(parts.length ? `(${parts.join(' OR ')})` : '0');
  }
  if (f.billable != null) {
    where.push('e.billable = ?');
    params.push(f.billable);
  }
  if (f.description) {
    where.push("e.description LIKE ? ESCAPE '\\'");
    params.push(`%${f.description.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }

  return (await q.all(`${ENTRY_SELECT} WHERE ${where.join(' AND ')} ORDER BY e.start_at DESC, e.id DESC`, ...params)).map(mapEntry);
}

r.get('/entries', async (req, res) => {
  res.json({ entries: await reportEntries(req.user, readFilters(req.query), { teamView: req.query.view === 'dashboard' }) });
});

/**
 * "Team right now" on the Dashboard: every active member with their running timer (if any) and their
 * last finished entry. Same visibility as the team Dashboard.
 */
r.get('/team-now', async (req, res) => {
  const seesTeam = req.user.role === 'admin' || (await getSettings(req.ws.id)).membersSeeTeamDashboard;
  if (!seesTeam) return res.json({ members: [] });
  const ws = req.ws.id;
  const [users, running, last] = await Promise.all([
    q.all(
      `SELECT u.id, u.name, u.email FROM workspace_members m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ? AND m.active = 1 AND m.pending = 0 ORDER BY u.name COLLATE NOCASE`,
      ws,
    ),
    q.all(`${ENTRY_SELECT} WHERE e.workspace_id = ? AND e.end_at IS NULL`, ws),
    q.all(
      `${ENTRY_SELECT} WHERE e.id IN (
         SELECT (SELECT t.id FROM time_entries t
                 WHERE t.workspace_id = m.workspace_id AND t.user_id = m.user_id AND t.end_at IS NOT NULL
                 ORDER BY t.end_at DESC, t.id DESC LIMIT 1)
         FROM workspace_members m WHERE m.workspace_id = ? AND m.active = 1 AND m.pending = 0)`,
      ws,
    ),
  ]);
  const runningBy = new Map(running.map((row) => [row.user_id, mapEntry(row)]));
  const lastBy = new Map(last.map((row) => [row.user_id, mapEntry(row)]));
  res.json({
    now: Date.now(),
    members: users.map((u) => ({
      user: { id: u.id, name: u.name, email: u.email },
      running: runningBy.get(u.id) ?? null,
      last: lastBy.get(u.id) ?? null,
    })),
  });
});

const groupParam = (v, fallback) => (GROUP_OPTIONS.some(([k]) => k === v) ? v : fallback);

/** A number cell: written as text in CSV (keeps "1.50"), as a real number in Excel. */
class Num {
  constructor(text) {
    this.text = text;
  }
}
const money = (n) => new Num((Math.round(n * 100) / 100).toFixed(2));
const decimal = (ms) => new Num(hoursDecimal(ms));
const forCsv = (rows) => rows.map((row) => row.map((v) => (v instanceof Num ? v.text : v)));
const forXlsx = (rows) => rows.map((row) => row.map((v) => (v instanceof Num ? Number(v.text) : v)));

/**
 * To-dos that go with a report: the to-do's days overlap the range (planned start, or the day it was
 * written, until planned end, or the day it was done; open ones run on) and it shares a project with
 * the report's time entries. To-dos without a project are kept, unless a project/client filter rules
 * "without" out. Same people as the entries. Sorted by project, so each project's list reads together.
 */
export async function todoRows(user, f, tz, entries) {
  const entryProjects = new Set();
  for (const e of entries) {
    for (const p of e.projects ?? []) entryProjects.add(p.id);
    if (e.projectId != null) entryProjects.add(e.projectId);
  }
  const where = ['t.workspace_id = ?'];
  const params = [user.wsId];
  if (user.role !== 'admin') {
    where.push('t.user_id = ?');
    params.push(user.id);
  } else if (f.users) {
    where.push(f.users.length ? `t.user_id IN (${f.users.map(() => '?').join(',')})` : '0');
    params.push(...f.users);
  }
  const [rows, projects] = await Promise.all([
    q.all(`SELECT t.*, u.name AS user_name FROM todos t JOIN users u ON u.id = t.user_id WHERE ${where.join(' AND ')}`, ...params),
    q.all('SELECT p.id, p.name, p.client_id, c.name AS client_name FROM projects p LEFT JOIN clients c ON c.id = p.client_id WHERE p.workspace_id = ?', user.wsId),
  ]);
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const first = dayKey(f.start, tz);
  const last = dayKey(f.end - 1, tz);

  const list = [];
  for (const row of rows) {
    const t = mapTodo(row);
    const from = t.startDay ?? dayKey(t.createdAt, tz);
    const to = t.endDay ?? (t.doneAt != null ? dayKey(t.doneAt, tz) : null);
    if (from > last || (to != null && to < first)) continue;

    const projs = t.projectIds.map((pid) => projectById.get(pid)).filter(Boolean);
    if (projs.length) {
      if (!projs.some((p) => entryProjects.has(p.id))) continue;
    } else if ((f.projects && !f.projects.includes(0)) || (f.clients && !f.clients.includes(0))) {
      continue;
    }
    const project = projs.map((p) => p.name).join(', ');
    list.push({
      sortKey: [project ? 0 : 1, project.toLowerCase(), t.createdAt],
      cells: [
        project,
        [...new Set(projs.map((p) => p.client_name).filter(Boolean))].join(', '),
        t.text,
        t.done ? 'Done' : 'Open',
        t.startDay ?? '',
        t.endDay ?? '',
        `${dayKey(t.createdAt, tz)} ${clockTime(t.createdAt, tz, '24')}`,
        t.doneAt != null ? `${dayKey(t.doneAt, tz)} ${clockTime(t.doneAt, tz, '24')}` : '',
        row.user_name,
      ],
    });
  }
  list.sort((a, b) => a.sortKey[0] - b.sortKey[0] || a.sortKey[1].localeCompare(b.sortKey[1]) || a.sortKey[2] - b.sortKey[2]);
  return [
    ['Project', 'Client', 'To-do', 'Status', 'Planned From', 'Planned To', 'Added', 'Completed', 'User'],
    ...list.map((x) => x.cells),
  ];
}

// Unlimited export of any date range: CSV (one report) or Excel (the report plus a To-do sheet).
r.get('/export', async (req, res) => {
  const f = readFilters(req.query);
  const tz = validTimeZone(req.query.tz) ? req.query.tz : 'UTC';
  const range = `${dayKey(f.start, tz)}_${dayKey(f.end - 1, tz)}`;
  const send = (filename, type, body) => {
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(body);
  };
  const type = ['detailed', 'summary', 'weekly'].includes(req.query.type) ? req.query.type : 'detailed';
  const settings = await getSettings(req.ws.id);
  const cur = settings.currency;
  const entries = (await reportEntries(req.user, f)).reverse(); // chronological
  const tagNames = new Map((await q.all('SELECT id, name FROM tags WHERE workspace_id = ?', req.ws.id)).map((t) => [t.id, t.name]));
  const ctx = { tz, defaultRate: settings.defaultRate, tagName: (tagId) => tagNames.get(tagId) ?? '' };
  const rows = [];

  if (type === 'detailed') {
    rows.push([
      'Project', 'Client', 'Description', 'Task', 'User', 'Email', 'Tags', 'Billable',
      'Start Date', 'Start Time', 'End Date', 'End Time', 'Duration (h)', 'Duration (decimal)',
      `Billable Rate (${cur})`, `Billable Amount (${cur})`,
    ]);
    for (const e of entries) {
      const dur = entryDuration(e);
      const projNames = [...new Set((e.projects?.length ? e.projects : []).map((p) => p.name).filter(Boolean))].join(', ');
      const clientNames = [...new Set((e.projects?.length ? e.projects : []).map((p) => p.clientName).filter(Boolean))].join(', ');
      rows.push([
        projNames || (e.projectName ?? ''), clientNames || (e.clientName ?? ''), e.description, e.taskName ?? '', e.userName, e.userEmail,
        e.tagIds.map(ctx.tagName).filter(Boolean).join(', '), e.billable ? 'Yes' : 'No',
        dayKey(e.start, tz), clockTime(e.start, tz, '24', true), dayKey(e.end, tz), clockTime(e.end, tz, '24', true),
        formatDuration(dur), decimal(dur),
        money(e.billable ? entryRate(e, ctx.defaultRate) : 0), money(entryAmount(e, ctx.defaultRate)),
      ]);
    }
  } else if (type === 'summary') {
    const g1 = groupParam(req.query.group1, 'project');
    const g2 = req.query.group2 === 'none' ? null : groupParam(req.query.group2, 'description');
    const withClient = g1 === 'project';
    rows.push([groupLabel(g1), ...(withClient ? ['Client'] : []), ...(g2 ? [groupLabel(g2)] : []), 'Time (h)', 'Time (decimal)', `Amount (${cur})`]);
    for (const n of summarize(entries, g1, g2, ctx)) {
      const lead = [n.label, ...(withClient ? [n.sub ?? ''] : [])];
      rows.push([...lead, ...(g2 ? [''] : []), formatDuration(n.duration), decimal(n.duration), money(n.amount)]);
      for (const c of n.children) {
        rows.push([...lead.map(() => ''), c.label, formatDuration(c.duration), decimal(c.duration), money(c.amount)]);
      }
    }
    const t = totals(entries, ctx.defaultRate);
    rows.push(['Total', ...(withClient ? [''] : []), ...(g2 ? [''] : []), formatDuration(t.duration), decimal(t.duration), money(t.amount)]);
  } else {
    const by = groupParam(req.query.group1, 'user');
    const days = dayKeysInRange(f.start, f.end, tz);
    const data = weekly(entries, by, days, ctx);
    rows.push([groupLabel(by), ...days, 'Total']);
    for (const row of data) rows.push([row.label, ...days.map((d) => formatDuration(row.days[d])), formatDuration(row.total)]);
    rows.push([
      'Total',
      ...days.map((d) => formatDuration(data.reduce((s, row) => s + row.days[d], 0))),
      formatDuration(data.reduce((s, row) => s + row.total, 0)),
    ]);
  }

  if (req.query.format === 'xlsx') {
    const label = { detailed: 'Detailed report', summary: 'Summary report', weekly: 'Weekly report' }[type];
    const workbook = createXlsx([
      { name: label, rows: forXlsx(rows) },
      { name: 'To-do', rows: await todoRows(req.user, f, tz, entries) },
    ]);
    return send(`time-report-${type}_${range}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', workbook);
  }
  send(`time-report-${type}_${range}.csv`, 'text/csv; charset=utf-8', toCsv(forCsv(rows)));
});

export default r;
