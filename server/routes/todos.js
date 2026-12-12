import { Router } from 'express';
import { q } from '../db.js';
import { requireAuth } from '../auth.js';
import { bad, notFound, reqStr, id, normalizeProjectIds } from '../util.js';

// Each person's own to-do board. Reports read every member's to-dos (see todoRows in reports.js).
const r = Router();
r.use(requireAuth);

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseProjectIds(v) {
  try {
    const arr = JSON.parse(v || '[]');
    return Array.isArray(arr) ? arr.filter((n) => Number.isInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
}

export const mapTodo = (t) => ({
  id: t.id,
  userId: t.user_id,
  text: t.text,
  projectIds: parseProjectIds(t.project_ids),
  startDay: t.start_day ?? null,
  endDay: t.end_day ?? null,
  done: t.done_at != null,
  doneAt: t.done_at ?? null,
  createdAt: t.created_at,
});

/** "YYYY-MM-DD" or null; anything else is a 400. */
function day(v, field) {
  if (v == null || v === '') return null;
  const s = String(v);
  if (!DAY_RE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) throw bad(`Invalid ${field}`);
  return s;
}

/** Keeps only projects of this workspace, so a to-do never points elsewhere. */
async function workspaceProjects(req, ids) {
  if (!ids?.length) return [];
  const rows = await q.all(`SELECT id FROM projects WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')})`, req.ws.id, ...ids);
  const ok = new Set(rows.map((p) => p.id));
  return ids.filter((pid) => ok.has(pid));
}

const getTodo = async (req, todoId) => {
  const t = await q.get('SELECT * FROM todos WHERE id = ? AND workspace_id = ? AND user_id = ?', todoId, req.ws.id, req.user.id);
  if (!t) throw notFound('To-do not found');
  return t;
};

// Open to-dos plus those finished recently (?all=1 for every finished one).
r.get('/', async (req, res) => {
  const since = req.query.all === '1' ? 0 : Date.now() - 14 * 86400000;
  const rows = await q.all(
    `SELECT * FROM todos WHERE workspace_id = ? AND user_id = ? AND (done_at IS NULL OR done_at >= ?)
     ORDER BY done_at IS NOT NULL, created_at DESC, id DESC`,
    req.ws.id, req.user.id, since,
  );
  res.json({ todos: rows.map(mapTodo) });
});

function checkRange(startDay, endDay) {
  if (startDay && endDay && endDay < startDay) throw bad('The end date must be on or after the start date');
}

r.post('/', async (req, res) => {
  const text = reqStr(req.body.text, 'To-do', 500);
  const projectIds = await workspaceProjects(req, normalizeProjectIds(req.body.projectIds));
  const startDay = day(req.body.startDay, 'start date');
  const endDay = day(req.body.endDay, 'end date');
  checkRange(startDay, endDay);
  const now = Date.now();
  const { rows } = await q.run(
    `INSERT INTO todos (workspace_id, user_id, text, project_ids, start_day, end_day, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    req.ws.id, req.user.id, text, JSON.stringify(projectIds), startDay, endDay, now, now,
  );
  res.json({ todo: mapTodo(await getTodo(req, rows[0].id)) });
});

r.put('/:id', async (req, res) => {
  const t = await getTodo(req, id(req.params.id));
  const b = req.body;
  const text = 'text' in b ? reqStr(b.text, 'To-do', 500) : t.text;
  const projectIds = 'projectIds' in b ? JSON.stringify(await workspaceProjects(req, normalizeProjectIds(b.projectIds))) : t.project_ids;
  const startDay = 'startDay' in b ? day(b.startDay, 'start date') : t.start_day;
  const endDay = 'endDay' in b ? day(b.endDay, 'end date') : t.end_day;
  checkRange(startDay, endDay);
  const doneAt = 'done' in b ? (b.done ? t.done_at ?? Date.now() : null) : t.done_at;
  await q.run(
    'UPDATE todos SET text = ?, project_ids = ?, start_day = ?, end_day = ?, done_at = ?, updated_at = ? WHERE id = ?',
    text, projectIds, startDay, endDay, doneAt, Date.now(), t.id,
  );
  res.json({ todo: mapTodo(await getTodo(req, t.id)) });
});

r.delete('/:id', async (req, res) => {
  const t = await getTodo(req, id(req.params.id));
  await q.run('DELETE FROM todos WHERE id = ?', t.id);
  res.json({ ok: true });
});

export default r;
