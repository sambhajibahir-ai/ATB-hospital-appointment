const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createApp,
  computeQueueDetails,
  parseTimeToMinutes,
  formatMinutesTo12h,
  formatMinutesTo24h,
} = require('./server');

function setupTestServer(fixedNowMinutes = 8 * 60) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clinic-test-'));
  const dataPath = path.join(tmpDir, 'tenants.json');
  const { server } = createApp({
    dataPath,
    nowProvider: () => fixedNowMinutes,
  });
  return { server, tmpDir };
}

async function requestJson(baseUrl, route, options = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const body = await res.json();
  return { status: res.status, body };
}

test('unit: time parsing, formatting, and beyondShift calculation', () => {
  assert.equal(parseTimeToMinutes('00:00'), 0);
  assert.equal(parseTimeToMinutes('09:30'), 570);
  assert.equal(parseTimeToMinutes('23:59'), 1439);
  assert.equal(parseTimeToMinutes('24:00'), null);
  assert.equal(parseTimeToMinutes('9:00'), null);
  assert.equal(parseTimeToMinutes(null), null);

  assert.equal(formatMinutesTo12h(0), '12:00 AM');
  assert.equal(formatMinutesTo12h(720), '12:00 PM');
  assert.equal(formatMinutesTo12h(785), '1:05 PM');
  assert.equal(formatMinutesTo24h(785), '13:05');

  const details = computeQueueDetails(
    {
      slug: 'test',
      active: true,
      date: '2026-12-27',
      nextQueueNumber: { morning: 4, evening: 1 },
      doctor: {
        name: 'Dr. Test',
        specialty: 'GP',
        slotMinutes: 30,
        status: 'open',
        shifts: {
          morning: { label: 'Morning', start: '09:00', end: '10:00', enabled: true, offsetMinutes: 0, hold: false },
          evening: { label: 'Evening', start: '17:00', end: '21:00', enabled: true, offsetMinutes: 0, hold: false },
        },
      },
      appointments: [
        { id: '1', shift: 'morning', queueNumber: 1, name: 'A', status: 'cancelled' },
        { id: '2', shift: 'morning', queueNumber: 2, name: 'B', status: 'waiting' },
        { id: '3', shift: 'morning', queueNumber: 3, name: 'C', status: 'waiting' },
        { id: '4', shift: 'morning', queueNumber: 4, name: 'D', status: 'waiting' },
      ],
    },
    8 * 60,
  );

  // Cancelled #1 does not consume a slot; #2 starts at 9:00 AM, #3 at 9:30 AM, #4 at 10:00 AM (beyondShift)
  assert.equal(details.shifts.morning.appointments[0].approxTime, null);
  assert.equal(details.shifts.morning.appointments[1].approxTime, '9:00 AM');
  assert.equal(details.shifts.morning.appointments[1].beyondShift, false);
  assert.equal(details.shifts.morning.appointments[2].approxTime, '9:30 AM');
  assert.equal(details.shifts.morning.appointments[3].approxTime, '10:00 AM');
  assert.equal(details.shifts.morning.appointments[3].beyondShift, true);
});

