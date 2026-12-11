// Backend base URL. Set VITE_API_URL at build time (Render static site env var); local dev uses the gateway on :3000.
export const API = (import.meta.env.VITE_API_URL || 'http://localhost:3000').replace(/\/$/, '');

export async function downloadPdf(id) {
  const token = localStorage.getItem('token');
  const res = await fetch(`${API}/prescriptions/${id}/pdf`, { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('Could not download the PDF');
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = `prescription-${id}.pdf`;
  a.click();
  URL.revokeObjectURL(url);
}

// Pick an audio format this browser can record. Whisper accepts webm, ogg, mp4 and wav.
export function pickAudioMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return '';
}
