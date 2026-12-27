const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_DATA_PATH = process.env.VERCEL
  ? path.join('/tmp', 'tenants.json')
  : path.join(__dirname, 'data', 'tenants.json');
const DEFAULT_LEADS_PATH = process.env.VERCEL
  ? path.join('/tmp', 'leads.json')
  : path.join(__dirname, 'data', 'leads.json');
const DEFAULT_TENANT_SLUG = 'dr-verma';
const SHIFTS = ['morning', 'evening'];
const RESERVED_SLUGS = new Set(['api', 'public', 'inquiry', 'super-admin', 'health']);

function getTodayDateString() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function sanitizeSlug(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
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

function createDefaultTenant(slug = DEFAULT_TENANT_SLUG, overrides = {}) {
  return {
    slug,
    active: overrides.active !== undefined ? Boolean(overrides.active) : true,
    createdAt: overrides.createdAt || new Date().toISOString(),
    doctor: {
      name: overrides.name || (slug === DEFAULT_TENANT_SLUG ? 'Dr. Verma' : 'Dr. Clinic'),
      specialty: overrides.specialty || 'General Physician',
      slotMinutes: Number(overrides.slotMinutes) > 0 ? Number(overrides.slotMinutes) : 10,
      status: 'open',
      adminPin: overrides.adminPin || process.env.ADMIN_PIN || 'Care@108',
      shifts: {
        morning: {
          label: 'Morning',
          start: overrides.morningStart || '09:00',
          end: overrides.morningEnd || '13:00',
          enabled: true,
          offsetMinutes: 0,
          hold: false,
        },
        evening: {
          label: 'Evening',
          start: overrides.eveningStart || '17:00',
          end: overrides.eveningEnd || '21:00',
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

function normalizeTenantState(slug, parsed = {}) {
  const def = createDefaultTenant(slug);
  const parsedDoc = parsed.doctor || {};
  const parsedShifts = parsedDoc.shifts || {};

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
    slug,
    active: parsed.active !== undefined ? Boolean(parsed.active) : true,
    createdAt: parsed.createdAt || def.createdAt,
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
    tenant: {
      slug: state.slug || DEFAULT_TENANT_SLUG,
      active: state.active !== undefined ? Boolean(state.active) : true,
    },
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

function createStore(options = {}) {
  const dataPath = options.dataPath || DEFAULT_DATA_PATH;
  const leadsPath = options.leadsPath || path.join(path.dirname(dataPath), 'leads.json');
  const redisUrl = options.redisUrl ?? (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '');
  const redisToken = options.redisToken ?? (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '');
  const useRedis = Boolean(redisUrl && redisToken);

  async function redisCommand(cmdParts) {
    const res = await fetch(redisUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redisToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmdParts),
    });
    if (!res.ok) {
      throw new Error(`Redis error ${res.status}`);
    }
    const json = await res.json();
    return json.result;
  }

  function loadAllLocalTenants() {
    try {
      if (fs.existsSync(dataPath)) {
        const parsed = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch {
      // Fall back to default
    }
    const initial = { [DEFAULT_TENANT_SLUG]: createDefaultTenant(DEFAULT_TENANT_SLUG) };
    saveAllLocalTenants(initial);
    return initial;
  }

  function saveAllLocalTenants(all) {
    fs.mkdirSync(path.dirname(dataPath), { recursive: true });
    fs.writeFileSync(dataPath, JSON.stringify(all, null, 2), 'utf8');
  }

  function loadLocalLeads() {
    try {
      if (fs.existsSync(leadsPath)) {
        const parsed = JSON.parse(fs.readFileSync(leadsPath, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch {
      // Ignore
    }
    return [];
  }

  function saveLocalLeads(leads) {
    fs.mkdirSync(path.dirname(leadsPath), { recursive: true });
    fs.writeFileSync(leadsPath, JSON.stringify(leads, null, 2), 'utf8');
  }

  return {
    async getTenant(slug) {
      if (useRedis) {
        const raw = await redisCommand(['GET', `clinic:tenant:${slug}`]);
        if (!raw) {
          if (slug === DEFAULT_TENANT_SLUG) {
            const def = createDefaultTenant(DEFAULT_TENANT_SLUG);
            await redisCommand(['SET', `clinic:tenant:${slug}`, JSON.stringify(def)]);
            await redisCommand(['SADD', 'clinic:tenants:index', slug]);
            return def;
          }
          return null;
        }
        return normalizeTenantState(slug, JSON.parse(raw));
      }

      const all = loadAllLocalTenants();
      if (!all[slug]) {
        if (slug === DEFAULT_TENANT_SLUG) {
          all[slug] = createDefaultTenant(DEFAULT_TENANT_SLUG);
          saveAllLocalTenants(all);
          return all[slug];
        }
        return null;
      }
      return normalizeTenantState(slug, all[slug]);
    },

    async saveTenant(slug, tenantState) {
      if (useRedis) {
        await redisCommand(['SET', `clinic:tenant:${slug}`, JSON.stringify(tenantState)]);
        await redisCommand(['SADD', 'clinic:tenants:index', slug]);
        return;
      }
      const all = loadAllLocalTenants();
      all[slug] = tenantState;
      saveAllLocalTenants(all);
    },

    async listTenants() {
      if (useRedis) {
        const slugs = (await redisCommand(['SMEMBERS', 'clinic:tenants:index'])) || [];
        if (!slugs.includes(DEFAULT_TENANT_SLUG)) {
          await this.getTenant(DEFAULT_TENANT_SLUG);
          slugs.push(DEFAULT_TENANT_SLUG);
        }
        const results = [];
        for (const s of slugs) {
          const t = await this.getTenant(s);
          if (t) results.push(t);
        }
        return results;
      }
      const all = loadAllLocalTenants();
      return Object.keys(all).map((s) => normalizeTenantState(s, all[s]));
    },

    async getLeads() {
      if (useRedis) {
        const raw = await redisCommand(['GET', 'clinic:leads']);
        return raw ? JSON.parse(raw) : [];
      }
      return loadLocalLeads();
    },

    async addLead(lead) {
      const leads = await this.getLeads();
      leads.push(lead);
      if (useRedis) {
        await redisCommand(['SET', 'clinic:leads', JSON.stringify(leads)]);
      } else {
        saveLocalLeads(leads);
      }
      return leads;
    },
  };
}

function parseApiRoute(pathname) {
  // Multi-tenant route: /api/t/<slug>/<rest>
  const tenantMatch = pathname.match(/^\/api\/t\/([^/]+)(\/.*)$/);
  if (tenantMatch) {
    return {
      slug: sanitizeSlug(decodeURIComponent(tenantMatch[1])),
      subpath: tenantMatch[2],
    };
  }
  // Legacy / default tenant route: /api/...
  return {
    slug: DEFAULT_TENANT_SLUG,
    subpath: pathname.slice(4) || '/',
  };
}

function createApp(options = {}) {
  const store = createStore(options);
  const nowProvider = options.nowProvider || getCurrentMinutesOfDay;
  const superAdminKey = options.superAdminKey || process.env.SUPER_ADMIN_KEY || 'ATB@Super108';

  function isAdminAuthorized(req, tenantState, bodyPin) {
    const headerPin = req.headers['x-admin-pin'];
    const pin = typeof headerPin === 'string' ? headerPin : bodyPin;
    return typeof pin === 'string' && pin === tenantState.doctor.adminPin;
  }

  function isSuperAdminAuthorized(req, bodyKey) {
    const headerKey = req.headers['x-super-key'];
    const key = typeof headerKey === 'string' ? headerKey : bodyKey;
    return typeof key === 'string' && key === superAdminKey;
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

    if (pathname === '/api/public/clinics' && req.method === 'GET') {
      const tenants = await store.listTenants();
      const clinics = tenants
        .filter((t) => t.active)
        .map((t) => ({
          slug: t.slug,
          doctorName: t.doctor.name,
          specialty: t.doctor.specialty,
          status: t.doctor.status,
        }));
      return sendJson(res, 200, { clinics });
    }

    // Lead capture (shared across platform)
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
      const sourceSlug = typeof body.sourceSlug === 'string' ? sanitizeSlug(body.sourceSlug) : DEFAULT_TENANT_SLUG;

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
        sourceSlug,
        createdAt: new Date().toISOString(),
      };
      await store.addLead(lead);
      return sendJson(res, 201, { ok: true, lead });
    }

    // Super Admin routes (ATB Software tenant management & leads)
    if (pathname === '/api/super/login' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      if (!isSuperAdminAuthorized(req, body.key)) {
        return sendJson(res, 401, { error: 'Invalid Super Admin key.' });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/super/overview' && req.method === 'GET') {
      if (!isSuperAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      const [tenants, leads] = await Promise.all([store.listTenants(), store.getLeads()]);
      return sendJson(res, 200, {
        tenants: tenants.map((t) => ({
          slug: t.slug,
          active: t.active,
          doctorName: t.doctor.name,
          specialty: t.doctor.specialty,
          status: t.doctor.status,
          appointmentCount: t.appointments.length,
          createdAt: t.createdAt,
        })),
        leads,
      });
    }

    if (pathname === '/api/super/tenants' && req.method === 'POST') {
      if (!isSuperAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const slug = sanitizeSlug(body.slug);
      if (!slug || slug.length < 2 || RESERVED_SLUGS.has(slug)) {
        return sendJson(res, 400, { error: 'Please provide a valid clinic URL slug (e.g. dr-patel).' });
      }
      const existing = await store.getTenant(slug);
      if (existing) {
        return sendJson(res, 409, { error: `Clinic "${slug}" already exists.` });
      }
      const name = typeof body.doctorName === 'string' ? body.doctorName.trim() : '';
      if (!name || name.length < 2) {
        return sendJson(res, 400, { error: 'Please provide a doctor or clinic name.' });
      }
      const tenant = createDefaultTenant(slug, {
        name,
        specialty: typeof body.specialty === 'string' && body.specialty.trim() ? body.specialty.trim() : 'General Physician',
        adminPin: typeof body.adminPin === 'string' && body.adminPin.trim() ? body.adminPin.trim() : 'Care@108',
        slotMinutes: Number(body.slotMinutes) > 0 ? Number(body.slotMinutes) : 10,
      });
      await store.saveTenant(slug, tenant);
      return sendJson(res, 201, { ok: true, tenant: { slug: tenant.slug, doctorName: tenant.doctor.name, active: tenant.active } });
    }

    const superTenantMatch = pathname.match(/^\/api\/super\/tenants\/([^/]+)$/);
    if (superTenantMatch && req.method === 'PATCH') {
      if (!isSuperAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized.' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const slug = sanitizeSlug(decodeURIComponent(superTenantMatch[1]));
      const tenant = await store.getTenant(slug);
      if (!tenant) {
        return sendJson(res, 404, { error: 'Clinic not found.' });
      }
      if (body.active !== undefined) {
        tenant.active = Boolean(body.active);
      }
      if (typeof body.adminPin === 'string' && body.adminPin.trim()) {
        tenant.doctor.adminPin = body.adminPin.trim();
      }
      await store.saveTenant(slug, tenant);
      return sendJson(res, 200, { ok: true, slug: tenant.slug, active: tenant.active });
    }

    // Tenant-scoped API routes (/api/t/:slug/* or legacy /api/* -> dr-verma)
    if (pathname.startsWith('/api/')) {
      const { slug, subpath } = parseApiRoute(pathname);
      if (!slug) {
        return sendJson(res, 400, { error: 'Invalid clinic identifier.' });
      }
      const state = await store.getTenant(slug);
      if (!state) {
        return sendJson(res, 404, { error: 'Clinic not found.' });
      }
      if (!state.active && !subpath.startsWith('/admin')) {
        return sendJson(res, 403, { error: 'This clinic page is currently paused.' });
      }

      if (subpath === '/status' && req.method === 'GET') {
        const details = computeQueueDetails(state, nowProvider());
        return sendJson(res, 200, redactPublicDetails(details));
      }

      if (subpath === '/appointments' && req.method === 'POST') {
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
        await store.saveTenant(slug, state);

        const details = computeQueueDetails(state, nowProvider());
        const booked = details.shifts[shift].appointments.find((a) => a.id === appointment.id);
        return sendJson(res, 201, {
          appointment: booked,
          summary: details.shifts[shift].summary,
          doctor: details.doctor,
        });
      }

      if (subpath === '/appointments/lookup' && req.method === 'GET') {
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

      if (subpath === '/admin/leads' && req.method === 'GET') {
        if (!isAdminAuthorized(req, state)) {
          return sendJson(res, 401, { error: 'Unauthorized.' });
        }
        const leads = await store.getLeads();
        return sendJson(res, 200, { leads });
      }

      if (subpath === '/admin/login' && req.method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        if (!isAdminAuthorized(req, state, body.pin)) {
          return sendJson(res, 401, { error: 'Invalid admin password.' });
        }
        return sendJson(res, 200, { ok: true });
      }

      if (subpath === '/admin/status' && req.method === 'GET') {
        if (!isAdminAuthorized(req, state)) {
          return sendJson(res, 401, { error: 'Unauthorized.' });
        }
        return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
      }

      if (subpath === '/admin/shift' && req.method === 'PUT') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        if (!isAdminAuthorized(req, state, body.pin)) {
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

        await store.saveTenant(slug, state);
        return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
      }

      if (subpath === '/admin/queue/next' && req.method === 'POST') {
        if (!isAdminAuthorized(req, state)) {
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
        await store.saveTenant(slug, state);
        return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
      }

      if (subpath === '/admin/queue/timing' && req.method === 'POST') {
        if (!isAdminAuthorized(req, state)) {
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

        await store.saveTenant(slug, state);
        return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
      }

      if (subpath === '/admin/queue/reset' && req.method === 'POST') {
        if (!isAdminAuthorized(req, state)) {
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
        await store.saveTenant(slug, state);
        return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
      }

      const apptMatch = subpath.match(/^\/admin\/appointments\/([^/]+)$/);
      if (apptMatch && req.method === 'PATCH') {
        if (!isAdminAuthorized(req, state)) {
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
        await store.saveTenant(slug, state);
        return sendJson(res, 200, computeQueueDetails(state, nowProvider()));
      }

      return sendJson(res, 404, { error: 'Not found' });
    }

    // Static files & tenant path fallback
    if (req.method === 'GET') {
      const cleanAliases = {
        '/': '/landing.html',
        '/inquiry': '/inquiry.html',
        '/super-admin': '/super-admin.html',
      };
      const requestedPath = cleanAliases[pathname] || pathname;
      const safePath = path.normalize(requestedPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(PUBLIC_DIR, safePath);
      if (fullPath.startsWith(PUBLIC_DIR) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath);
        res.writeHead(200, { 'Content-Type': getContentType(fullPath) });
        res.end(content);
        return;
      }

      // Single-segment tenant slug path (e.g. /dr-patel) -> serve index.html
      if (/^\/[a-zA-Z0-9-]+$/.test(pathname)) {
        const indexPath = path.join(PUBLIC_DIR, 'index.html');
        if (fs.existsSync(indexPath)) {
          const content = fs.readFileSync(indexPath);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(content);
          return;
        }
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
