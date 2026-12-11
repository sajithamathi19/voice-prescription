// Headless Chrome walk-through of the doctor flow, using a WAV file as the microphone:
// log in -> pick a patient -> record -> Whisper text -> AI draft -> confirm -> save.
//
//   npm i puppeteer-core   (in any folder outside the repo)
//   APP_URL=http://localhost:5173 DOCTOR_EMAIL=... DOCTOR_PASSWORD=... PATIENT_NAME="Smoke Patient" \
//   AUDIO_WAV=/path/dictation.wav RECORD_SECONDS=<audio length or less> node scripts/browser-test.js
// (Chrome's fake microphone loops the file, so recording longer than the audio repeats the dictation.)
//
// Make a test dictation on macOS:  say -o d.aiff "Prescribe amoxicillin 500 mg ..." && afconvert -f WAVE -d LEI16@48000 -c 2 d.aiff d.wav
const puppeteer = require('puppeteer-core');

const {
  APP_URL = 'http://localhost:5173', DOCTOR_EMAIL, DOCTOR_PASSWORD, PATIENT_NAME = 'Smoke Patient', AUDIO_WAV,
  CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', RECORD_SECONDS = '18',
} = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!DOCTOR_EMAIL || !DOCTOR_PASSWORD || !AUDIO_WAV) throw new Error('set DOCTOR_EMAIL, DOCTOR_PASSWORD and AUDIO_WAV');
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${AUDIO_WAV}`, '--no-first-run',
      '--autoplay-policy=no-user-gesture-required',
      // Chrome's sandboxed audio service cannot read the fake-microphone file on macOS without this
      '--disable-features=AudioServiceOutOfProcess,AudioServiceSandbox'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 1000 });
  const status = () => page.$eval('.status-bar', (e) => e.innerText).catch(() => '');
  const clickText = async (txt) => {
    const [el] = await page.$$(`xpath/.//button[contains(., "${txt}")]`);
    if (!el) throw new Error('button not found: ' + txt);
    await el.evaluate((b) => b.click());
  };

  await page.goto(APP_URL, { waitUntil: 'networkidle0' });
  await page.type('input[type=email]', DOCTOR_EMAIL);
  await page.type('input[type=password]', DOCTOR_PASSWORD);
  await clickText('Login');
  await page.waitForSelector('input[placeholder="Type patient name..."]', { timeout: 60000 });
  console.log('ok   logged in as doctor');

  await page.type('input[placeholder="Type patient name..."]', PATIENT_NAME);
  await page.waitForFunction((n) => Array.from(document.querySelectorAll('div')).some((d) => d.innerText === n), { timeout: 60000 }, PATIENT_NAME);
  await page.evaluate((n) => Array.from(document.querySelectorAll('div')).find((d) => d.innerText === n).parentElement.click(), PATIENT_NAME);
  console.log('ok   selected patient');

  await clickText('Start Recording');
  await sleep(Number(RECORD_SECONDS) * 1000);
  await clickText('Stop');
  await page.waitForFunction(() => document.querySelector('textarea.transcription-box').value.length > 20, { timeout: 90000 });
  console.log('ok   voice to text:', await page.$eval('textarea.transcription-box', (e) => e.value));

  await clickText('Extract Prescription');
  await page.waitForFunction(() => document.querySelector('.status-bar').innerText.includes('Draft ready'), { timeout: 90000 });
  const meds = await page.$$eval('table tbody tr', (rows) => rows.map((r) => r.innerText.replace(/\t/g, ' | ')));
  console.log('ok   AI draft:', meds.join(' ; '));

  if (!(await page.$eval('.btn-save', (b) => b.disabled))) throw new Error('Save must be disabled before the doctor confirms');
  console.log('ok   save locked until the doctor confirms');
  await page.click('input[type=checkbox]');
  await clickText('Save Prescription');
  await page.waitForFunction(() => document.querySelector('.status-bar').innerText.includes('Saved!'), { timeout: 60000 });
  console.log('ok  ', await status());
  await browser.close();
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
