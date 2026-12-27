const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_DATA_PATH = process.env.VERCEL
  ? path.join('/tmp', 'clinic.json')
  : path.join(__dirname, 'data', 'clinic.json');
const DEFAULT_LEADS_PATH = process.env.VERCEL
  ? path.join('/tmp', 'leads.json')
  : path.join(__dirname, 'data', 'leads.json');
const SHIFTS = ['morning', 'evening'];

function getTodayDateString() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseTimeToMinutes(timeStr) {
  if (typeof timeStr !== 'string' || !/^\d{2}:\d{2}$/.test(timeStr)) {
    return null;
  }
  const [hh, mm] = timeStr.split(':').map(Number);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return hh * 60 + mm;
}

function formatMinutesTo24h(totalMinutes) {
  const clamped = ((totalMinutes % 1440) + 1440) % 1440;
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatMinutesTo12h(totalMinutes) {
  const clamped = ((totalMinutes % 1440) + 1440) % 1440;
  const hh24 = Math.floor(clamped / 60);
  const mm = String(clamped % 60).padStart(2, '0');
  const period = hh24 >= 12 ? 'PM' : 'AM';
  const hh12 = hh24 % 12 === 0 ? 12 : hh24 % 12;
  return `${hh12}:${mm} ${period}`;
}

function getCurrentMinutesOfDay() {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

function createDefaultState() {
  return {
    doctor: {
      name: 'Dr. Verma',
      specialty: 'General Physician',
      slotMinutes: 10,
      status: 'open',
      adminPin: process.env.ADMIN_PIN || 'Care@108',
      shifts: {
        morning: {
          label: 'Morning',
          start: '09:00',
          end: '13:00',
          enabled: true,
          offsetMinutes: 0,
          hold: false,
        },
        evening: {
          label: 'Evening',
          start: '17:00',
          end: '21:00',
          enabled: true,
          offsetMinutes: 0,
          hold: false,
        },
      },
    },
    date: getTodayDateString(),
    nextQueueNumber: {
      morning: 1,
      evening: 1,
    },
    appointments: [],
  };
}

function normalizeState(parsed) {
  const def = createDefaultState();
  const parsedDoc = parsed.doctor || {};
  const parsedShifts = parsedDoc.shifts || {};

  // Migrate legacy single-shift data if present
  const morningStart = parsedShifts.morning?.start || parsedDoc.shiftStart || def.doctor.shifts.morning.start;
  const morningEnd = parsedShifts.morning?.end || parsedDoc.shiftEnd || def.doctor.shifts.morning.end;
  const eveningStart = parsedShifts.evening?.start || def.doctor.shifts.evening.start;
  const eveningEnd = parsedShifts.evening?.end || def.doctor.shifts.evening.end;

  const nextQueue = typeof parsed.nextQueueNumber === 'object' && parsed.nextQueueNumber !== null
    ? {
        morning: Number(parsed.nextQueueNumber.morning) || 1,
        evening: Number(parsed.nextQueueNumber.evening) || 1,
      }
    : {
        morning: Number(parsed.nextQueueNumber) || 1,
        evening: 1,
      };

  const appointments = Array.isArray(parsed.appointments)
    ? parsed.appointments.map((a) => ({
        ...a,
        shift: SHIFTS.includes(a.shift) ? a.shift : 'morning',
      }))
    : [];

  return {
    date: parsed.date || def.date,
    doctor: {
      name: parsedDoc.name || def.doctor.name,
      specialty: parsedDoc.specialty || def.doctor.specialty,
      slotMinutes: Number(parsedDoc.slotMinutes) > 0 ? Number(parsedDoc.slotMinutes) : def.doctor.slotMinutes,
      status: parsedDoc.status || def.doctor.status,
      adminPin: parsedDoc.adminPin || def.doctor.adminPin,
      shifts: {
        morning: {
          label: 'Morning',
          start: morningStart,
          end: morningEnd,
          enabled: parsedShifts.morning?.enabled !== undefined ? Boolean(parsedShifts.morning.enabled) : true,
          offsetMinutes: Number.isFinite(Number(parsedShifts.morning?.offsetMinutes)) ? Number(parsedShifts.morning.offsetMinutes) : 0,
          hold: Boolean(parsedShifts.morning?.hold),
        },
        evening: {
          label: 'Evening',
          start: eveningStart,
          end: eveningEnd,
          enabled: parsedShifts.evening?.enabled !== undefined ? Boolean(parsedShifts.evening.enabled) : true,
          offsetMinutes: Number.isFinite(Number(parsedShifts.evening?.offsetMinutes)) ? Number(parsedShifts.evening.offsetMinutes) : 0,
          hold: Boolean(parsedShifts.evening?.hold),
        },
      },
    },
    nextQueueNumber: nextQueue,
    appointments,
  };
}

function computeShiftDetails(state, shiftKey, nowMinutes) {
  const shiftCfg = state.doctor.shifts[shiftKey];
  const shiftStartMin = parseTimeToMinutes(shiftCfg.start) ?? (shiftKey === 'morning' ? 9 * 60 : 17 * 60);
  const shiftEndMin = parseTimeToMinutes(shiftCfg.end) ?? (shiftKey === 'morning' ? 13 * 60 : 21 * 60);
  const slotMinutes = Number(state.doctor.slotMinutes) > 0 ? Number(state.doctor.slotMinutes) : 10;
  const offsetMinutes = Number.isFinite(Number(shiftCfg.offsetMinutes)) ? Number(shiftCfg.offsetMinutes) : 0;
  const hold = Boolean(shiftCfg.hold);

  const baseAnchorMin = Math.max(shiftStartMin, nowMinutes);
  const anchorMin = Math.max(nowMinutes, baseAnchorMin + offsetMinutes);
  let activeOffset = 0;

  const shiftAppointments = state.appointments
    .filter((a) => a.shift === shiftKey)
    .map((appt) => {
      if (appt.status === 'serving') {
        const approxMin = baseAnchorMin;
        activeOffset += 1;
        return {
          ...appt,
          approxTime24: formatMinutesTo24h(approxMin),
          approxTime: formatMinutesTo12h(approxMin),
          estimatedWaitMinutes: 0,
          beyondShift: approxMin >= shiftEndMin,
        };
      }
      if (appt.status === 'waiting') {
        const rawMin = anchorMin + activeOffset * slotMinutes;
        const approxMin = Math.max(nowMinutes, rawMin);
        const waitMin = Math.max(0, approxMin - nowMinutes);
        activeOffset += 1;
        return {
          ...appt,
          approxTime24: formatMinutesTo24h(approxMin),
          approxTime: formatMinutesTo12h(approxMin),
          estimatedWaitMinutes: waitMin,
          beyondShift: approxMin >= shiftEndMin,
        };
      }
      return {
        ...appt,
        approxTime24: null,
        approxTime: null,
        estimatedWaitMinutes: null,
        beyondShift: false,
      };
    });

  const nextApproxMin = Math.max(nowMinutes, anchorMin + activeOffset * slotMinutes);
  const servingAppt = shiftAppointments.find((a) => a.status === 'serving') || null;
  const waitingCount = shiftAppointments.filter((a) => a.status === 'waiting').length;
  const doneCount = shiftAppointments.filter((a) => a.status === 'done').length;

  return {
    config: {
      key: shiftKey,
      label: shiftCfg.label,
      start: shiftCfg.start,
      end: shiftCfg.end,
      startFormatted: formatMinutesTo12h(shiftStartMin),
      endFormatted: formatMinutesTo12h(shiftEndMin),
      enabled: shiftCfg.enabled,
      offsetMinutes,
      hold,
    },
    summary: {
      nowServingQueueNumber: servingAppt ? servingAppt.queueNumber : null,
      nowServingName: servingAppt ? servingAppt.name : null,
      waitingCount,
      doneCount,
      nextQueueNumber: state.nextQueueNumber[shiftKey],
      nextApproxTime: formatMinutesTo12h(nextApproxMin),
      nextApproxTime24: formatMinutesTo24h(nextApproxMin),
      nextBeyondShift: nextApproxMin >= shiftEndMin,
    },
    appointments: shiftAppointments,
  };
}

function computeQueueDetails(state, nowMinutes = getCurrentMinutesOfDay()) {
  const morning = computeShiftDetails(state, 'morning', nowMinutes);
  const evening = computeShiftDetails(state, 'evening', nowMinutes);

  return {
    date: state.date,
    doctor: {
      name: state.doctor.name,
      specialty: state.doctor.specialty,
      slotMinutes: Number(state.doctor.slotMinutes) > 0 ? Number(state.doctor.slotMinutes) : 10,
      status: state.doctor.status,
      shifts: {
        morning: morning.config,
        evening: evening.config,
      },
    },
    shifts: {
      morning: {
        summary: morning.summary,
        appointments: morning.appointments,
      },
      evening: {
        summary: evening.summary,
        appointments: evening.appointments,
      },
    },
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      try {
        return Promise.resolve(req.body ? JSON.parse(req.body) : {});
      } catch {
        return Promise.reject(new Error('Invalid JSON body'));
      }
    }
    return Promise.resolve(req.body || {});
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 64) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.js') return 'application/javascript; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.svg') return 'image/svg+xml';
  return 'application/octet-stream';
}

function createApp(options = {}) {
  const dataPath = options.dataPath || DEFAULT_DATA_PATH;
  const leadsPath = options.leadsPath || path.join(path.dirname(dataPath), 'leads.json');
  const nowProvider = options.nowProvider || getCurrentMinutesOfDay;

  function loadState() {
    try {
      if (fs.existsSync(dataPath)) {
        const parsed = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
        return normalizeState(parsed);
      }
    } catch {
      // Fall back to default state if corrupted
    }
    const initial = createDefaultState();
    saveState(initial);
    return initial;
  }

  function saveState(state) {
    fs.mkdirSync(path.dirname(dataPath), { recursive: true });
    fs.writeFileSync(dataPath, JSON.stringify(state, null, 2), 'utf8');
  }

  function loadLeads() {
    try {
      if (fs.existsSync(leadsPath)) {
        const parsed = JSON.parse(fs.readFileSync(leadsPath, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch {
      // Fall back to empty list
    }
    return [];
  }

  function saveLeads(leads) {
    fs.mkdirSync(path.dirname(leadsPath), { recursive: true });
    fs.writeFileSync(leadsPath, JSON.stringify(leads, null, 2), 'utf8');
  }

  let state = loadState();
  let leads = loadLeads();

  function isAdminAuthorized(req, bodyPin) {
    const headerPin = req.headers['x-admin-pin'];
    const pin = typeof headerPin === 'string' ? headerPin : bodyPin;
    return typeof pin === 'string' && pin === state.doctor.adminPin;
  }

  function redactPublicDetails(details) {
    const sanitize = (list) =>
      list.map((a) => ({
        id: a.id,
        shift: a.shift,
        queueNumber: a.queueNumber,
        name: a.name,
        status: a.status,
        approxTime: a.approxTime,
        approxTime24: a.approxTime24,
        estimatedWaitMinutes: a.estimatedWaitMinutes,
        beyondShift: a.beyondShift,
      }));

    return {
      ...details,
      shifts: {
        morning: {
          ...details.shifts.morning,
          appointments: sanitize(details.shifts.morning.appointments),
        },
        evening: {
          ...details.shifts.evening,
          appointments: sanitize(details.shifts.evening.appointments),
        },
      },
    };
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/status' && req.method === 'GET') {
      const details = computeQueueDetails(state, nowProvider());
      return sendJson(res, 200, redactPublicDetails(details));
    }

    if (pathname === '/api/appointments' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }

      if (state.doctor.status === 'closed') {
        return sendJson(res, 400, { error: 'Appointments are currently closed by the clinic.' });
      }

      const shift = SHIFTS.includes(body.shift) ? body.shift : 'morning';
      if (!state.doctor.shifts[shift].enabled) {
        return sendJson(res, 400, { error: `${state.doctor.shifts[shift].label} shift is currently closed.` });
      }

      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const phone = typeof body.phone === 'string' ? body.phone.trim() : '';

      if (!name || name.length < 2) {
        return sendJson(res, 400, { error: 'Please enter a valid patient name.' });
      }
      if (!phone || phone.replace(/\D/g, '').length < 7) {
        return sendJson(res, 400, { error: 'Please enter a valid phone number.' });
      }

      const appointment = {
        id: crypto.randomUUID(),
        shift,
        queueNumber: state.nextQueueNumber[shift],
        name,
        phone,
        status: 'waiting',
        createdAt: new Date().toISOString(),
      };

      state.nextQueueNumber[shift] += 1;
      state.appointments.push(appointment);
      saveState(state);

      const details = computeQueueDetails(state, nowProvider());
      const booked = details.shifts[shift].appointments.find((a) => a.id === appointment.id);
      return sendJson(res, 201, {
        appointment: booked,
        summary: details.shifts[shift].summary,
        doctor: details.doctor,
      });
    }

    if (pathname === '/api/appointments/lookup' && req.method === 'GET') {
      const phone = (url.searchParams.get('phone') || '').trim();
      const queueParam = url.searchParams.get('queueNumber');
      const shiftParam = url.searchParams.get('shift');
      const details = computeQueueDetails(state, nowProvider());

      const allAppointments = [
        ...details.shifts.morning.appointments,
        ...details.shifts.evening.appointments,
      ];

      const matches = allAppointments.filter((a) => {
        if (shiftParam && SHIFTS.includes(shiftParam) && a.shift !== shiftParam) {
          return false;
        }
        if (queueParam && String(a.queueNumber) === String(queueParam).trim()) {
          return true;
        }
        if (phone && a.phone.replace(/\D/g, '') === phone.replace(/\D/g, '')) {
          return true;
        }
        return false;
      });

      return sendJson(res, 200, {
        appointments: matches,
        doctor: details.doctor,
      });
    }

    if (pathname === '/api/leads' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }

      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const organization = typeof body.organization === 'string' ? body.organization.trim() : '';
      const contact = typeof body.contact === 'string' ? body.contact.trim() : '';

      if (!name || name.length < 2) {
        return sendJson(res, 400, { error: 'Please enter your name.' });
      }
      if (!contact || contact.length < 5) {
        return sendJson(res, 400, { error: 'Please enter a valid phone number or email.' });
      }

      const lead = {
        id: crypto.randomUUID(),
        name,
        organization,
        contact,
        source: 'clinic-queue-app',
        createdAt: new Date().toISOString(),
      };
      leads.push(lead);
      saveLeads(leads);
      return sendJson(res, 201, { ok: true, lead });
    }

    if (pathname === '/api/admin/leads' && req.method === 'GET') {
      if (!isAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      return sendJson(res, 200, { leads });
    }

    if (pathname === '/api/admin/login' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      if (!isAdminAuthorized(req, body.pin)) {
        return sendJson(res, 401, { error: 'Invalid admin PIN.' });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/admin/status' && req.method === 'GET') {
      if (!isAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
    }

    if (pathname === '/api/admin/shift' && req.method === 'PUT') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      if (!isAdminAuthorized(req, body.pin)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }

      const incomingShifts = body.shifts || {};
      const nextShifts = {
        morning: { ...state.doctor.shifts.morning },
        evening: { ...state.doctor.shifts.evening },
      };

      for (const key of SHIFTS) {
        const patch = incomingShifts[key];
        if (!patch) continue;
        const start = patch.start ?? nextShifts[key].start;
        const end = patch.end ?? nextShifts[key].end;
        const startMin = parseTimeToMinutes(start);
        const endMin = parseTimeToMinutes(end);
        if (startMin === null || endMin === null) {
          return sendJson(res, 400, { error: `${nextShifts[key].label} shift times must be in HH:MM format.` });
        }
        if (endMin <= startMin) {
          return sendJson(res, 400, { error: `${nextShifts[key].label} shift end time must be after start time.` });
        }
        nextShifts[key].start = start;
        nextShifts[key].end = end;
        if (patch.enabled !== undefined) {
          nextShifts[key].enabled = Boolean(patch.enabled);
        }
      }

      const slotMinutes = body.slotMinutes !== undefined ? Number(body.slotMinutes) : state.doctor.slotMinutes;
      if (!Number.isFinite(slotMinutes) || slotMinutes < 1 || slotMinutes > 120) {
        return sendJson(res, 400, { error: 'Minutes per patient must be between 1 and 120.' });
      }

      const allowedStatuses = ['open', 'break', 'closed'];
      const status = body.status !== undefined ? body.status : state.doctor.status;
      if (!allowedStatuses.includes(status)) {
        return sendJson(res, 400, { error: 'Invalid clinic status.' });
      }

      if (typeof body.name === 'string' && body.name.trim()) {
        state.doctor.name = body.name.trim();
      }
      if (typeof body.specialty === 'string' && body.specialty.trim()) {
        state.doctor.specialty = body.specialty.trim();
      }

      state.doctor.shifts = nextShifts;
      state.doctor.slotMinutes = Math.round(slotMinutes);
      state.doctor.status = status;

      saveState(state);
      return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
    }

    if (pathname === '/api/admin/queue/next' && req.method === 'POST') {
      if (!isAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        // Optional body
      }
      const shift = SHIFTS.includes(body.shift) ? body.shift : 'morning';

      const currentServing = state.appointments.find((a) => a.shift === shift && a.status === 'serving');
      if (currentServing) {
        currentServing.status = 'done';
      }
      const nextWaiting = state.appointments.find((a) => a.shift === shift && a.status === 'waiting');
      if (nextWaiting) {
        nextWaiting.status = 'serving';
      }
      state.doctor.shifts[shift].hold = false;
      saveState(state);
      return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
    }

    if (pathname === '/api/admin/queue/timing' && req.method === 'POST') {
      if (!isAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const shift = SHIFTS.includes(body.shift) ? body.shift : 'morning';
      const shiftCfg = state.doctor.shifts[shift];

      if (body.deltaMinutes !== undefined) {
        const delta = Number(body.deltaMinutes);
        if (!Number.isFinite(delta) || delta < -120 || delta > 120) {
          return sendJson(res, 400, { error: 'Invalid time adjustment.' });
        }
        shiftCfg.offsetMinutes = Math.max(-180, Math.min(180, (shiftCfg.offsetMinutes || 0) + Math.round(delta)));
      }
      if (body.resetOffset) {
        shiftCfg.offsetMinutes = 0;
      }
      if (body.hold !== undefined) {
        shiftCfg.hold = Boolean(body.hold);
      }

      saveState(state);
      return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
    }

    if (pathname === '/api/admin/queue/reset' && req.method === 'POST') {
      if (!isAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        // Optional body
      }
      const shift = body.shift;
      state.date = getTodayDateString();
      if (SHIFTS.includes(shift)) {
        state.nextQueueNumber[shift] = 1;
        state.appointments = state.appointments.filter((a) => a.shift !== shift);
      } else {
        state.nextQueueNumber = { morning: 1, evening: 1 };
        state.appointments = [];
      }
      saveState(state);
      return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
    }

    const apptMatch = pathname.match(/^\/api\/admin\/appointments\/([^/]+)$/);
    if (apptMatch && req.method === 'PATCH') {
      if (!isAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const id = decodeURIComponent(apptMatch[1]);
      const appt = state.appointments.find((a) => a.id === id);
      if (!appt) {
        return sendJson(res, 404, { error: 'Appointment not found.' });
      }
      const allowed = ['waiting', 'serving', 'done', 'cancelled'];
      if (!allowed.includes(body.status)) {
        return sendJson(res, 400, { error: 'Invalid status.' });
      }
      if (body.status === 'serving') {
        for (const other of state.appointments) {
          if (other.id !== appt.id && other.shift === appt.shift && other.status === 'serving') {
            other.status = 'done';
          }
        }
      }
      appt.status = body.status;
      saveState(state);
      return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
    }

    if (req.method === 'GET') {
      const requestedPath = pathname === '/' ? '/index.html' : pathname;
      const safePath = path.normalize(requestedPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(PUBLIC_DIR, safePath);
      if (fullPath.startsWith(PUBLIC_DIR) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath);
        res.writeHead(200, { 'Content-Type': getContentType(fullPath) });
        res.end(content);
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  const server = http.createServer(handleRequest);

  return { server, handleRequest, computeQueueDetails };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createApp();
  server.listen(port, () => {
    console.log(`Hospital Queue App listening on http://localhost:${port}`);
  });
}

let defaultHandler;
function vercelHandler(req, res) {
  if (!defaultHandler) {
    defaultHandler = createApp().handleRequest;
  }
  return defaultHandler(req, res);
}

vercelHandler.createApp = createApp;
vercelHandler.computeQueueDetails = computeQueueDetails;
vercelHandler.parseTimeToMinutes = parseTimeToMinutes;
vercelHandler.formatMinutesTo12h = formatMinutesTo12h;
vercelHandler.formatMinutesTo24h = formatMinutesTo24h;

module.exports = vercelHandler;
