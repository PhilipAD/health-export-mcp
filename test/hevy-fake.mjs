// A fake Hevy API over real HTTP, for hevy.test.mjs. Shapes follow Hevy's OpenAPI document
// (api.hevyapp.com/docs, snapshot read 2026-12-16): Workout, PaginatedWorkoutEvents (UpdatedWorkout,
// DeletedWorkout), UserInfoResponse. Auth is the `api-key` header; pageSize is at most 10; a page
// past the last answers 404, as Hevy's API does.
import http from 'node:http';

/** A Hevy Workout the way the API returns it (media and routine fields included, to prove they are dropped). */
export function hevyWorkout(id, start, minutes, exercises, extra = {}) {
  const end = new Date(Date.parse(start) + minutes * 60000).toISOString();
  return {
    id, title: `Workout ${id}`, routine_id: 'r-1', description: null,
    start_time: start, end_time: end, updated_at: end, created_at: end,
    media: [{ type: 'image', url: 'https://example.invalid/photo.jpg' }],
    exercises: exercises.map((e, i) => ({
      index: i, title: e.title, notes: null, pinned_notes: e.note ? [{ id: 'n1', content: e.note, created_at: end }] : [],
      exercise_template_id: `T${i}`, superset_id: e.superset ?? null,
      sets: e.sets.map(([type, kg, reps, rpe], j) => ({ index: j, type, weight_kg: kg, reps, distance_meters: null, duration_seconds: null, rpe: rpe ?? null, custom_metric: null })),
    })),
    ...extra,
  };
}

export function startFakeHevy({ key = 'test-hevy-key', workouts = [], events = [], pro = true, behaviour = {} } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), key: req.headers['api-key'] });
    const json = (code, body, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    if (behaviour.next) { const b = behaviour.next.shift(); if (behaviour.next.length === 0) delete behaviour.next; if (b) return b(req, res); }
    if (req.method !== 'GET') return json(405, { error: 'read-only fake' });
    if (req.headers['api-key'] !== key) return json(401, { error: 'Invalid API key' });
    const page = Number(url.searchParams.get('page') ?? 1), size = Number(url.searchParams.get('pageSize') ?? 10);
    if (size > 10) return json(400, { error: 'Invalid page size' });
    const paged = (list, name) => {
      const count = Math.ceil(list.length / size);
      if (page > count) return json(404, { error: 'Page not found' });
      return json(200, { page, page_count: count, [name]: list.slice((page - 1) * size, page * size) });
    };
    if (url.pathname === '/v1/user/info') return json(200, { data: { id: 'u1', username: 'lifter', name: 'A Lifter', url: 'https://hevy.com/user/lifter', weight_unit: 'kg', distance_unit: 'kilometers', is_pro: pro } });
    if (url.pathname === '/v1/workouts/count') return json(200, { workout_count: workouts.length });
    if (url.pathname === '/v1/workouts') return paged(workouts, 'workouts');
    if (url.pathname === '/v1/workouts/events') {
      const since = Date.parse(url.searchParams.get('since') ?? '1970-01-01T00:00:00Z');
      return paged(events.filter((e) => Date.parse(e.at) >= since).map(({ at, ...e }) => e), 'events');
    }
    return json(404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ base: `http://127.0.0.1:${port}`, calls, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) });
  }));
}
