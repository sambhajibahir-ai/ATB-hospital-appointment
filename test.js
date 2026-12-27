const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./server');

function setupTestServer(fixedNowMinutes = 8 * 60) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clinic-test-'));
  const dataPath = path.join(tmpDir, 'clinic.json');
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

test('morning and evening shifts have separate queues, 10-min approx times, and independent admin shift control', async () => {
  const { server, tmpDir } = setupTestServer(8 * 60);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Book 2 Morning patients and 2 Evening patients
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

    // 2. Unauthorized admin shift update fails
    const unauth = await requestJson(baseUrl, '/api/admin/shift', {
      method: 'PUT',
      body: JSON.stringify({ shifts: { evening: { start: '18:00', end: '22:00' } } }),
    });
    assert.equal(unauth.status, 401);

    // 3. Admin changes Evening start to 18:00 (6:00 PM) and Morning stays 09:00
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

    // Verify Patient /api/status and Admin /api/admin/status return consistent data
    const publicStatus = await requestJson(baseUrl, '/api/status');
    const adminStatus = await requestJson(baseUrl, '/api/admin/status', {
      headers: { 'x-admin-pin': 'Care@108' },
    });
    assert.equal(publicStatus.status, 200);
    assert.equal(adminStatus.status, 200);
    assert.deepEqual(publicStatus.body.doctor, adminStatus.body.doctor);
    assert.deepEqual(publicStatus.body.shifts.morning.summary, adminStatus.body.shifts.morning.summary);
    assert.deepEqual(publicStatus.body.shifts.evening.summary, adminStatus.body.shifts.evening.summary);
    assert.equal(
      publicStatus.body.shifts.evening.appointments[0].approxTime,
      adminStatus.body.shifts.evening.appointments[0].approxTime,
    );
    assert.equal(publicStatus.body.shifts.morning.appointments[0].phone, undefined);

    // 4. Call Next on Evening shift does not affect Morning shift
    const nextEvening = await requestJson(baseUrl, '/api/admin/queue/next', {
      method: 'POST',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ shift: 'evening' }),
    });
    assert.equal(nextEvening.status, 200);
    assert.equal(nextEvening.body.shifts.evening.summary.nowServingQueueNumber, 1);
    assert.equal(nextEvening.body.shifts.morning.summary.nowServingQueueNumber, null);

    // 5. Lookup by phone
    const lookup = await requestJson(baseUrl, '/api/appointments/lookup?phone=9876543213');
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.appointments.length, 1);
    assert.equal(lookup.body.appointments[0].shift, 'evening');
    assert.equal(lookup.body.appointments[0].queueNumber, 2);

    // 6. Reduce timing by 5 mins on Morning shift (Bob moves from 9:10 AM to 9:05 AM)
    const reduced = await requestJson(baseUrl, '/api/admin/queue/timing', {
      method: 'POST',
      headers: { 'x-admin-pin': 'Care@108' },
      body: JSON.stringify({ shift: 'morning', deltaMinutes: -5 }),
    });
    assert.equal(reduced.status, 200);
    assert.equal(reduced.body.doctor.shifts.morning.offsetMinutes, -5);
    assert.equal(reduced.body.shifts.morning.appointments[1].approxTime, '9:05 AM');

    // 7. Hold timing on Morning shift, then Call Next auto-resumes hold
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

    // 8. ATB Software lead capture and admin retrieval
    const leadRes = await requestJson(baseUrl, '/api/leads', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Dr. Patel',
        organization: 'City Care Clinic',
        contact: '9876500000',
      }),
    });
    assert.equal(leadRes.status, 201);
    assert.equal(leadRes.body.ok, true);

    const adminLeadsUnauth = await requestJson(baseUrl, '/api/admin/leads');
    assert.equal(adminLeadsUnauth.status, 401);

    const adminLeads = await requestJson(baseUrl, '/api/admin/leads', {
      headers: { 'x-admin-pin': 'Care@108' },
    });
    assert.equal(adminLeads.status, 200);
    assert.equal(adminLeads.body.leads.length, 1);
    assert.equal(adminLeads.body.leads[0].name, 'Dr. Patel');

    // 9. Multi-tenant Super Admin onboarding, isolation, and pause/activate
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
    assert.equal(createTenant.body.tenant.slug, 'dr-patel');

    const patelBook = await requestJson(baseUrl, '/api/t/dr-patel/appointments', {
      method: 'POST',
      body: JSON.stringify({ shift: 'morning', name: 'Kid One', phone: '9000011111' }),
    });
    assert.equal(patelBook.status, 201);
    assert.equal(patelBook.body.appointment.queueNumber, 1);
    assert.equal(patelBook.body.doctor.name, 'Dr. Patel');
    assert.equal(patelBook.body.doctor.slotMinutes, 15);

    // Cross-tenant admin isolation
    const crossAuth = await requestJson(baseUrl, '/api/t/dr-patel/admin/status', {
      headers: { 'x-admin-pin': 'Care@108' },
    });
    assert.equal(crossAuth.status, 401);

    const patelAuth = await requestJson(baseUrl, '/api/t/dr-patel/admin/status', {
      headers: { 'x-admin-pin': 'Patel@108' },
    });
    assert.equal(patelAuth.status, 200);
    assert.equal(patelAuth.body.shifts.morning.appointments.length, 1);

    // Pause tenant
    const pauseTenant = await requestJson(baseUrl, '/api/super/tenants/dr-patel', {
      method: 'PATCH',
      headers: { 'x-super-key': 'ATB@Super108' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(pauseTenant.status, 200);

    const pausedStatus = await requestJson(baseUrl, '/api/t/dr-patel/status');
    assert.equal(pausedStatus.status, 403);

    // Tenant HTML route
    const htmlRes = await fetch(`${baseUrl}/dr-patel`);
    assert.equal(htmlRes.status, 200);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
