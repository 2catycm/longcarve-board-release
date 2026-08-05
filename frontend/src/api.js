const json = (r) => {
  if (!r.ok) return r.text().then((t) => Promise.reject(new Error(`${r.status}: ${t}`)))
  return r.status === 204 ? null : r.json()
}

const post = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(json)

export const api = {
  listIssues: (params = {}) => {
    const q = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''),
    )
    return fetch(`/api/issues?${q}`).then(json)
  },
  getIssue: (id) => fetch(`/api/issues/${id}`).then(json),
  rawIssue: (id) => fetch(`/api/issues/${id}/raw`).then(json),
  createIssue: (body) =>
    fetch('/api/issues', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(json),
  patchIssue: (id, body) =>
    fetch(`/api/issues/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(json),
  toggleIssue: (id) => fetch(`/api/issues/${id}/toggle`, { method: 'POST' }).then(json),
  deleteIssue: (id) => fetch(`/api/issues/${id}`, { method: 'DELETE' }).then(json),
  addDependency: (id, dependsOnId) =>
    fetch(`/api/issues/${id}/dependencies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ depends_on_id: dependsOnId }),
    }).then(json),
  removeDependency: (id, dependsOnId) =>
    fetch(`/api/issues/${id}/dependencies/${dependsOnId}`, { method: 'DELETE' }).then(json),
  linkCommit: (id, sha, message = '') =>
    fetch(`/api/issues/${id}/commits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha, message }),
    }).then(json),
  unlinkCommit: (id, sha) =>
    fetch(`/api/issues/${id}/commits/${encodeURIComponent(sha)}`, { method: 'DELETE' }).then(json),
  board: () => fetch('/api/board').then(json),
  groups: () => fetch('/api/groups').then(json),
  next: (params = {}) => {
    const q = new URLSearchParams(params)
    return fetch(`/api/next?${q}`).then(json)
  },
  stats: () => fetch('/api/stats').then(json),
  focus: () => fetch('/api/focus').then(json),
  focusStart: (body) => post('/api/focus/start', body),
  focusBreak: (minutes = 5) => post('/api/focus/break', { minutes }),
  focusStop: () => post('/api/focus/stop', {}),
  focusNote: (text, kind = 'progress') => post('/api/focus/note', { text, kind }),
}