test('integration: morning/evening queues, timing controls, consistency, validation, and multi-tenancy', async () => {
  const { server, tmpDir } = setupTestServer(8 * 60);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Booking validation
    const badName = await requestJson(baseUrl, '/api/appointments', {
      method: 'POST',
      body: JSON.stringify({ shift: 'morning', name: 'A', phone: '9876543210' }),
    });
    assert.equal(badName.status, 400);

    const badPhone = await requestJson(baseUrl, '/api/appointments', {
      method: 'POST',
      body: JSON.stringify({ shift: 'morning', name: 'Alice', phone: '123' }),
    });
    assert.equal(badPhone.status, 400);

    // 2. Book 2 Morning patients and 2 Evening patients
    const m1 = await requestJson(baseUrl, '/api/appointments', {
      method: 'POST',
      body: JSON.stringify({ shift: 'morning', name: 'Alice', phone: '9876543210' }),
    });
    assert.equal(m1.status, 201);
    assert.equal(m1.body.appointment.queueNumber, 1);
    assert.equal(m1.body.appointment.approxTime, '9:00 AM');

    const m2 = await requestJson(baseUrl, '/api/appointments', {
      method: 'POST',
      body: JSON.stringify({ shift: 'morning', name: 'Bob', phone: '9876543211' }),
    });
    assert.equal(m2.status, 201);
    assert.equal(m2.body.appointment.queueNumber, 2);
    assert.equal(m2.body.appointment.approxTime, '9:10 AM');

    const e1 = await requestJson(baseUrl, '/api/appointments', {
      method: 'POST',
      body: JSON.stringify({ shift: 'evening', name: 'Charlie', phone: '9876543212' }),
    });
    assert.equal(e1.status, 201);
    assert.equal(e1.body.appointment.queueNumber, 1);
    assert.equal(e1.body.appointment.approxTime, '5:00 PM');

    const e2 = await requestJson(baseUrl, '/api/appointments', {
      method: 'POST',
      body: JSON.stringify({ shift: 'evening', name: 'Diana', phone: '9876543213' }),
    });
    assert.equal(e2.status, 201);
    assert.equal(e2.body.appointment.queueNumber, 2);
    assert.equal(e2.body.appointment.approxTime, '5:10 PM');

    // 3. Unauthorized & invalid admin shift updates
    const unauth = await requestJson(baseUrl, '/api/admin/shift', {
      method: 'PUT',
      body: JSON.stringify({ shifts: { evening: { start: '18:00', end: '22:00' } } }),
    });
    assert.equal(unauth.status, 401);

    const invalidShiftOrder = await requestJson(baseUrl, '/api/admin/shift', {
      method: 'PUT',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ shifts: { evening: { start: '21:00', end: '18:00' } } }),
    });
    assert.equal(invalidShiftOrder.status, 400);

    const invalidSlotMins = await requestJson(baseUrl, '/api/admin/shift', {
      method: 'PUT',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ slotMinutes: 0 }),
    });
    assert.equal(invalidSlotMins.status, 400);

    // 4. Valid shift update
    const shiftUpdate = await requestJson(baseUrl, '/api/admin/shift', {
      method: 'PUT',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({
        slotMinutes: 10,
        shifts: {
          morning: { start: '09:00', end: '13:00', enabled: true },
          evening: { start: '18:00', end: '22:00', enabled: true },
        },
      }),
    });
    assert.equal(shiftUpdate.status, 200);
    assert.equal(shiftUpdate.body.shifts.morning.appointments[0].approxTime, '9:00 AM');
    assert.equal(shiftUpdate.body.shifts.evening.appointments[0].approxTime, '6:00 PM');
    assert.equal(shiftUpdate.body.shifts.evening.appointments[1].approxTime, '6:10 PM');

    // 5. Patient /api/status and Admin /api/admin/status consistency
    const publicStatus = await requestJson(baseUrl, '/api/status');
    const adminStatus = await requestJson(baseUrl, '/api/admin/status', {
      headers: { 'x-admin-pin': 'Care@108' },
    });
    assert.equal(publicStatus.status, 200);
    assert.equal(adminStatus.status, 200);
    assert.deepEqual(publicStatus.body.doctor, adminStatus.body.doctor);
    assert.deepEqual(publicStatus.body.shifts.morning.summary, adminStatus.body.shifts.morning.summary);
    assert.deepEqual(publicStatus.body.shifts.evening.summary, adminStatus.body.shifts.evening.summary);
    assert.equal(publicStatus.body.shifts.morning.appointments[0].phone, undefined);
    assert.equal(adminStatus.body.shifts.morning.appointments[0].phone, '9876543210');

    // 6. Call Next, Reduce timing, Hold/Resume, and per-appointment PATCH
    const nextEvening = await requestJson(baseUrl, '/api/admin/queue/next', {
      method: 'POST',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ shift: 'evening' }),
    });
    assert.equal(nextEvening.status, 200);
    assert.equal(nextEvening.body.shifts.evening.summary.nowServingQueueNumber, 1);
    assert.equal(nextEvening.body.shifts.morning.summary.nowServingQueueNumber, null);

    const reduced = await requestJson(baseUrl, '/api/admin/queue/timing', {
      method: 'POST',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ shift: 'morning', deltaMinutes: -5 }),
    });
    assert.equal(reduced.status, 200);
    assert.equal(reduced.body.shifts.morning.appointments[1].approxTime, '9:05 AM');

    const held = await requestJson(baseUrl, '/api/admin/queue/timing', {
      method: 'POST',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ shift: 'morning', hold: true }),
    });
    assert.equal(held.status, 200);
    assert.equal(held.body.doctor.shifts.morning.hold, true);

    const resumed = await requestJson(baseUrl, '/api/admin/queue/next', {
      method: 'POST',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ shift: 'morning' }),
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.doctor.shifts.morning.hold, false);

    // Cancel Evening #2 and verify Evening reset leaves Morning intact
    const badPatch = await requestJson(baseUrl, '/api/admin/appointments/nonexistent', {
      method: 'PATCH',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(badPatch.status, 404);

    const resetEvening = await requestJson(baseUrl, '/api/admin/queue/reset', {
      method: 'POST',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ shift: 'evening' }),
    });
    assert.equal(resetEvening.status, 200);
    assert.equal(resetEvening.body.shifts.evening.appointments.length, 0);
    assert.equal(resetEvening.body.shifts.morning.appointments.length, 2);

    // 7. Leads validation & capture
    const badLead = await requestJson(baseUrl, '/api/leads', {
      method: 'POST',
      body: JSON.stringify({ name: 'X', contact: '123' }),
    });
    assert.equal(badLead.status, 400);

    const leadRes = await requestJson(baseUrl, '/api/leads', {
      method: 'POST',
      body: JSON.stringify({ name: 'Dr. Patel', organization: 'City Care', contact: '9876500000', sourceSlug: 'dr-patel' }),
    });
    assert.equal(leadRes.status, 201);
    assert.equal(leadRes.body.lead.sourceSlug, 'dr-patel');

    // 8. Multi-tenant Super Admin & isolation
    const reservedSlug = await requestJson(baseUrl, '/api/super/tenants', {
      method: 'POST',
      headers: { 'x-super-key': 'ATB@Super108' },
      body: JSON.stringify({ slug: 'super-admin', doctorName: 'Bad', adminPin: 'Test@123' }),
    });
    assert.equal(reservedSlug.status, 400);

    const createTenant = await requestJson(baseUrl, '/api/super/tenants', {
      method: 'POST',
      headers: { 'x-super-key': 'ATB@Super108' },
      body: JSON.stringify({
        slug: 'dr-patel',
        doctorName: 'Dr. Patel',
        specialty: 'Pediatrician',
        adminPin: 'Patel@108',
        slotMinutes: 15,
      }),
    });
    assert.equal(createTenant.status, 201);

    const dupTenant = await requestJson(baseUrl, '/api/super/tenants', {
      method: 'POST',
      headers: { 'x-super-key': 'ATB@Super108' },
      body: JSON.stringify({ slug: 'dr-patel', doctorName: 'Dr. Patel' }),
    });
    assert.equal(dupTenant.status, 409);

    const patelBook = await requestJson(baseUrl, '/api/t/dr-patel/appointments', {
      method: 'POST',
      body: JSON.stringify({ shift: 'morning', name: 'Kid One', phone: '9000011111' }),
    });
    assert.equal(patelBook.status, 201);
    assert.equal(patelBook.body.appointment.queueNumber, 1);

    const crossAuth = await requestJson(baseUrl, '/api/t/dr-patel/admin/status', {
      headers: { 'x-admin-pin': 'Care@108' },
    });
    assert.equal(crossAuth.status, 401);

    const patelAuth = await requestJson(baseUrl, '/api/t/dr-patel/admin/status', {
      headers: { 'x-admin-pin': 'Patel@108' },
    });
    assert.equal(patelAuth.status, 200);

    const pauseTenant = await requestJson(baseUrl, '/api/super/tenants/dr-patel', {
      method: 'PATCH',
      headers: { 'x-super-key': 'ATB@Super108' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(pauseTenant.status, 200);

    const pausedStatus = await requestJson(baseUrl, '/api/t/dr-patel/status');
    assert.equal(pausedStatus.status, 403);

    const publicClinics = await requestJson(baseUrl, '/api/public/clinics');
    assert.equal(publicClinics.status, 200);
    assert.equal(publicClinics.body.clinics.some((c) => c.slug === 'dr-verma'), true);
    assert.equal(publicClinics.body.clinics.some((c) => c.slug === 'dr-patel'), false);

    // 9. Static UI & security checks
    for (const staticPath of ['/', '/dr-verma', '/dr-patel', '/inquiry', '/inquiry.html', '/super-admin', '/super-admin.html', '/atb-logo.svg', '/styles.css', '/app.js']) {
      const r = await fetch(`${baseUrl}${staticPath}`);
      assert.equal(r.status, 200, `Expected 200 for ${staticPath}`);
    }

    const landingHtml = await (await fetch(`${baseUrl}/`)).text();
    assert.equal(landingHtml.includes('Find Your Clinic'), true, 'Root / should serve ATB Care landing page');

    const clinicHtml = await (await fetch(`${baseUrl}/dr-verma`)).text();
    assert.equal(clinicHtml.includes('1234'), false, 'Default PIN must not appear in UI');
    assert.equal(clinicHtml.includes('Care@108'), false, 'Admin password must not appear in UI');
    assert.equal(clinicHtml.includes('password-toggle'), true, 'Password eye toggle must exist');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
