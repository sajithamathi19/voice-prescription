// ScriptMD API gateway: the only public backend. It owns auth, access rules and the audit log,
// and calls the NLP service and the prescription service with a shared internal token.

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

function createApp({ db, fetchImpl = fetch, config }) {
  const {
    jwtSecret,
    doctorAccessCode,
    internalToken = '',
    nlpUrl,
    prescriptionUrl,
    allowedOrigins = [],
    nlpTimeoutMs = 30000,
  } = config;
  if (!jwtSecret) throw new Error('JWT_SECRET is required');

  const app = express();
  app.set('trust proxy', 1); // Render and Vercel sit behind a proxy; needed for per-IP rate limits
  app.use(helmet());
  app.use(cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return cb(null, true);
      return cb(null, false);
    },
  }));
  app.use(express.json({ limit: '100kb' }));

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_AUDIO_BYTES, files: 1 } });
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { message: 'Too many login attempts. Try again in 15 minutes.' },
  });
  const aiLimiter = rateLimit({
    windowMs: 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
    keyGenerator: (req) => (req.user ? 'u' + req.user.userId : ipKeyGenerator(req.ip)),
    message: { message: 'Too many AI requests. Wait a minute and try again.' },
  });

  const internalHeaders = (extra = {}) => ({ ...extra, ...(internalToken ? { 'X-Internal-Token': internalToken } : {}) });

  async function callService(url, options = {}, timeoutMs = 15000) {
    const res = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    const type = res.headers.get('content-type') || '';
    const body = type.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, body };
  }

  async function audit(req, action, patientId, detail) {
    try {
      await db.query(
        'INSERT INTO audit_log (actor_role, actor_id, action, patient_id, detail) VALUES ($1, $2, $3, $4, $5)',
        [req.user.role, req.user.userId, action, patientId ?? null, detail ?? null],
      );
    } catch (err) {
      console.error('audit_log write failed', err.message); // never block the request on the audit table
    }
  }

  const authenticate = (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ message: 'No token provided' });
    try {
      req.user = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
      return next();
    } catch {
      return res.status(401).json({ message: 'Invalid or expired token' });
    }
  };
  const doctorOnly = (req, res, next) =>
    req.user.role === 'doctor' ? next() : res.status(403).json({ message: 'Doctors only' });

  // A patient may only read their own records. Doctors in the clinic may read any patient.
  const selfOrDoctor = (param) => (req, res, next) => {
    const id = Number.parseInt(req.params[param], 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: 'Invalid patient id' });
    req.patientId = id;
    if (req.user.role === 'doctor' || (req.user.role === 'patient' && req.user.userId === id)) return next();
    return res.status(403).json({ message: 'Access denied' });
  };

  // ── Health ──
  app.get('/', (req, res) => res.json({ message: 'ScriptMD API Gateway running!' }));
  app.get('/health', async (req, res) => {
    try {
      await db.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'db_unreachable' });
    }
  });

  // ── Auth ──
  app.get('/auth/verify', authenticate, (req, res) => {
    res.json({ valid: true, role: req.user.role, name: req.user.name, userId: req.user.userId });
  });

  app.post('/auth/register', loginLimiter, async (req, res) => {
    const { name, email, password, role, accessCode } = req.body || {};
    if (!name || !EMAIL_RE.test(email || '') || !password || password.length < 8) {
      return res.status(400).json({ message: 'Name, a valid email and a password of at least 8 characters are required' });
    }
    if (role !== 'doctor' && role !== 'patient') return res.status(400).json({ message: 'Invalid role' });
    if (role === 'doctor') {
      const code = String(accessCode || '');
      const ok = doctorAccessCode && code.length === doctorAccessCode.length
        && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(doctorAccessCode));
      if (!ok) return res.status(403).json({ message: 'Invalid doctor access code!' });
    }
    const normalized = email.trim().toLowerCase();
    const taken = await db.query(
      'SELECT 1 FROM doctors WHERE email = $1 UNION ALL SELECT 1 FROM patients WHERE email = $1', [normalized]);
    if (taken.rows.length > 0) return res.status(400).json({ message: 'Email already registered!' });
    const hash = await bcrypt.hash(password, 12);
    const table = role === 'doctor' ? 'doctors' : 'patients';
    await db.query(`INSERT INTO ${table} (name, email, password_hash) VALUES ($1, $2, $3)`, [name.trim(), normalized, hash]);
    return res.json({ message: 'Registered successfully!' });
  });

  app.post('/auth/login', loginLimiter, async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ message: 'Email and password are required' });
    const normalized = String(email).trim().toLowerCase();
    let user = null;
    let role = null;
    const d = await db.query('SELECT id, name, password_hash FROM doctors WHERE email = $1', [normalized]);
    if (d.rows.length) { [user] = d.rows; role = 'doctor'; } else {
      const p = await db.query('SELECT id, name, password_hash FROM patients WHERE email = $1', [normalized]);
      if (p.rows.length) { [user] = p.rows; role = 'patient'; }
    }
    // One message for both cases so the endpoint can't be used to discover registered emails
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ message: 'Wrong email or password' });
    }
    const token = jwt.sign({ userId: user.id, name: user.name, role }, jwtSecret, { expiresIn: '12h', algorithm: 'HS256' });
    return res.json({ token, role, name: user.name, userId: user.id });
  });

  app.post('/auth/change-password', authenticate, async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!newPassword || newPassword.length < 8) return res.status(400).json({ message: 'Password must be at least 8 characters' });
    const table = req.user.role === 'doctor' ? 'doctors' : 'patients';
    const r = await db.query(`SELECT password_hash FROM ${table} WHERE id = $1`, [req.user.userId]);
    if (!r.rows.length || !(await bcrypt.compare(currentPassword || '', r.rows[0].password_hash))) {
      return res.status(401).json({ message: 'Current password is wrong' });
    }
    await db.query(`UPDATE ${table} SET password_hash = $1 WHERE id = $2`, [await bcrypt.hash(newPassword, 12), req.user.userId]);
    return res.json({ message: 'Password updated!' });
  });

  // ── Patients ──
  app.post('/patients', authenticate, doctorOnly, async (req, res) => {
    const { name, email, age, gender, blood_type, phone } = req.body || {};
    if (!name || !EMAIL_RE.test(email || '')) return res.status(400).json({ message: 'Name and a valid email are required' });
    const normalized = email.trim().toLowerCase();
    const taken = await db.query(
      'SELECT 1 FROM doctors WHERE email = $1 UNION ALL SELECT 1 FROM patients WHERE email = $1', [normalized]);
    if (taken.rows.length) return res.status(400).json({ message: 'Email already registered!' });
    const tempPassword = 'Smd-' + crypto.randomBytes(6).toString('base64url');
    const result = await db.query(
      `INSERT INTO patients (name, email, password_hash, age, gender, blood_type, phone, created_by_doctor_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, name, email`,
      [name.trim(), normalized, await bcrypt.hash(tempPassword, 12), age ? Number(age) : null, gender || null,
        blood_type || null, phone || null, req.user.userId],
    );
    await audit(req, 'patient.create', result.rows[0].id);
    return res.json({ message: 'Patient added successfully!', patient: result.rows[0], tempPassword });
  });

  app.get('/patients/search', authenticate, doctorOnly, async (req, res) => {
    const name = String(req.query.name || '').trim();
    if (!name) return res.status(400).json({ message: 'Name is required' });
    const escaped = name.replace(/[\\%_]/g, (c) => '\\' + c);
    const result = await db.query(
      'SELECT id, name, email, age, gender, blood_type, phone FROM patients WHERE name ILIKE $1 ORDER BY name LIMIT 10',
      ['%' + escaped + '%'],
    );
    return res.json(result.rows);
  });

  app.get('/patients/:id', authenticate, selfOrDoctor('id'), async (req, res) => {
    const result = await db.query(
      'SELECT id, name, email, age, gender, blood_type, phone FROM patients WHERE id = $1', [req.patientId]);
    if (!result.rows.length) return res.status(404).json({ message: 'Patient not found' });
    return res.json(result.rows[0]);
  });

  app.get('/patients/:id/prescriptions', authenticate, selfOrDoctor('id'), async (req, res) => {
    const r = await callService(`${prescriptionUrl}/api/prescriptions/patient/${req.patientId}`, { headers: internalHeaders() });
    return res.status(r.status).json(r.body);
  });

  app.post('/patients/:id/vitals', authenticate, doctorOnly, selfOrDoctor('id'), async (req, res) => {
    const { blood_pressure, temperature, heart_rate, weight, height, notes } = req.body || {};
    const exists = await db.query('SELECT 1 FROM patients WHERE id = $1', [req.patientId]);
    if (!exists.rows.length) return res.status(404).json({ message: 'Patient not found' });
    const result = await db.query(
      `INSERT INTO vitals (patient_id, doctor_id, blood_pressure, temperature, heart_rate, weight, height, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [req.patientId, req.user.userId, blood_pressure || null, temperature || null, heart_rate || null,
        weight || null, height || null, notes || null],
    );
    await audit(req, 'vitals.create', req.patientId);
    return res.json(result.rows[0]);
  });

  app.get('/patients/:id/vitals', authenticate, selfOrDoctor('id'), async (req, res) => {
    const result = await db.query(
      'SELECT * FROM vitals WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 10', [req.patientId]);
    return res.json(result.rows);
  });

  // ── Messages ──
  app.post('/messages', authenticate, doctorOnly, async (req, res) => {
    const patientId = Number.parseInt(req.body?.patientId, 10);
    const message = String(req.body?.message || '').trim();
    if (!Number.isInteger(patientId) || !message) return res.status(400).json({ message: 'patientId and message are required' });
    if (message.length > 2000) return res.status(400).json({ message: 'Message is too long' });
    const result = await db.query(
      'INSERT INTO messages (from_doctor_id, to_patient_id, message) VALUES ($1, $2, $3) RETURNING *',
      [req.user.userId, patientId, message],
    );
    await audit(req, 'message.send', patientId);
    return res.json(result.rows[0]);
  });

  app.get('/messages/:patientId', authenticate, selfOrDoctor('patientId'), async (req, res) => {
    const result = await db.query(
      `SELECT m.*, d.name AS doctor_name FROM messages m
       JOIN doctors d ON m.from_doctor_id = d.id
       WHERE m.to_patient_id = $1 ORDER BY m.created_at DESC LIMIT 50`,
      [req.patientId],
    );
    return res.json(result.rows);
  });

  // ── AI: voice to text, then text to a prescription draft ──
  app.post('/transcribe', authenticate, doctorOnly, aiLimiter, upload.single('audio'), async (req, res) => {
    if (!req.file || !req.file.buffer.length) return res.status(400).json({ message: 'No audio received' });
    const form = new FormData();
    const type = req.file.mimetype || 'audio/webm';
    form.append('audio', new Blob([req.file.buffer], { type }), req.file.originalname || 'dictation.webm');
    try {
      const r = await callService(`${nlpUrl}/transcribe`, { method: 'POST', headers: internalHeaders(), body: form }, nlpTimeoutMs);
      if (r.status !== 200) return res.status(502).json({ message: r.body?.detail || 'Transcription failed' });
      const { text, no_speech, low_confidence, corrections = [], latency_ms } = r.body;
      return res.json({ text, no_speech, low_confidence, corrections, latency_ms });
    } catch (err) {
      const timeout = err.name === 'TimeoutError' || err.name === 'AbortError';
      return res.status(timeout ? 504 : 502).json({ message: timeout ? 'Transcription timed out' : 'Speech service unreachable' });
    }
  });

  app.post('/extract', authenticate, doctorOnly, aiLimiter, async (req, res) => {
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ message: 'Text is required' });
    try {
      const r = await callService(`${nlpUrl}/extract`, {
        method: 'POST', headers: internalHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ text }),
      }, nlpTimeoutMs);
      if (r.status !== 200) return res.status(r.status === 413 ? 413 : 502).json({ message: r.body?.detail || 'Extraction failed' });
      return res.json(r.body);
    } catch (err) {
      const timeout = err.name === 'TimeoutError' || err.name === 'AbortError';
      return res.status(timeout ? 504 : 502).json({ message: timeout ? 'NLP service timeout' : 'NLP service unreachable' });
    }
  });

  // ── Prescriptions ──
  app.post('/prescription', authenticate, doctorOnly, async (req, res) => {
    const b = req.body || {};
    const patientId = Number.parseInt(b.patientId, 10);
    if (!Number.isInteger(patientId)) return res.status(400).json({ message: 'Select a patient first' });
    if (!String(b.medicine || '').trim()) return res.status(400).json({ message: 'At least one medicine is required' });
    if (b.confirmed !== true) return res.status(400).json({ message: 'The doctor must review and confirm the draft' });
    const patient = await db.query('SELECT id, name FROM patients WHERE id = $1', [patientId]);
    if (!patient.rows.length) return res.status(404).json({ message: 'Patient not found' });
    const payload = {
      patientId,
      patientName: patient.rows[0].name, // from the database, never trusted from the client
      doctorId: req.user.userId,
      doctorName: req.user.name,
      symptoms: b.symptoms, medicine: b.medicine, dosage: b.dosage, duration: b.duration, frequency: b.frequency,
      diagnosis: b.diagnosis, allergies: b.allergies, doctorNotes: b.doctorNotes, followUp: b.followUp,
      medicinesJson: b.medicines ? JSON.stringify(b.medicines) : null,
      originalText: b.originalText,
    };
    try {
      const r = await callService(`${prescriptionUrl}/api/prescriptions`, {
        method: 'POST', headers: internalHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload),
      });
      if (r.status !== 200) return res.status(r.status === 400 ? 400 : 502).json({ message: r.body?.message || 'Save failed' });
      await audit(req, 'prescription.create', patientId, `prescription ${r.body.id}`);
      return res.json(r.body);
    } catch {
      return res.status(502).json({ message: 'Prescription service unreachable' });
    }
  });

  // The doctor's own recent prescriptions (previously this returned every prescription to any user)
  app.get('/history', authenticate, doctorOnly, async (req, res) => {
    try {
      const r = await callService(`${prescriptionUrl}/api/prescriptions/doctor/${req.user.userId}?limit=20`, { headers: internalHeaders() });
      return res.status(r.status).json(r.body);
    } catch {
      return res.status(502).json({ message: 'Could not fetch history' });
    }
  });

  app.get('/prescriptions/:id/pdf', authenticate, async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ message: 'Invalid id' });
    try {
      const meta = await callService(`${prescriptionUrl}/api/prescriptions/${id}`, { headers: internalHeaders() });
      if (meta.status !== 200) return res.status(404).json({ message: 'Prescription not found' });
      if (req.user.role === 'patient' && meta.body.patientId !== req.user.userId) return res.status(403).json({ message: 'Access denied' });
      const pdf = await fetchImpl(`${prescriptionUrl}/api/prescriptions/${id}/pdf`, {
        headers: internalHeaders(), signal: AbortSignal.timeout(15000),
      });
      if (!pdf.ok) return res.status(502).json({ message: 'Could not build the PDF' });
      await audit(req, 'prescription.pdf', meta.body.patientId, `prescription ${id}`);
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `attachment; filename="prescription-${id}.pdf"`);
      return res.send(Buffer.from(await pdf.arrayBuffer()));
    } catch {
      return res.status(502).json({ message: 'Prescription service unreachable' });
    }
  });

  // ── Analytics (doctors only) ──
  app.get('/analytics', authenticate, doctorOnly, async (req, res) => {
    const [overTime, topMedicines, topSymptoms, doctors] = await Promise.all([
      db.query(`SELECT DATE_TRUNC('month', created_at)::date AS date, COUNT(*)::int AS count
                FROM prescriptions GROUP BY 1 ORDER BY 1`),
      db.query(`SELECT medicine, COUNT(*)::int AS count FROM prescriptions
                WHERE medicine <> '' GROUP BY medicine ORDER BY count DESC LIMIT 10`),
      db.query(`SELECT symptoms, COUNT(*)::int AS count FROM prescriptions
                WHERE symptoms IS NOT NULL AND symptoms <> '' GROUP BY symptoms ORDER BY count DESC LIMIT 8`),
      db.query(`SELECT COALESCE(p.doctor_name, d.name) AS doctor_name, COUNT(*)::int AS total_prescriptions,
                       COUNT(DISTINCT p.patient_id)::int AS unique_patients
                FROM prescriptions p LEFT JOIN doctors d ON d.id = p.doctor_id
                GROUP BY 1 ORDER BY total_prescriptions DESC LIMIT 10`),
    ]);
    return res.json({
      prescriptionsOverTime: overTime.rows, topMedicines: topMedicines.rows,
      topSymptoms: topSymptoms.rows, doctorPerformance: doctors.rows,
    });
  });

  // ── Errors ──
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof multer.MulterError) {
      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ message: 'Audio upload rejected: ' + err.code });
    }
    console.error(err);
    return res.status(500).json({ message: 'Internal error' });
  });

  return app;
}

module.exports = { createApp };
