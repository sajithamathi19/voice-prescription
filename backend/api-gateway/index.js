require('dotenv').config();
const { Pool } = require('pg');
const { createApp } = require('./app');

const isProd = process.env.NODE_ENV === 'production';

function required(name, devDefault) {
  const v = process.env[name];
  if (v) return v;
  if (isProd) throw new Error(`${name} must be set in production`);
  return devDefault;
}

// DATABASE_URL (Neon) wins; otherwise the docker-compose defaults.
const db = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true }, max: 5 })
  : new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME || 'scriptmd',
    user: process.env.DB_USER || 'scriptmd_user',
    password: required('DB_PASSWORD', 'scriptmd123'),
    max: 5,
  });

const app = createApp({
  db,
  config: {
    jwtSecret: required('JWT_SECRET', 'dev-only-jwt-secret'),
    doctorAccessCode: required('DOCTOR_ACCESS_CODE', 'SCRIPTMD-DEV'),
    internalToken: required('INTERNAL_SERVICE_TOKEN', ''),
    nlpUrl: process.env.NLP_SERVICE_URL || 'http://nlp-service:8000',
    prescriptionUrl: process.env.PRESCRIPTION_SERVICE_URL || 'http://prescription-service:8080',
    allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  },
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('API Gateway running on port ' + PORT));
