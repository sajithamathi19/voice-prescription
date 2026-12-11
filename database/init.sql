-- Runs once when the PostgreSQL container (or a fresh Neon database) is created.
-- Every table the API gateway and the prescription service use is defined here.

CREATE TABLE IF NOT EXISTS doctors (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    specialization VARCHAR(255),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS patients (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    age INTEGER,
    gender VARCHAR(50),
    blood_type VARCHAR(10),
    phone VARCHAR(50),
    created_by_doctor_id INTEGER REFERENCES doctors(id),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS prescriptions (
    id SERIAL PRIMARY KEY,
    doctor_id INTEGER REFERENCES doctors(id),
    patient_id INTEGER REFERENCES patients(id),
    patient_name VARCHAR(255),
    doctor_name VARCHAR(255),
    symptoms TEXT,
    medicine TEXT NOT NULL,
    dosage VARCHAR(255),
    duration VARCHAR(255),
    frequency VARCHAR(255),
    diagnosis TEXT,
    allergies TEXT,
    doctor_notes TEXT,
    follow_up TEXT,
    medicines_json TEXT,
    original_text TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vitals (
    id SERIAL PRIMARY KEY,
    patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    doctor_id INTEGER REFERENCES doctors(id),
    blood_pressure VARCHAR(20),
    temperature VARCHAR(20),
    heart_rate VARCHAR(20),
    weight VARCHAR(20),
    height VARCHAR(20),
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS messages (
    id SERIAL PRIMARY KEY,
    from_doctor_id INTEGER NOT NULL REFERENCES doctors(id),
    to_patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    message TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Who did what to which patient record. Written by the API gateway.
CREATE TABLE IF NOT EXISTS audit_log (
    id SERIAL PRIMARY KEY,
    actor_role VARCHAR(20) NOT NULL,
    actor_id INTEGER NOT NULL,
    action VARCHAR(64) NOT NULL,
    patient_id INTEGER,
    detail TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS medicines (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL UNIQUE,
    generic_name VARCHAR(255),
    category VARCHAR(255),
    description TEXT
);

CREATE INDEX IF NOT EXISTS idx_prescriptions_patient ON prescriptions(patient_id);
CREATE INDEX IF NOT EXISTS idx_prescriptions_doctor ON prescriptions(doctor_id);
CREATE INDEX IF NOT EXISTS idx_prescriptions_created ON prescriptions(created_at);
CREATE INDEX IF NOT EXISTS idx_vitals_patient ON vitals(patient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_patient ON messages(to_patient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_patients_name ON patients(name);

INSERT INTO medicines (name, generic_name, category) VALUES
('Tylenol', 'Acetaminophen', 'Pain Relief'),
('Advil', 'Ibuprofen', 'Pain Relief'),
('Amoxil', 'Amoxicillin', 'Antibiotic'),
('Glucophage', 'Metformin', 'Diabetes'),
('Norvasc', 'Amlodipine', 'Blood Pressure')
ON CONFLICT (name) DO NOTHING;
