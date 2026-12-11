// Gateway tests: auth, access rules and service wiring. The database and the two
// internal services are faked, so no Postgres or Groq is needed.
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { createApp } = require('../app');

const SECRET = 'test-secret';
const config = {
  jwtSecret: SECRET, doctorAccessCode: 'CODE-123', internalToken: 'internal-xyz',
  nlpUrl: 'http://nlp', prescriptionUrl: 'http://rx', allowedOrigins: ['https://scriptmd.app'],
};
const tokenFor = (role, userId, name = 'Test') => 'Bearer ' + jwt.sign({ role, userId, name }, SECRET);
const DOCTOR = tokenFor('doctor', 1, 'Dr. One');
const PATIENT_5 = tokenFor('patient', 5, 'Pat Five');

let queries;
let calls;
let hash;

function fakeDb(handlers = []) {
  return {
    async query(sql, params) {
      queries.push({ sql, params });
      for (const [re, fn] of handlers) if (re.test(sql)) return fn(params);
      return { rows: [] };
    },
  };
}

function json(status, body) {
  return { status, ok: status < 300, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body, text: async () => JSON.stringify(body) };
}

function fakeFetch(routes) {
  return async (url, opts = {}) => {
    calls.push({ url, opts });
    for (const [prefix, fn] of routes) if (url.startsWith(prefix)) return fn(url, opts);
    throw new Error('unexpected fetch ' + url);
  };
}

function build(handlers, routes = []) {
  return createApp({ db: fakeDb(handlers), fetchImpl: fakeFetch(routes), config });
}

beforeEach(async () => {
  queries = [];
  calls = [];
  hash = hash || (await bcrypt.hash('correct-horse', 4));
});

describe('auth', () => {
  test('protected routes need a token', async () => {
    const app = build();
    for (const path of ['/patients/search?name=a', '/history', '/analytics', '/patients/5/vitals']) {
      assert.equal((await request(app).get(path)).status, 401, path);
    }
  });

  test('a forged token is rejected', async () => {
    const forged = 'Bearer ' + jwt.sign({ role: 'doctor', userId: 1 }, 'other-secret');
    assert.equal((await request(build()).get('/history').set('Authorization', forged)).status, 401);
  });

  test('login gives the same answer for an unknown email and a wrong password', async () => {
    const app = build([[/FROM doctors WHERE email/, () => ({ rows: [{ id: 1, name: 'Dr', password_hash: hash }] })]]);
    const wrong = await request(app).post('/auth/login').send({ email: 'dr@x.com', password: 'nope' });
    const unknown = await request(build()).post('/auth/login').send({ email: 'who@x.com', password: 'nope' });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.body.message, unknown.body.message);
  });

  test('login returns a token that verifies', async () => {
    const app = build([[/FROM doctors WHERE email/, () => ({ rows: [{ id: 9, name: 'Dr Nine', password_hash: hash }] })]]);
    const res = await request(app).post('/auth/login').send({ email: 'DR@X.com ', password: 'correct-horse' });
    assert.equal(res.status, 200);
    assert.equal(jwt.verify(res.body.token, SECRET).userId, 9);
    assert.equal(queries[0].params[0], 'dr@x.com');
  });

  test('doctor registration needs the access code', async () => {
    const res = await request(build()).post('/auth/register')
      .send({ name: 'Dr', email: 'd@x.com', password: 'longenough', role: 'doctor', accessCode: 'WRONG' });
    assert.equal(res.status, 403);
  });

  test('registration rejects short passwords', async () => {
    const res = await request(build()).post('/auth/register')
      .send({ name: 'P', email: 'p@x.com', password: 'short', role: 'patient' });
    assert.equal(res.status, 400);
  });

  test('change password requires the current password', async () => {
    const app = build([[/SELECT password_hash FROM patients/, () => ({ rows: [{ password_hash: hash }] })]]);
    const bad = await request(app).post('/auth/change-password').set('Authorization', PATIENT_5)
      .send({ currentPassword: 'guess', newPassword: 'new-password-1' });
    assert.equal(bad.status, 401);
    const good = await request(app).post('/auth/change-password').set('Authorization', PATIENT_5)
      .send({ currentPassword: 'correct-horse', newPassword: 'new-password-1' });
    assert.equal(good.status, 200);
  });
});

