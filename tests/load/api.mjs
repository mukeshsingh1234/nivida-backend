// k6 script: signed-in users open their pages while the server works through the burst of run.mjs.
import { check, sleep } from 'k6';
import http from 'k6/http';

const users = JSON.parse(open('/data/sessions.json'));
const BASE = __ENV.BASE_URL;

export const options = {
  scenarios: {
    browsing: { executor: 'constant-vus', vus: 20, duration: __ENV.DURATION },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
  },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const params = {
    headers: { Cookie: `nv_session=${users[Math.floor(Math.random() * users.length)]}` },
  };
  const get = (path) => {
    const res = http.get(`${BASE}${path}`, params);
    check(res, { 200: ({ status }) => status === 200 });
    return res;
  };
  get('/me');
  const list = get('/recommendations');
  const first = list.status === 200 ? list.json('items.0.tender_id') : null;
  if (first) get(`/tenders/${first}`);
  sleep(1);
}
