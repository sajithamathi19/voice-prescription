import { useState, useRef, useEffect } from 'react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LineChart, Line, PieChart, Pie, Cell } from 'recharts';
import './App.css';
import Login from './Login';
import { API, downloadPdf, pickAudioMime } from './api';

// A 100 ms window counts as voice above this RMS level; at least MIN_VOICED_MS of voice is needed to send.
const VOICE_RMS = 0.015;
const MIN_VOICED_MS = 500;

function App() {
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [userRole, setUserRole] = useState('');
  const [userName, setUserName] = useState('');
  const [, setUserId] = useState(null);
  const [activeTab, setActiveTab] = useState('dashboard');

  // Doctor states
  const [isRecording, setIsRecording] = useState(false);
  const [transcription, setTranscription] = useState('');
  const [status, setStatus] = useState('Ready');
  const [prescription, setPrescription] = useState({
    symptoms: [], medicines: [], medicine: '', dosage: '', duration: '', frequency: '',
    diagnosis: '', allergies: [], doctor_notes: '', follow_up: '', vitals: {}, warnings: []
  });
  const [patientSearch, setPatientSearch] = useState('');
  const [patientResults, setPatientResults] = useState([]);
  const [selectedPatient, setSelectedPatient] = useState(null);
  const [showAddPatient, setShowAddPatient] = useState(false);
  const [showVitals, setShowVitals] = useState(false);
  const [vitalsForm, setVitalsForm] = useState({ blood_pressure: '', temperature: '', heart_rate: '', weight: '', height: '', notes: '' });
  const [newPatientForm, setNewPatientForm] = useState({ name: '', email: '', age: '', gender: 'Male', blood_type: 'O+', phone: '' });
  const [tempPassword, setTempPassword] = useState('');
  const [analytics, setAnalytics] = useState(null);
  const [showAnalytics, setShowAnalytics] = useState(false);

  // Patient states
  const [patientHistory, setPatientHistory] = useState([]);
  const [patientVitals, setPatientVitals] = useState([]);
  const [patientMessages, setPatientMessages] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const recognitionRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const chunksRef = useRef([]);
  const meterRef = useRef(null);
  const voicedMsRef = useRef(0);
  const [level, setLevel] = useState(0);
  const timerRef = useRef(null);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [isBusy, setIsBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [lastSavedId, setLastSavedId] = useState(null);


  useEffect(() => {
    const token = localStorage.getItem('token');
    if (!token) return;
    fetch(`${API}/auth/verify`, {
      headers: { 'Authorization': 'Bearer ' + token }
    })
      .then(res => res.json())
      .then(data => {
        if (data.valid) {
          setIsLoggedIn(true);
          setUserRole(data.role);
          setUserName(data.name);
          setUserId(data.userId);
          if (data.role === 'patient') loadPatientData(data.userId);
        } else { handleLogout(); }
      })
      .catch(() => handleLogout());
  }, []);

  const loadAnalytics = async () => {
    try {
      const token = localStorage.getItem('token');
      const res = await fetch(`${API}/analytics`, {
        headers: { 'Authorization': 'Bearer ' + token }
      });
      const data = await res.json();
      setAnalytics(data);
      setShowAnalytics(true);
    } catch { console.error('Analytics failed'); }
  };

  const handleLogout = () => {
    localStorage.clear();
    setIsLoggedIn(false); setUserRole(''); setUserName(''); setUserId(null);
  };

  const getAuthHeaders = () => {
    const token = localStorage.getItem('token');
    if (!token) { handleLogout(); return null; }
    return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
  };

  const loadPatientData = async (id) => {
    try {
      setLoadingHistory(true);
      const token = localStorage.getItem('token');
      const headers = { 'Authorization': 'Bearer ' + token };
      const [presRes, vitalsRes, msgRes] = await Promise.all([
        fetch(`${API}/patients/${id}/prescriptions`, { headers }),
        fetch(`${API}/patients/${id}/vitals`, { headers }),
        fetch(`${API}/messages/${id}`, { headers })
      ]);
      const [presData, vitalsData, msgData] = await Promise.all([
        presRes.json(), vitalsRes.json(), msgRes.json()
      ]);
      setPatientHistory(Array.isArray(presData) ? presData : []);
      setPatientVitals(Array.isArray(vitalsData) ? vitalsData : []);
      setPatientMessages(Array.isArray(msgData) ? msgData : []);
    } catch { console.error('Could not load patient data'); }
    finally { setLoadingHistory(false); }
  };

  const searchPatients = async (name) => {
    setPatientSearch(name);
    if (name.length < 2) { setPatientResults([]); return; }
    try {
      const token = localStorage.getItem('token');
      const res = await fetch(`${API}/patients/search?name=${name}`, {
        headers: { 'Authorization': 'Bearer ' + token }
      });
      setPatientResults(await res.json());
    } catch { console.error('Search failed'); }
  };

  const selectPatient = (patient) => {
    setSelectedPatient(patient);
    setPatientSearch(patient.name);
    setPatientResults([]);
  };

  const addNewPatient = async () => {
    try {
      const headers = getAuthHeaders();
      if (!headers) return;
      const res = await fetch(`${API}/patients`, {
        method: 'POST', headers,
        body: JSON.stringify(newPatientForm)
      });
      const data = await res.json();
      if (data.patient) {
        setTempPassword(data.tempPassword);
        setSelectedPatient(data.patient);
        setPatientSearch(data.patient.name);
        setShowAddPatient(false);
        setNewPatientForm({ name: '', email: '', age: '', gender: 'Male', blood_type: 'O+', phone: '' });
        setStatus(`Patient added! Temp password: ${data.tempPassword}`);
      } else { setStatus('Error: ' + data.message); }
    } catch { setStatus('Error adding patient!'); }
  };

  const saveVitals = async () => {
    if (!selectedPatient) { setStatus('Select a patient first!'); return; }
    try {
      const headers = getAuthHeaders();
      if (!headers) return;
      const res = await fetch(`${API}/patients/${selectedPatient.id}/vitals`, {
        method: 'POST', headers,
        body: JSON.stringify(vitalsForm)
      });
      const data = await res.json();
      if (data.id) {
        setStatus('Vitals saved! ✅');
        setShowVitals(false);
        setVitalsForm({ blood_pressure: '', temperature: '', heart_rate: '', weight: '', height: '', notes: '' });
      }
    } catch { setStatus('Error saving vitals!'); }
  };

  const EMPTY_RX = { symptoms: [], medicines: [], medicine: '', dosage: '', duration: '', frequency: '', diagnosis: '', allergies: [], doctor_notes: '', follow_up: '', vitals: {}, warnings: [] };

  // Doctor talks -> audio is recorded in the browser -> Groq Whisper turns it into text.
  // Browsers without MediaRecorder fall back to the built-in Web Speech API.
  const startRecording = async () => {
    const mime = pickAudioMime();
    if (mime === null || !navigator.mediaDevices?.getUserMedia) return startBrowserSpeech();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      chunksRef.current = [];

      // Voice meter: Whisper invents text for silent audio, so a recording with no voice is never sent.
      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      await audioCtx.resume().catch(() => {});
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 2048;
      audioCtx.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      voicedMsRef.current = 0;
      meterRef.current = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
        const rms = Math.sqrt(sum / samples.length);
        if (rms > VOICE_RMS) voicedMsRef.current += 100;
        setLevel(Math.min(1, rms * 8));
      }, 100);

      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      recorder.onstop = () => {
        clearInterval(meterRef.current);
        setLevel(0);
        const meterWorked = audioCtx.state === 'running';
        audioCtx.close();
        stream.getTracks().forEach((t) => t.stop());
        // Only block when the meter really ran; a suspended meter reads zeros even while the doctor speaks.
        if (meterWorked && voicedMsRef.current < MIN_VOICED_MS) {
          setStatus('No speech detected. Check that the right microphone is selected and speak closer to it.');
          return;
        }
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        transcribeAudio(blob);
      };
      recorder.start();
      mediaRecorderRef.current = recorder;
      setIsRecording(true);
      setRecordSeconds(0);
      timerRef.current = setInterval(() => setRecordSeconds((n) => {
        if (n + 1 >= 300) stopRecording(); // 5 minute cap keeps uploads under the size limit
        return n + 1;
      }), 1000);
      setStatus('Listening... speak the prescription, then press Stop 🎤');
    } catch {
      setStatus('Microphone permission was denied. Allow the microphone and try again.');
    }
  };

  const startBrowserSpeech = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) { setStatus('This browser cannot record audio. You can type the dictation instead.'); return; }
    const recognition = new SpeechRecognition();
    recognitionRef.current = recognition;
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.lang = 'en-US';
    recognition.onresult = (event) => {
      let finalTranscript = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) finalTranscript += event.results[i][0].transcript;
      }
      if (finalTranscript) setTranscription((prev) => (prev + ' ' + finalTranscript).trim());
    };
    recognition.onerror = (event) => setStatus('Speech error: ' + event.error);
    recognition.start();
    setIsRecording(true);
    setStatus('Listening (browser speech)... 🎤');
  };

  const stopRecording = () => {
    clearInterval(timerRef.current);
    setIsRecording(false);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current = null;
    } else if (recognitionRef.current) {
      recognitionRef.current.stop();
      recognitionRef.current = null;
      setStatus('Done. Check the text, then press Extract.');
    }
  };

  const transcribeAudio = async (blob) => {
    const headers = getAuthHeaders();
    if (!headers) return;
    setIsBusy(true);
    setStatus('Turning speech into text...');
    try {
      const ext = blob.type.includes('mp4') ? 'mp4' : blob.type.includes('ogg') ? 'ogg' : 'webm';
      const form = new FormData();
      form.append('audio', blob, `dictation.${ext}`);
      const res = await fetch(`${API}/transcribe`, { method: 'POST', headers: { Authorization: headers.Authorization }, body: form });
      const data = await res.json();
      if (!res.ok) { setStatus('Transcription failed: ' + data.message); return; }
      if (data.no_speech || !data.text) { setStatus('No clear speech was found in the recording. Please try again.'); return; }
      setTranscription((prev) => (prev ? prev + ' ' : '') + data.text);
      const fixes = (data.corrections || []).map((c) => `"${c.heard}" → ${c.corrected}`).join(', ');
      setStatus(data.low_confidence
        ? '⚠️ Transcribed, but parts were unclear. Read the text carefully and correct it before pressing Extract.'
        : `Transcribed in ${(data.latency_ms / 1000).toFixed(1)} s.${fixes ? ' Drug names fixed: ' + fixes + '.' : ''} Check the text, then press Extract.`);
    } catch {
      setStatus('Could not reach the server for transcription.');
    } finally { setIsBusy(false); }
  };

  const sendToExtract = async (text) => {
    if (!text.trim()) { setStatus('Record or type the dictation first.'); return; }
    const headers = getAuthHeaders();
    if (!headers) return;
    setIsBusy(true);
    setConfirmed(false);
    setStatus('Extracting medical info...');
    try {
      const res = await fetch(`${API}/extract`, { method: 'POST', headers, body: JSON.stringify({ text }) });
      const data = await res.json();
      if (!res.ok) { setStatus('Extraction failed: ' + data.message); return; }
      setPrescription({ ...EMPTY_RX, ...data, symptoms: data.symptoms || [], medicines: data.medicines || [], warnings: data.warnings || [] });
      setStatus(data.warnings?.length ? '⚠️ Draft ready, with allergy warnings. Review before saving.' : 'Draft ready. Review it, then confirm and save.');
    } catch {
      setStatus('Error connecting to server!');
    } finally { setIsBusy(false); }
  };

  const handleSave = async () => {
    if (!selectedPatient) { setStatus('Please select a patient first!'); return; }
    if (!confirmed) { setStatus('Tick "I reviewed this draft" before saving.'); return; }
    const headers = getAuthHeaders();
    if (!headers) return;
    setStatus('Saving...');
    try {
      const res = await fetch(`${API}/prescription`, {
        method: 'POST', headers,
        body: JSON.stringify({
          patientId: selectedPatient.id,
          symptoms: prescription.symptoms.join(', '),
          medicine: prescription.medicine,
          medicines: prescription.medicines,
          dosage: prescription.dosage,
          duration: prescription.duration,
          frequency: prescription.frequency,
          diagnosis: prescription.diagnosis,
          allergies: (prescription.allergies || []).join(', '),
          doctorNotes: prescription.doctor_notes,
          followUp: prescription.follow_up,
          originalText: transcription,
          confirmed: true,
        }),
      });
      const data = await res.json();
      if (data.id) {
        setStatus('Saved! Prescription ID: #' + data.id + ' ✅');
        setLastSavedId(data.id);
        setTranscription('');
        setConfirmed(false);
        setPrescription(EMPTY_RX);
      } else { setStatus('Save failed: ' + data.message); }
    } catch { setStatus('Error saving prescription!'); }
  };

  if (!isLoggedIn) {
    return <Login onLogin={(role, name, id) => {
      setIsLoggedIn(true); setUserRole(role); setUserName(name); setUserId(id);
      if (role === 'patient') loadPatientData(id);
    }} />;
  }

  // ── PATIENT PORTAL ──
  if (userRole === 'patient') {
    return (
      <div style={{ display: 'flex', minHeight: '100vh', background: '#0a0a0a' }}>
        <div style={{ width: '220px', background: '#111', borderRight: '1px solid #222', padding: '20px 0' }}>
          <div style={{ padding: '0 20px 20px', borderBottom: '1px solid #222' }}>
            <h2 style={{ color: '#4caf50', margin: 0 }}>ScriptMD 💊</h2>
            <p style={{ color: '#888', fontSize: '12px', margin: '4px 0 0' }}>{userName}</p>
          </div>
          {[
            { id: 'dashboard', icon: '🏠', label: 'Dashboard' },
            { id: 'prescriptions', icon: '📋', label: 'Prescriptions' },
            { id: 'vitals', icon: '🩺', label: 'My Vitals' },
            { id: 'medications', icon: '💊', label: 'Medications' },
            { id: 'messages', icon: '💬', label: 'Messages' },
            { id: 'settings', icon: '⚙️', label: 'Settings' },
          ].map(tab => (
            <div key={tab.id} onClick={() => setActiveTab(tab.id)}
              style={{
                padding: '12px 20px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '10px',
                background: activeTab === tab.id ? '#1a1a1a' : 'transparent',
                borderLeft: activeTab === tab.id ? '3px solid #4caf50' : '3px solid transparent',
                color: activeTab === tab.id ? '#fff' : '#888',
              }}>
              <span>{tab.icon}</span>
              <span style={{ fontSize: '14px' }}>{tab.label}</span>
            </div>
          ))}
          <div onClick={handleLogout} style={{ padding: '12px 20px', cursor: 'pointer', color: '#f44336', display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span>🚪</span><span style={{ fontSize: '14px' }}>Logout</span>
          </div>
        </div>

        <div style={{ flex: 1, padding: '24px', overflowY: 'auto' }}>
          {activeTab === 'dashboard' && (
            <div>
              <h1 style={{ color: '#fff', marginBottom: '8px' }}>Welcome back, {userName}! 👋</h1>
              <p style={{ color: '#888', marginBottom: '24px' }}>Here's your health summary</p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '16px', marginBottom: '24px' }}>
                {[
                  { label: 'Total Visits', value: patientHistory.length, icon: '🏥' },
                  { label: 'Medications', value: new Set(patientHistory.map(r => r.medicine)).size, icon: '💊' },
                  { label: 'Messages', value: patientMessages.length, icon: '💬' },
                ].map((stat, i) => (
                  <div key={i} style={{ background: '#111', border: '1px solid #222', borderRadius: '12px', padding: '20px' }}>
                    <div style={{ fontSize: '24px', marginBottom: '8px' }}>{stat.icon}</div>
                    <div style={{ fontSize: '28px', fontWeight: 'bold', color: '#4caf50' }}>{stat.value}</div>
                    <div style={{ color: '#888', fontSize: '14px' }}>{stat.label}</div>
                  </div>
                ))}
              </div>
              <div style={{ background: '#111', border: '1px solid #222', borderRadius: '12px', padding: '20px' }}>
                <h3 style={{ color: '#fff', marginBottom: '16px' }}>Recent Prescriptions</h3>
                {patientHistory.slice(0, 3).map((rx, i) => (
                  <div key={i} style={{ padding: '12px', borderBottom: '1px solid #222', display: 'flex', justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ color: '#fff', fontWeight: 'bold' }}>{rx.medicine}</div>
                      <div style={{ color: '#888', fontSize: '12px' }}>{rx.symptoms}</div>
                    </div>
                    <div style={{ color: '#888', fontSize: '12px' }}>{new Date(rx.createdAt || rx.created_at).toLocaleDateString()}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeTab === 'prescriptions' && (
            <div>
              <h1 style={{ color: '#fff', marginBottom: '24px' }}>My Prescriptions 📋</h1>
              {loadingHistory ? <p style={{ color: '#888' }}>Loading...</p> :
                patientHistory.length === 0 ? <p style={{ color: '#888' }}>No prescriptions yet.</p> :
                patientHistory.map((rx, i) => (
                  <div key={i} style={{ background: '#111', border: '1px solid #222', borderRadius: '12px', padding: '20px', marginBottom: '12px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '12px' }}>
                      <h3 style={{ color: '#4caf50', margin: 0 }}>{rx.medicine}</h3>
                      <span style={{ color: '#888', fontSize: '12px' }}>
                        {new Date(rx.createdAt || rx.created_at).toLocaleDateString()}
                        <button onClick={() => downloadPdf(rx.id).catch(e => alert(e.message))}
                          style={{ marginLeft: '8px', padding: '2px 8px', background: '#333', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>PDF</button>
                      </span>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '8px' }}>
                      <div><span style={{ color: '#888', fontSize: '12px' }}>Symptoms</span><p style={{ color: '#fff', margin: '2px 0' }}>{rx.symptoms}</p></div>
                      <div><span style={{ color: '#888', fontSize: '12px' }}>Doctor</span><p style={{ color: '#fff', margin: '2px 0' }}>{rx.doctorName || rx.doctor_name || 'Not specified'}</p></div>
                      <div><span style={{ color: '#888', fontSize: '12px' }}>Duration</span><p style={{ color: '#fff', margin: '2px 0' }}>{rx.duration}</p></div>
                      <div><span style={{ color: '#888', fontSize: '12px' }}>Frequency</span><p style={{ color: '#fff', margin: '2px 0' }}>{rx.frequency || 'Not specified'}</p></div>
                    </div>
                  </div>
                ))
              }
            </div>
          )}

          {activeTab === 'vitals' && (
            <div>
              <h1 style={{ color: '#fff', marginBottom: '24px' }}>My Vitals 🩺</h1>
              {patientVitals.length === 0 ? <p style={{ color: '#888' }}>No vitals recorded yet.</p> :
                patientVitals.map((v, i) => (
                  <div key={i} style={{ background: '#111', border: '1px solid #222', borderRadius: '12px', padding: '20px', marginBottom: '12px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '12px' }}>
                      <h3 style={{ color: '#fff', margin: 0 }}>Vitals Check</h3>
                      <span style={{ color: '#888', fontSize: '12px' }}>{new Date(v.created_at).toLocaleDateString()}</span>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px' }}>
                      {[
                        { label: 'Blood Pressure', value: v.blood_pressure, icon: '❤️' },
                        { label: 'Temperature', value: v.temperature, icon: '🌡️' },
                        { label: 'Heart Rate', value: v.heart_rate, icon: '💓' },
                        { label: 'Weight', value: v.weight, icon: '⚖️' },
                        { label: 'Height', value: v.height, icon: '📏' },
                      ].map((stat, j) => stat.value && (
                        <div key={j} style={{ background: '#1a1a1a', borderRadius: '8px', padding: '12px', textAlign: 'center' }}>
                          <div style={{ fontSize: '20px' }}>{stat.icon}</div>
                          <div style={{ color: '#4caf50', fontWeight: 'bold' }}>{stat.value}</div>
                          <div style={{ color: '#888', fontSize: '11px' }}>{stat.label}</div>
                        </div>
                      ))}
                    </div>
                    {v.notes && <p style={{ color: '#888', marginTop: '12px', fontSize: '13px' }}>Notes: {v.notes}</p>}
                  </div>
                ))
              }
            </div>
          )}

          {activeTab === 'medications' && (
            <div>
              <h1 style={{ color: '#fff', marginBottom: '24px' }}>My Medications 💊</h1>
              {[...new Set(patientHistory.map(rx => rx.medicine))].map((med, i) => (
                <div key={i} style={{ background: '#111', border: '1px solid #222', borderRadius: '12px', padding: '16px', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <div style={{ width: '40px', height: '40px', background: '#1a3a1a', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '20px' }}>💊</div>
                  <div>
                    <div style={{ color: '#fff', fontWeight: 'bold' }}>{med}</div>
                    <div style={{ color: '#888', fontSize: '12px' }}>Prescribed {patientHistory.filter(rx => rx.medicine === med).length} time(s)</div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {activeTab === 'messages' && (
            <div>
              <h1 style={{ color: '#fff', marginBottom: '24px' }}>Messages 💬</h1>
              {patientMessages.length === 0 ? <p style={{ color: '#888' }}>No messages yet.</p> :
                patientMessages.map((msg, i) => (
                  <div key={i} style={{ background: '#111', border: '1px solid #222', borderRadius: '12px', padding: '16px', marginBottom: '8px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                      <span style={{ color: '#4caf50', fontWeight: 'bold' }}>{msg.doctor_name}</span>
                      <span style={{ color: '#888', fontSize: '12px' }}>{new Date(msg.created_at).toLocaleDateString()}</span>
                    </div>
                    <p style={{ color: '#fff', margin: 0 }}>{msg.message}</p>
                  </div>
                ))
              }
            </div>
          )}

          {activeTab === 'settings' && (
            <div>
              <h1 style={{ color: '#fff', marginBottom: '24px' }}>Settings ⚙️</h1>
              <div style={{ background: '#111', border: '1px solid #222', borderRadius: '12px', padding: '24px', maxWidth: '400px' }}>
                <h3 style={{ color: '#fff', marginBottom: '16px' }}>Change Password</h3>
                <div style={{ marginBottom: '12px' }}>
                  <label style={{ color: '#888', fontSize: '12px' }}>Current Password</label>
                  <input type='password' id='currentPassword' placeholder='Your current password'
                    style={{ width: '100%', padding: '8px', background: '#1a1a1a', color: 'white', border: '1px solid #333', borderRadius: '4px', marginTop: '4px' }} />
                </div>
                <div style={{ marginBottom: '12px' }}>
                  <label style={{ color: '#888', fontSize: '12px' }}>New Password</label>
                  <input type='password' id='newPassword' placeholder='Enter new password'
                    style={{ width: '100%', padding: '8px', background: '#1a1a1a', color: 'white', border: '1px solid #333', borderRadius: '4px', marginTop: '4px' }} />
                </div>
                <div style={{ marginBottom: '16px' }}>
                  <label style={{ color: '#888', fontSize: '12px' }}>Confirm Password</label>
                  <input type='password' id='confirmPassword' placeholder='Confirm new password'
                    style={{ width: '100%', padding: '8px', background: '#1a1a1a', color: 'white', border: '1px solid #333', borderRadius: '4px', marginTop: '4px' }} />
                </div>
                <button onClick={async () => {
                  const newPass = document.getElementById('newPassword').value;
                  const confirmPass = document.getElementById('confirmPassword').value;
                  if (newPass !== confirmPass) { alert('Passwords do not match!'); return; }
                  if (newPass.length < 8) { alert('Password must be at least 8 characters!'); return; }
                  const token = localStorage.getItem('token');
                  const res = await fetch(`${API}/auth/change-password`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
                    body: JSON.stringify({ currentPassword: document.getElementById('currentPassword').value, newPassword: newPass })
                  });
                  const data = await res.json();
                  alert(data.message === 'Password updated!' ? 'Password changed successfully!' : 'Error: ' + data.message);
                }} style={{ width: '100%', padding: '10px', background: '#4caf50', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>
                  Update Password
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── DOCTOR DASHBOARD ──
  return (
    <div className='container'>
      <div className='topbar'>
        <h1>ScriptMD 💊</h1>
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <p>{userName} · Dashboard</p>
          <button onClick={loadAnalytics}
            style={{ padding: '4px 12px', cursor: 'pointer', background: '#1565c0', color: 'white', border: 'none', borderRadius: '4px' }}>
            📊 Analytics
          </button>
          <button onClick={handleLogout} style={{ padding: '4px 12px', cursor: 'pointer' }}>Logout</button>
        </div>
      </div>
      <div className='status-bar'>Status: {status}</div>

      {tempPassword && selectedPatient && (
        <div style={{ background: '#1a3a1a', border: '1px solid #4caf50', borderRadius: '8px', padding: '16px', margin: '8px 16px' }}>
          <strong style={{ color: '#4caf50', fontSize: '16px' }}>✅ New Patient Created Successfully!</strong>
          <div style={{ marginTop: '12px', background: '#111', borderRadius: '8px', padding: '12px' }}>
            <p style={{ color: '#888', margin: '0 0 4px', fontSize: '12px' }}>Share these login credentials with the patient:</p>
            <p style={{ color: '#fff', margin: '4px 0' }}>📧 <strong>Email:</strong> {selectedPatient.email}</p>
            <p style={{ color: '#fff', margin: '4px 0' }}>🔑 <strong>Temporary Password:</strong> {tempPassword}</p>
          </div>
          <button onClick={() => setTempPassword('')}
            style={{ marginTop: '8px', padding: '4px 10px', background: 'transparent', color: '#888', border: '1px solid #333', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}>
            Dismiss
          </button>
        </div>
      )}

      {showAnalytics && analytics && (
        <div style={{ padding: '24px', background: '#111', borderRadius: '12px', margin: '8px 16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
            <h2 style={{ color: '#fff', margin: 0 }}>📊 Analytics Dashboard</h2>
            <button onClick={() => setShowAnalytics(false)}
              style={{ background: 'transparent', color: '#888', border: '1px solid #333', borderRadius: '4px', padding: '4px 10px', cursor: 'pointer' }}>
              Close
            </button>
          </div>

          {/* Prescriptions Over Time */}
          <div style={{ marginBottom: '32px' }}>
            <h3 style={{ color: '#2196f3', marginBottom: '16px', textAlign: 'center' }}>📈 Prescriptions Over Time</h3>
            <ResponsiveContainer width="100%" height={300}>
              <LineChart data={analytics.prescriptionsOverTime} margin={{ top: 5, right: 30, left: 20, bottom: 60 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#333" />
                <XAxis dataKey="date" stroke="#888" tick={{ fontSize: 10 }} angle={-45} textAnchor="end" 
                tickFormatter={(val) => new Date(val).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} />
                <YAxis stroke="#888" tick={{ fontSize: 11 }} />
                <Tooltip contentStyle={{ background: '#1a1a1a', border: '1px solid #333', color: '#fff' }} />
                <Line type="monotone" dataKey="count" stroke="#2196f3" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>

          {/* Top Medicines */}
          <div style={{ marginBottom: '32px' }}>
            <h3 style={{ color: '#4caf50', marginBottom: '16px', textAlign: 'center' }}>💊 Top 10 Medicines</h3>
            <ResponsiveContainer width="100%" height={300}>
              <BarChart data={analytics.topMedicines} margin={{ top: 5, right: 30, left: 20, bottom: 80 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#333" />
                <XAxis dataKey="medicine" stroke="#888" tick={{ fontSize: 10 }} angle={-45} textAnchor="end" />
                <YAxis stroke="#888" tick={{ fontSize: 11 }} />
                <Tooltip contentStyle={{ background: '#1a1a1a', border: '1px solid #333', color: '#fff' }} />
                <Bar dataKey="count" fill="#4caf50" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Top Symptoms Bar Chart */}
<div style={{ marginBottom: '32px' }}>
  <h3 style={{ color: '#ff9800', marginBottom: '16px', textAlign: 'center' }}>🏥 Top Symptoms</h3>
  <ResponsiveContainer width="100%" height={300}>
    <BarChart data={analytics.topSymptoms} layout="vertical" margin={{ top: 5, right: 60, left: 160, bottom: 5 }}>
      <CartesianGrid strokeDasharray="3 3" stroke="#333" />
      <XAxis type="number" stroke="#888" tick={{ fontSize: 11 }} />
      <YAxis type="category" dataKey="symptoms" stroke="#888" tick={{ fontSize: 11 }} width={150} />
      <Tooltip contentStyle={{ background: '#1a1a1a', border: '1px solid #333', color: '#fff' }} />
      <Bar dataKey="count" fill="#ff9800" radius={[0, 4, 4, 0]} />
    </BarChart>
  </ResponsiveContainer>
</div>

          {/* Doctor Performance */}
          <div>
            <h3 style={{ color: '#2196f3', marginBottom: '16px', textAlign: 'center' }}>👨‍⚕️ Doctor Performance</h3>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid #333' }}>
                  <th style={{ color: '#888', padding: '8px', textAlign: 'left', fontSize: '13px' }}>Doctor</th>
                  <th style={{ color: '#888', padding: '8px', textAlign: 'left', fontSize: '13px' }}>Prescriptions</th>
                  <th style={{ color: '#888', padding: '8px', textAlign: 'left', fontSize: '13px' }}>Unique Patients</th>
                </tr>
              </thead>
              <tbody>
                {analytics.doctorPerformance.map((d, i) => (
                  <tr key={i} style={{ borderBottom: '1px solid #222' }}>
                    <td style={{ color: '#fff', padding: '8px', fontSize: '13px' }}>{d.doctor_name}</td>
                    <td style={{ color: '#4caf50', padding: '8px', fontSize: '13px' }}>{d.total_prescriptions}</td>
                    <td style={{ color: '#2196f3', padding: '8px', fontSize: '13px' }}>{d.unique_patients}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className='grid'>
        {/* CARD 1 — Patient Search */}
        <div className='card'>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h2>Patient Search 🔍</h2>
            <button onClick={() => setShowAddPatient(!showAddPatient)}
              style={{ padding: '4px 10px', background: '#4caf50', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}>
              + New Patient
            </button>
          </div>

          {showAddPatient && (
            <div style={{ background: '#1a1a1a', borderRadius: '8px', padding: '12px', marginBottom: '12px' }}>
              <h4 style={{ color: '#4caf50', margin: '0 0 8px' }}>Add New Patient</h4>
              {[
                { label: 'Full Name', key: 'name', type: 'text' },
                { label: 'Email', key: 'email', type: 'email' },
                { label: 'Age', key: 'age', type: 'number' },
                { label: 'Phone', key: 'phone', type: 'text' },
              ].map(field => (
                <div key={field.key} style={{ marginBottom: '8px' }}>
                  <label style={{ color: '#888', fontSize: '12px' }}>{field.label}</label>
                  <input type={field.type} value={newPatientForm[field.key]}
                    onChange={e => setNewPatientForm({ ...newPatientForm, [field.key]: e.target.value })}
                    style={{ width: '100%', padding: '6px', background: '#111', color: 'white', border: '1px solid #333', borderRadius: '4px', marginTop: '2px' }} />
                </div>
              ))}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                <div>
                  <label style={{ color: '#888', fontSize: '12px' }}>Gender</label>
                  <select value={newPatientForm.gender} onChange={e => setNewPatientForm({ ...newPatientForm, gender: e.target.value })}
                    style={{ width: '100%', padding: '6px', background: '#111', color: 'white', border: '1px solid #333', borderRadius: '4px', marginTop: '2px' }}>
                    <option>Male</option><option>Female</option><option>Other</option>
                  </select>
                </div>
                <div>
                  <label style={{ color: '#888', fontSize: '12px' }}>Blood Type</label>
                  <select value={newPatientForm.blood_type} onChange={e => setNewPatientForm({ ...newPatientForm, blood_type: e.target.value })}
                    style={{ width: '100%', padding: '6px', background: '#111', color: 'white', border: '1px solid #333', borderRadius: '4px', marginTop: '2px' }}>
                    {['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'].map(bt => <option key={bt}>{bt}</option>)}
                  </select>
                </div>
              </div>
              <button onClick={addNewPatient}
                style={{ width: '100%', padding: '8px', background: '#4caf50', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', marginTop: '8px' }}>
                Add Patient
              </button>
            </div>
          )}

          <div className='field'>
            <label>Search Existing Patient</label>
            <input type='text' placeholder='Type patient name...' value={patientSearch}
              onChange={e => searchPatients(e.target.value)}
              style={{ width: '100%', padding: '8px', marginTop: '4px', background: '#1a1a1a', color: 'white', border: '1px solid #333', borderRadius: '4px' }} />
          </div>
          {patientResults.length > 0 && (
            <div style={{ background: '#1a1a1a', border: '1px solid #333', borderRadius: '4px', marginTop: '4px' }}>
              {patientResults.map((p, i) => (
                <div key={i} onClick={() => selectPatient(p)}
                  style={{ padding: '8px', cursor: 'pointer', borderBottom: '1px solid #222' }}>
                  <div style={{ fontWeight: 'bold', color: '#fff' }}>{p.name}</div>
                  <div style={{ fontSize: '12px', color: '#888' }}>Age: {p.age} | {p.gender} | {p.blood_type} | {p.email}</div>
                </div>
              ))}
            </div>
          )}
          {selectedPatient && (
            <div style={{ marginTop: '8px', padding: '8px', background: '#0a3d0a', borderRadius: '4px' }}>
              <div style={{ color: '#4caf50', fontWeight: 'bold' }}>✅ {selectedPatient.name}</div>
              <div style={{ fontSize: '12px', color: '#aaa' }}>Age: {selectedPatient.age} | {selectedPatient.gender} | Blood: {selectedPatient.blood_type}</div>
              <button onClick={() => setShowVitals(!showVitals)}
                style={{ marginTop: '8px', padding: '4px 8px', background: '#1565c0', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}>
                🩺 Record Vitals
              </button>
            </div>
          )}
          {showVitals && selectedPatient && (
            <div style={{ background: '#1a1a2a', borderRadius: '8px', padding: '12px', marginTop: '8px' }}>
              <h4 style={{ color: '#2196f3', margin: '0 0 8px' }}>Record Vitals for {selectedPatient.name}</h4>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                {[
                  { label: 'Blood Pressure', key: 'blood_pressure', placeholder: '120/80' },
                  { label: 'Temperature', key: 'temperature', placeholder: '98.6F' },
                  { label: 'Heart Rate', key: 'heart_rate', placeholder: '72bpm' },
                  { label: 'Weight', key: 'weight', placeholder: '70kg' },
                  { label: 'Height', key: 'height', placeholder: '175cm' },
                ].map(field => (
                  <div key={field.key}>
                    <label style={{ color: '#888', fontSize: '12px' }}>{field.label}</label>
                    <input type='text' placeholder={field.placeholder} value={vitalsForm[field.key]}
                      onChange={e => setVitalsForm({ ...vitalsForm, [field.key]: e.target.value })}
                      style={{ width: '100%', padding: '6px', background: '#111', color: 'white', border: '1px solid #333', borderRadius: '4px', marginTop: '2px' }} />
                  </div>
                ))}
              </div>
              <input type='text' placeholder='Notes...' value={vitalsForm.notes}
                onChange={e => setVitalsForm({ ...vitalsForm, notes: e.target.value })}
                style={{ width: '100%', padding: '6px', background: '#111', color: 'white', border: '1px solid #333', borderRadius: '4px', marginTop: '8px' }} />
              <button onClick={saveVitals}
                style={{ width: '100%', padding: '8px', background: '#1565c0', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', marginTop: '8px' }}>
                Save Vitals
              </button>
            </div>
          )}
        </div>

        {/* CARD 2 — Voice Recording */}
        <div className='card'>
          <h2>Voice Recording 🎤</h2>
          <button className={isRecording ? 'btn-stop' : 'btn-record'} disabled={isBusy && !isRecording}
            onClick={isRecording ? stopRecording : startRecording}>
            {isRecording ? `⏹ Stop (${Math.floor(recordSeconds / 60)}:${String(recordSeconds % 60).padStart(2, '0')})` : '🎤 Start Recording'}
          </button>
          {isRecording && (
            <div title='Microphone level' style={{ height: '6px', background: '#222', borderRadius: '3px', marginTop: '8px', overflow: 'hidden' }}>
              <div style={{ width: `${Math.round(level * 100)}%`, height: '100%', background: level > 0.12 ? '#4caf50' : '#666', transition: 'width 90ms linear' }} />
            </div>
          )}
          <label style={{ color: '#888', fontSize: '12px', display: 'block', marginTop: '12px' }}>
            Dictation (you can edit or type here)
          </label>
          <textarea className='transcription-box' rows={7} value={transcription}
            placeholder='Press Start Recording and speak, e.g. "Patient has fever for 3 days. Prescribe paracetamol 500 mg twice daily for 5 days."'
            onChange={e => setTranscription(e.target.value)}
            style={{ width: '100%', resize: 'vertical', fontFamily: 'inherit' }} />
          <button className='btn-record' style={{ marginTop: '8px' }} disabled={isBusy || isRecording || !transcription.trim()}
            onClick={() => sendToExtract(transcription)}>
            {isBusy ? 'Working...' : '✨ Extract Prescription'}
          </button>
        </div>

        {/* CARD 3 — Generated Prescription (AI draft, doctor reviews) */}
        <div className='card'>
          <h2>Prescription Draft 💊</h2>
          {prescription.warnings?.length > 0 && (
            <div style={{ background: '#4a1c1c', border: '1px solid #e57373', borderRadius: '6px', padding: '8px', marginBottom: '10px' }}>
              {prescription.warnings.map((w, i) => <div key={i} style={{ color: '#ffcdd2', fontSize: '13px' }}>⚠️ {w}</div>)}
            </div>
          )}
          <div className='field'><label>Symptoms</label>
            <div className='field-value'>
              {prescription.symptoms.length > 0
                ? prescription.symptoms.map((s, i) => <span className='tag' key={i}>{s}</span>)
                : 'No symptoms yet'}
            </div>
          </div>
          {prescription.medicines?.length > 0 && (
            <div className='field'><label>Medicines</label>
              <table style={{ width: '100%', fontSize: '13px', color: '#ddd', borderCollapse: 'collapse' }}>
                <thead><tr style={{ color: '#888', textAlign: 'left' }}><th>Drug</th><th>Dose</th><th>How often</th><th>For</th></tr></thead>
                <tbody>
                  {prescription.medicines.map((m, i) => (
                    <tr key={i} style={{ borderTop: '1px solid #222' }}>
                      <td title={m.rxcui ? 'RxNorm ' + m.rxcui : 'Not found in RxNorm'}>{m.standard_name}{m.rxcui ? '' : ' ❔'}</td>
                      <td>{m.dose || '-'}</td><td>{m.frequency || '-'}</td><td>{m.duration || '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {[
            ['Diagnosis', 'diagnosis'], ['Medicine (as saved)', 'medicine'], ['Duration', 'duration'],
            ['Frequency', 'frequency'], ['Follow Up', 'follow_up'], ['Doctor Notes', 'doctor_notes'],
          ].map(([label, key]) => (
            <div className='field' key={key}><label>{label}</label>
              <input type='text' value={prescription[key] || ''} placeholder={'No ' + label.toLowerCase() + ' yet'}
                onChange={e => { setPrescription({ ...prescription, [key]: e.target.value }); setConfirmed(false); }}
                style={{ width: '100%', padding: '6px', background: '#1a1a1a', color: 'white', border: '1px solid #333', borderRadius: '4px' }} />
            </div>
          ))}
          {prescription.allergies?.length > 0 && (
            <div className='field'><label>Allergies</label><div className='field-value'>{prescription.allergies.join(', ')}</div></div>
          )}
          <label style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#ccc', fontSize: '13px', margin: '10px 0' }}>
            <input type='checkbox' checked={confirmed} disabled={!prescription.medicine}
              onChange={e => setConfirmed(e.target.checked)} />
            I reviewed this AI draft and it is correct
          </label>
          <button className='btn-save' onClick={handleSave} disabled={!confirmed || !selectedPatient}>💾 Save Prescription</button>
          {lastSavedId && (
            <button onClick={() => downloadPdf(lastSavedId).catch(e => setStatus(e.message))}
              style={{ width: '100%', marginTop: '8px', padding: '8px', background: '#333', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>
              📄 Download PDF for #{lastSavedId}
            </button>
          )}
        </div>

        {/* CARD 4 — Message Patient */}
        <div className='card'>
          <h2>Message Patient 💬</h2>
          {selectedPatient ? (
            <div>
              <p style={{ color: '#888', fontSize: '13px', marginBottom: '8px' }}>
                Sending to: <strong style={{ color: '#4caf50' }}>{selectedPatient.name}</strong>
              </p>
              <textarea placeholder='Type a message to the patient...' id='doctorMessage' rows={4}
                style={{ width: '100%', padding: '8px', background: '#1a1a1a', color: 'white', border: '1px solid #333', borderRadius: '4px', resize: 'vertical', fontFamily: 'Arial' }} />
              <button onClick={async () => {
                const msg = document.getElementById('doctorMessage').value;
                if (!msg.trim()) return;
                const headers = getAuthHeaders();
                const res = await fetch(`${API}/messages`, {
                  method: 'POST', headers,
                  body: JSON.stringify({ patientId: selectedPatient.id, message: msg })
                });
                const data = await res.json();
                if (data.id) {
                  setStatus('Message sent to ' + selectedPatient.name + ' ✅');
                  document.getElementById('doctorMessage').value = '';
                }
              }} style={{ width: '100%', padding: '8px', background: '#1565c0', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', marginTop: '8px' }}>
                Send Message 📤
              </button>
            </div>
          ) : (
            <p style={{ color: '#888' }}>Select a patient first to send a message</p>
          )}
        </div>
      </div>
    </div>
  );
}

export default App;