describe('patient data access', () => {
  test('a patient cannot read another patient', async () => {
    const app = build();
    for (const path of ['/patients/6', '/patients/6/vitals', '/patients/6/prescriptions', '/messages/6']) {
      assert.equal((await request(app).get(path).set('Authorization', PATIENT_5)).status, 403, path);
    }
  });

  test('a patient can read their own vitals', async () => {
    const app = build([[/FROM vitals/, () => ({ rows: [{ id: 1 }] })]]);
    const res = await request(app).get('/patients/5/vitals').set('Authorization', PATIENT_5);
    assert.equal(res.status, 200);
    assert.deepEqual(queries[0].params, [5]);
  });

  test('patients cannot use doctor routes', async () => {
    const app = build();
    assert.equal((await request(app).get('/history').set('Authorization', PATIENT_5)).status, 403);
    assert.equal((await request(app).get('/analytics').set('Authorization', PATIENT_5)).status, 403);
    assert.equal((await request(app).post('/extract').set('Authorization', PATIENT_5).send({ text: 'x' })).status, 403);
    assert.equal((await request(app).post('/patients/5/vitals').set('Authorization', PATIENT_5).send({})).status, 403);
  });

  test('history only asks for the logged-in doctor\'s prescriptions', async () => {
    const app = build([], [['http://rx', () => json(200, [])]]);
    await request(app).get('/history').set('Authorization', DOCTOR);
    assert.match(calls[0].url, /\/api\/prescriptions\/doctor\/1\?/);
    assert.equal(calls[0].opts.headers['X-Internal-Token'], 'internal-xyz');
  });

  test('a patient cannot download someone else\'s PDF', async () => {
    const app = build([], [['http://rx/api/prescriptions/3', () => json(200, { id: 3, patientId: 6 })]]);
    assert.equal((await request(app).get('/prescriptions/3/pdf').set('Authorization', PATIENT_5)).status, 403);
  });

  test('search treats % and _ as plain characters', async () => {
    const app = build([[/FROM patients WHERE name ILIKE/, () => ({ rows: [] })]]);
    await request(app).get('/patients/search?name=50%25_').set('Authorization', DOCTOR);
    assert.equal(queries[0].params[0], '%50\\%\\_%');
  });
});

describe('AI routes', () => {
  test('extract forwards to the NLP service with the internal token', async () => {
    const app = build([], [['http://nlp/extract', (u, o) => json(200, { medicine: 'Amoxicillin', echo: JSON.parse(o.body).text })]]);
    const res = await request(app).post('/extract').set('Authorization', DOCTOR).send({ text: ' fever ' });
    assert.equal(res.status, 200);
    assert.equal(res.body.echo, 'fever');
    assert.equal(calls[0].opts.headers['X-Internal-Token'], 'internal-xyz');
  });

  test('extract maps an NLP failure to 502', async () => {
    const app = build([], [['http://nlp', () => json(502, { detail: 'model returned invalid output twice' })]]);
    const res = await request(app).post('/extract').set('Authorization', DOCTOR).send({ text: 'x' });
    assert.equal(res.status, 502);
  });

  test('transcribe sends the audio file and returns the text', async () => {
    const app = build([], [['http://nlp/transcribe', async (u, o) => {
      const file = o.body.get('audio');
      assert.equal(file.size, 4);
      return json(200, { text: 'patient has fever', latency_ms: 500, corrections: [{ heard: 'lo sar tan', corrected: 'losartan' }] });
    }]]);
    const res = await request(app).post('/transcribe').set('Authorization', DOCTOR)
      .attach('audio', Buffer.from('abcd'), { filename: 'd.webm', contentType: 'audio/webm' });
    assert.equal(res.status, 200);
    assert.equal(res.body.text, 'patient has fever');
    assert.equal(res.body.corrections[0].corrected, 'losartan');
  });

  test('transcribe without audio is a 400', async () => {
    assert.equal((await request(build()).post('/transcribe').set('Authorization', DOCTOR)).status, 400);
  });
});

describe('saving a prescription', () => {
  const patientRow = [/SELECT id, name FROM patients WHERE id/, () => ({ rows: [{ id: 5, name: 'Real Name' }] })];

  test('an unconfirmed draft is not saved', async () => {
    const app = build([patientRow]);
    const res = await request(app).post('/prescription').set('Authorization', DOCTOR).send({ patientId: 5, medicine: 'X' });
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  });

  test('names come from the token and the database, not the request', async () => {
    const app = build([patientRow], [['http://rx', () => json(200, { id: 42 })]]);
    const res = await request(app).post('/prescription').set('Authorization', DOCTOR)
      .send({ patientId: 5, patientName: 'Spoofed', doctorName: 'Spoofed', medicine: 'Amoxicillin 500 mg', confirmed: true });
    assert.equal(res.status, 200);
    const sent = JSON.parse(calls[0].opts.body);
    assert.equal(sent.patientName, 'Real Name');
    assert.equal(sent.doctorName, 'Dr. One');
    assert.equal(sent.doctorId, 1);
    assert.ok(queries.some((q) => /INSERT INTO audit_log/.test(q.sql)), 'audit row written');
  });
});

test('CORS only allows the configured frontend', async () => {
  const app = build();
  const ok = await request(app).get('/').set('Origin', 'https://scriptmd.app');
  const bad = await request(app).get('/').set('Origin', 'https://evil.example');
  assert.equal(ok.headers['access-control-allow-origin'], 'https://scriptmd.app');
  assert.equal(bad.headers['access-control-allow-origin'], undefined);
});
