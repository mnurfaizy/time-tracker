import { useCallback, useEffect, useRef, useState } from 'react';
import { ListTodo, CalendarRange, Play, Trash2, ChevronDown, ChevronRight, X } from 'lucide-react';
import { api } from '../api.js';
import { useData } from '../store.jsx';
import { ProjectPicker } from './pickers.jsx';
import { Checkbox, Popover, useToggle } from './ui.jsx';
import { fmtDate } from '../utils/time.js';

const COLLAPSE_KEY = 'tt.todo.collapsed';

/** "2026-12-12" -> local midnight ms */
const dayMs = (d) => {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day).getTime();
};

function rangeText(t) {
  if (!t.startDay && !t.endDay) return null;
  if (t.startDay && t.endDay) return t.startDay === t.endDay ? fmtDate(dayMs(t.startDay)) : `${fmtDate(dayMs(t.startDay))} – ${fmtDate(dayMs(t.endDay))}`;
  return t.startDay ? `From ${fmtDate(dayMs(t.startDay))}` : `Until ${fmtDate(dayMs(t.endDay))}`;
}

/**
 * Personal to-do board on the Tracker page: type and press Enter. Project and planned dates are
 * optional; they decide which report exports (Excel "To-do" sheet) a to-do shows up in.
 */
export function TodoBoard({ onStartTimer }) {
  const { toast } = useData();
  const [todos, setTodos] = useState([]);
  const [text, setText] = useState('');
  const [showDone, setShowDone] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSE_KEY) === '1');

  const load = useCallback(async () => {
    try {
      setTodos((await api.get('/todos')).todos);
    } catch (err) {
      toast(err.message);
    }
  }, [toast]);
  useEffect(() => {
    load();
  }, [load]);

  const toggleCollapsed = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSE_KEY, c ? '0' : '1');
      } catch {
        // ignore
      }
      return !c;
    });

  const add = async (e) => {
    e.preventDefault();
    const value = text.trim();
    if (!value) return;
    setText('');
    try {
      const { todo } = await api.post('/todos', { text: value });
      setTodos((list) => [todo, ...list]);
    } catch (err) {
      setText(value);
      toast(err.message);
    }
  };

  const update = async (t, patch) => {
    setTodos((list) => list.map((x) => (x.id === t.id ? { ...x, ...patch } : x)));
    try {
      const { todo } = await api.put(`/todos/${t.id}`, patch);
      setTodos((list) => list.map((x) => (x.id === t.id ? todo : x)));
    } catch (err) {
      setTodos((list) => list.map((x) => (x.id === t.id ? t : x)));
      toast(err.message);
    }
  };

  const remove = async (t) => {
    setTodos((list) => list.filter((x) => x.id !== t.id));
    try {
      await api.del(`/todos/${t.id}`);
    } catch (err) {
      setTodos((list) => [...list, t]);
      toast(err.message);
    }
  };

  const open = todos.filter((t) => !t.done);
  const done = todos.filter((t) => t.done);

  return (
    <section className="todo-board">
      <div className="todo-head">
        <button type="button" className="todo-title" onClick={toggleCollapsed} aria-expanded={!collapsed}>
          {collapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
          <ListTodo size={16} />
          To-do
          {open.length > 0 && <span className="badge badge-neutral">{open.length}</span>}
        </button>
        {!collapsed && <span className="todo-hint">Included as a separate sheet in Excel exports from Reports</span>}
      </div>
      {!collapsed && (
        <>
          <form className="todo-add" onSubmit={add}>
            <input
              className="input"
              placeholder="Add a to-do and press Enter"
              value={text}
              maxLength={500}
              onChange={(e) => setText(e.target.value)}
            />
          </form>
          {open.length === 0 && <div className="todo-empty">Nothing planned yet. Write down what this day or week is about.</div>}
          <ul className="todo-list">
            {open.map((t) => <TodoItem key={t.id} todo={t} onUpdate={update} onRemove={remove} onStartTimer={onStartTimer} />)}
          </ul>
          {done.length > 0 && (
            <>
              <button type="button" className="todo-done-toggle" onClick={() => setShowDone((v) => !v)}>
                {showDone ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                Completed ({done.length})
              </button>
              {showDone && (
                <ul className="todo-list done">
                  {done.map((t) => <TodoItem key={t.id} todo={t} onUpdate={update} onRemove={remove} />)}
                </ul>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

function TodoItem({ todo, onUpdate, onRemove, onStartTimer }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(todo.text);
  const range = rangeText(todo);

  const commit = () => {
    setEditing(false);
    const value = draft.trim();
    if (value && value !== todo.text) onUpdate(todo, { text: value });
    else setDraft(todo.text);
  };

  return (
    <li className={`todo-item ${todo.done ? 'is-done' : ''}`}>
      <Checkbox checked={todo.done} onChange={(v) => onUpdate(todo, { done: v })} />
      <div className="todo-main">
        {editing ? (
          <input
            className="input todo-edit"
            autoFocus
            value={draft}
            maxLength={500}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') {
                setDraft(todo.text);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button type="button" className="todo-text" title="Click to edit" onClick={() => { setDraft(todo.text); setEditing(true); }}>
            {todo.text}
          </button>
        )}
        <div className="todo-meta">
          <span title={new Date(todo.createdAt).toLocaleString()}>Added {fmtDate(todo.createdAt)}</span>
          {range && <span className="todo-range">· {range}</span>}
        </div>
      </div>
      <ProjectPicker
        className="todo-project"
        projectIds={todo.projectIds}
        onChange={({ projectIds }) => onUpdate(todo, { projectIds })}
      />
      <DateRangeButton todo={todo} onChange={(patch) => onUpdate(todo, patch)} />
      {onStartTimer && !todo.done && (
        <button type="button" className="icon-btn" title="Start timer for this to-do" onClick={() => onStartTimer(todo)}>
          <Play size={16} />
        </button>
      )}
      <button type="button" className="icon-btn todo-delete" title="Delete" onClick={() => onRemove(todo)}>
        <Trash2 size={16} />
      </button>
    </li>
  );
}

/** Optional planned range; without one the to-do counts from the day it was added until it is done. */
function DateRangeButton({ todo, onChange }) {
  const ref = useRef(null);
  const [open, , toggle, close] = useToggle();
  const [start, setStart] = useState(todo.startDay ?? '');
  const [end, setEnd] = useState(todo.endDay ?? '');
  const has = !!(todo.startDay || todo.endDay);

  const openIt = () => {
    setStart(todo.startDay ?? '');
    setEnd(todo.endDay ?? '');
    toggle();
  };
  const save = () => {
    close();
    const s = start || null;
    const e = end || null;
    if (s !== (todo.startDay ?? null) || e !== (todo.endDay ?? null)) onChange({ startDay: s, endDay: e && s && e < s ? s : e });
  };

  return (
    <>
      <button ref={ref} type="button" className={`icon-btn ${has ? 'on' : ''}`} title="Planned dates (optional)" onClick={openIt}>
        <CalendarRange size={16} />
      </button>
      <Popover anchorRef={ref} open={open} onClose={save} align="right" className="todo-range-pop">
        <div className="todo-range-title">Planned dates <span>(optional)</span></div>
        <label>
          From
          <input type="date" className="input" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label>
          To
          <input type="date" className="input" value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} />
        </label>
        <div className="todo-range-actions">
          {(start || end) && (
            <button type="button" className="btn btn-outline btn-sm" onClick={() => { setStart(''); setEnd(''); }}>
              <X size={14} /> Clear
            </button>
          )}
          <button type="button" className="btn btn-primary btn-sm" onClick={save}>Done</button>
        </div>
      </Popover>
    </>
  );
}
