function resolveTenantSlug() {
  const seg = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/')[0];
  if (!seg || seg === 'index.html') return 'dr-verma';
  return seg.toLowerCase();
}

const tenantSlug = resolveTenantSlug();

const state = {
  tenantSlug,
  activeTab: 'patient',
  patientShift: 'morning',
  adminShift: 'morning',
  adminPin: sessionStorage.getItem(`clinic_admin_pin_${tenantSlug}`) || '',
  myTicketId: localStorage.getItem(`clinic_my_ticket_id_${tenantSlug}`) || '',
  publicData: null,
  adminData: null,
};

function apiUrl(subpath) {
  return `/api/t/${encodeURIComponent(state.tenantSlug)}${subpath}`;
}

const els = {
  doctorName: document.getElementById('doctor-name'),
  doctorMeta: document.getElementById('doctor-meta'),
  statusBadge: document.getElementById('clinic-status-badge'),
  tabPatient: document.getElementById('tab-patient'),
  tabAdmin: document.getElementById('tab-admin'),
  patientView: document.getElementById('patient-view'),
  adminView: document.getElementById('admin-view'),

  patientShiftMorning: document.getElementById('patient-shift-morning'),
  patientShiftEvening: document.getElementById('patient-shift-evening'),
  morningTimeLabel: document.getElementById('morning-time-label'),
  eveningTimeLabel: document.getElementById('evening-time-label'),
  patientHoldBanner: document.getElementById('patient-hold-banner'),
  queueShiftHeading: document.getElementById('queue-shift-heading'),

  statNowServing: document.getElementById('stat-now-serving'),
  statWaiting: document.getElementById('stat-waiting'),
  statNextQueue: document.getElementById('stat-next-queue'),
  statNextTime: document.getElementById('stat-next-time'),
  slotMinsLabel: document.getElementById('slot-mins-label'),

  bookingForm: document.getElementById('booking-form'),
  patientName: document.getElementById('patient-name'),
  patientPhone: document.getElementById('patient-phone'),
  bookSubmitBtn: document.getElementById('book-submit-btn'),
  bookingError: document.getElementById('booking-error'),

  myTicketBox: document.getElementById('my-ticket-box'),
  clearTicketBtn: document.getElementById('clear-ticket-btn'),
  ticketShiftLabel: document.getElementById('ticket-shift-label'),
  ticketQueueNum: document.getElementById('ticket-queue-num'),
  ticketName: document.getElementById('ticket-name'),
  ticketApproxTime: document.getElementById('ticket-approx-time'),
  ticketStatusText: document.getElementById('ticket-status-text'),

  lookupForm: document.getElementById('lookup-form'),
  lookupInput: document.getElementById('lookup-input'),
  lookupResult: document.getElementById('lookup-result'),
  patientQueueList: document.getElementById('patient-queue-list'),

  adminLoginCard: document.getElementById('admin-login-card'),
  adminLoginForm: document.getElementById('admin-login-form'),
  adminPinInput: document.getElementById('admin-pin-input'),
  adminLoginError: document.getElementById('admin-login-error'),
  adminDashboard: document.getElementById('admin-dashboard'),
  adminPanelQueue: document.getElementById('admin-panel-queue'),
  adminPanelShift: document.getElementById('admin-panel-shift'),
  adminShiftCard: document.getElementById('admin-shift-card'),
  adminQueueCard: document.getElementById('admin-queue-card'),

  shiftForm: document.getElementById('shift-form'),
  adminDocName: document.getElementById('admin-doc-name'),
  adminDocSpecialty: document.getElementById('admin-doc-specialty'),
  adminMorningEnabled: document.getElementById('admin-morning-enabled'),
  adminMorningStart: document.getElementById('admin-morning-start'),
  adminMorningEnd: document.getElementById('admin-morning-end'),
  adminEveningEnabled: document.getElementById('admin-evening-enabled'),
  adminEveningStart: document.getElementById('admin-evening-start'),
  adminEveningEnd: document.getElementById('admin-evening-end'),
  adminSlotMins: document.getElementById('admin-slot-mins'),
  adminClinicStatus: document.getElementById('admin-clinic-status'),
  shiftFeedback: document.getElementById('shift-feedback'),
  shiftError: document.getElementById('shift-error'),

  adminTabMorning: document.getElementById('admin-tab-morning'),
  adminTabEvening: document.getElementById('admin-tab-evening'),
  adminTimingBadge: document.getElementById('admin-timing-badge'),
  reduceTimeBtn: document.getElementById('reduce-time-btn'),
  addTimeBtn: document.getElementById('add-time-btn'),
  resetOffsetBtn: document.getElementById('reset-offset-btn'),
  holdTimingBtn: document.getElementById('hold-timing-btn'),
  callNextBtn: document.getElementById('call-next-btn'),
  resetQueueBtn: document.getElementById('reset-queue-btn'),
  adminQueueList: document.getElementById('admin-queue-list'),
};

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.adminPin) {
    headers['x-admin-pin'] = state.adminPin;
  }
  const res = await fetch(url, { cache: 'no-store', ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Request failed');
    err.status = res.status;
    throw err;
  }
  return data;
}

function switchTab(tab) {
  state.activeTab = tab;
  const isPatient = tab === 'patient';
  els.tabPatient.classList.toggle('active', isPatient);
  els.tabAdmin.classList.toggle('active', !isPatient);
  els.tabPatient.setAttribute('aria-selected', String(isPatient));
  els.tabAdmin.setAttribute('aria-selected', String(!isPatient));
  els.patientView.hidden = !isPatient;
  els.adminView.hidden = isPatient;

  if (!isPatient && state.adminPin) {
    loadAdminStatus();
  } else {
    loadPublicStatus();
  }
}

function setPatientShift(shift) {
  state.patientShift = shift;
  els.patientShiftMorning.classList.toggle('active', shift === 'morning');
  els.patientShiftEvening.classList.toggle('active', shift === 'evening');
  const radio = els.bookingForm.querySelector(`input[name="booking-shift"][value="${shift}"]`);
  if (radio) radio.checked = true;
  if (state.publicData) {
    renderPatientView(state.publicData);
  }
}

function setAdminShift(shift) {
  state.adminShift = shift;
  els.adminTabMorning.classList.toggle('active', shift === 'morning');
  els.adminTabEvening.classList.toggle('active', shift === 'evening');
  if (state.adminData) {
    renderAdminView(state.adminData);
  }
}

function renderHeader(doctor) {
  els.doctorName.textContent = doctor.name;
  els.doctorMeta.textContent = `${doctor.specialty} • ${doctor.slotMinutes} min / patient`;
  els.slotMinsLabel.textContent = doctor.slotMinutes;

  const statusMap = {
    open: { label: 'Open', cls: 'status-open' },
    break: { label: 'On Break', cls: 'status-break' },
    closed: { label: 'Closed', cls: 'status-closed' },
  };
  const info = statusMap[doctor.status] || statusMap.open;
  els.statusBadge.textContent = info.label;
  els.statusBadge.className = `status-pill ${info.cls}`;
}

function renderPatientView(data) {
  renderHeader(data.doctor);

  const mCfg = data.doctor.shifts.morning;
  const eCfg = data.doctor.shifts.evening;
  els.morningTimeLabel.textContent = mCfg.enabled
    ? `${mCfg.startFormatted} – ${mCfg.endFormatted}`
    : 'Closed';
  els.eveningTimeLabel.textContent = eCfg.enabled
    ? `${eCfg.startFormatted} – ${eCfg.endFormatted}`
    : 'Closed';

  const shiftKey = state.patientShift;
  const shiftCfg = data.doctor.shifts[shiftKey];
  const shiftData = data.shifts[shiftKey];
  const s = shiftData.summary;

  els.queueShiftHeading.textContent = shiftCfg.label;
  els.patientHoldBanner.hidden = !shiftCfg.hold;
  els.statNowServing.textContent = s.nowServingQueueNumber ? `#${s.nowServingQueueNumber}` : '—';
  els.statWaiting.textContent = String(s.waitingCount);
  els.statNextQueue.textContent = `#${s.nextQueueNumber}`;

  if (data.doctor.status === 'closed') {
    els.statNextTime.textContent = 'Clinic closed';
  } else if (!shiftCfg.enabled) {
    els.statNextTime.textContent = `${shiftCfg.label} shift closed`;
  } else {
    els.statNextTime.textContent = `Approx. ${s.nextApproxTime}${s.nextBeyondShift ? ' (After shift)' : ''}`;
  }

  const selectedBookingShift = els.bookingForm.querySelector('input[name="booking-shift"]:checked')?.value || 'morning';
  const selectedBookingCfg = data.doctor.shifts[selectedBookingShift];
  els.bookSubmitBtn.disabled = data.doctor.status === 'closed' || !selectedBookingCfg.enabled;

  // Reflect closed shifts on radio options
  ['morning', 'evening'].forEach((k) => {
    const r = els.bookingForm.querySelector(`input[name="booking-shift"][value="${k}"]`);
    if (!r) return;
    const isEnabled = data.doctor.shifts[k].enabled;
    r.disabled = !isEnabled;
    const labelSpan = r.parentElement?.querySelector('span');
    if (labelSpan) {
      labelSpan.textContent = isEnabled ? data.doctor.shifts[k].label : `${data.doctor.shifts[k].label} (Closed)`;
    }
  });

  // Update Inquiry link with current clinic slug
  const inquiryLink = document.querySelector('.atb-inquiry-link');
  if (inquiryLink) {
    inquiryLink.href = `/inquiry.html?from=${encodeURIComponent(state.tenantSlug)}`;
  }

  // Find user's ticket across both shifts
  const allAppts = [
    ...data.shifts.morning.appointments,
    ...data.shifts.evening.appointments,
  ];
  const myTicket = allAppts.find((a) => a.id === state.myTicketId);
  if (myTicket) {
    els.myTicketBox.hidden = false;
    els.ticketShiftLabel.textContent = myTicket.shift === 'evening' ? 'Evening' : 'Morning';
    els.ticketQueueNum.textContent = `#${myTicket.queueNumber}`;
    els.ticketName.textContent = myTicket.name;
    els.ticketApproxTime.textContent = myTicket.approxTime || '—';

    const statusLabels = {
      waiting: `Waiting • Est. wait ${myTicket.estimatedWaitMinutes} min`,
      serving: 'With Doctor Now — Please proceed!',
      done: 'Consultation Completed',
      cancelled: 'Cancelled',
    };
    els.ticketStatusText.textContent = statusLabels[myTicket.status] || myTicket.status;
  } else {
    els.myTicketBox.hidden = true;
  }

  // Render queue list for selected shift
  const visible = shiftData.appointments.filter((a) => a.status === 'serving' || a.status === 'waiting');
  if (visible.length === 0) {
    els.patientQueueList.innerHTML = `<p class="empty-state">No patients waiting in ${escapeHtml(shiftCfg.label)} shift.</p>`;
    return;
  }

  els.patientQueueList.innerHTML = visible.map((a) => {
    const tagCls = a.status === 'serving' ? 'tag-serving' : 'tag-waiting';
    const statusLabel = a.status === 'serving' ? 'with doctor' : a.status;
    const beyondTag = a.beyondShift ? '<span class="tag tag-beyond">After Shift</span>' : '';
    return `
      <div class="queue-item ${a.status === 'serving' ? 'is-serving' : ''}">
        <div class="queue-left">
          <span class="q-badge">#${a.queueNumber}</span>
          <div>
            <div class="q-name">${escapeHtml(a.name)}</div>
            <div class="q-sub">Approx. ${escapeHtml(a.approxTime || '—')}</div>
          </div>
        </div>
        <div class="q-right">
          ${beyondTag}
          <span class="tag ${tagCls}">${escapeHtml(statusLabel)}</span>
        </div>
      </div>
    `;
  }).join('');
}

function renderAdminView(data) {
  renderHeader(data.doctor);
  els.adminLoginCard.hidden = true;
  els.adminDashboard.hidden = false;

  const activeEl = document.activeElement;
  if (!els.shiftForm.contains(activeEl)) {
    els.adminDocName.value = data.doctor.name;
    els.adminDocSpecialty.value = data.doctor.specialty;
    els.adminMorningEnabled.checked = data.doctor.shifts.morning.enabled;
    els.adminMorningStart.value = data.doctor.shifts.morning.start;
    els.adminMorningEnd.value = data.doctor.shifts.morning.end;
    els.adminEveningEnabled.checked = data.doctor.shifts.evening.enabled;
    els.adminEveningStart.value = data.doctor.shifts.evening.start;
    els.adminEveningEnd.value = data.doctor.shifts.evening.end;
    els.adminSlotMins.value = data.doctor.slotMinutes;
    els.adminClinicStatus.value = data.doctor.status;
  }

  const shiftCfg = data.doctor.shifts[state.adminShift];
  const offset = shiftCfg.offsetMinutes || 0;
  const isHold = Boolean(shiftCfg.hold);

  if (isHold) {
    els.adminTimingBadge.textContent = offset !== 0
      ? `ON HOLD (${offset > 0 ? '+' : ''}${offset}m)`
      : 'ON HOLD';
    els.adminTimingBadge.className = 'timing-badge is-hold';
    els.holdTimingBtn.textContent = 'Resume Timing';
  } else {
    els.adminTimingBadge.textContent = offset === 0
      ? 'On Schedule'
      : `${offset > 0 ? '+' : ''}${offset} min`;
    els.adminTimingBadge.className = 'timing-badge';
    els.holdTimingBtn.textContent = 'Hold Timing';
  }
  els.resetOffsetBtn.hidden = offset === 0;

  const list = data.shifts[state.adminShift].appointments;
  if (list.length === 0) {
    els.adminQueueList.innerHTML = `<p class="empty-state">No appointments in ${escapeHtml(state.adminShift)} shift yet.</p>`;
    return;
  }

  els.adminQueueList.innerHTML = list.map((a) => {
    const isActive = a.status === 'waiting' || a.status === 'serving';
    const statusLabel = a.status === 'serving' ? 'with doctor' : a.status;
    return `
      <div class="queue-item is-${escapeHtml(a.status)}">
        <div class="queue-left">
          <span class="q-badge">#${a.queueNumber}</span>
          <div>
            <div class="q-name">${escapeHtml(a.name)}</div>
            <div class="q-sub">${escapeHtml(a.phone)}${a.approxTime ? ` • Approx. ${escapeHtml(a.approxTime)}` : ''}</div>
          </div>
        </div>
        <div class="q-right">
          <span class="tag tag-${escapeHtml(a.status)}">${escapeHtml(statusLabel)}</span>
          ${isActive ? `
            ${a.status !== 'serving' ? `<button class="btn btn-ghost btn-sm" data-action="serving" data-id="${escapeHtml(a.id)}">Call In</button>` : ''}
            <button class="btn btn-primary btn-sm" data-action="done" data-id="${escapeHtml(a.id)}">Done</button>
            <button class="btn btn-danger btn-sm" data-action="cancelled" data-id="${escapeHtml(a.id)}">Cancel</button>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');
}

async function loadPublicStatus() {
  try {
    const data = await api(apiUrl('/status'));
    state.publicData = data;
    renderPatientView(data);
  } catch (err) {
    if (err.status === 404 || err.status === 403) {
      els.doctorName.textContent = err.status === 404 ? 'Clinic Not Found' : 'Clinic Paused';
      els.doctorMeta.textContent = err.message;
      els.bookSubmitBtn.disabled = true;
    }
    console.error(err);
  }
}

async function loadAdminStatus() {
  if (!state.adminPin) {
    els.adminLoginCard.hidden = false;
    els.adminDashboard.hidden = true;
    return;
  }
  try {
    const data = await api(apiUrl('/admin/status'));
    state.adminData = data;
    renderAdminView(data);
  } catch (err) {
    if (err.status === 401) {
      state.adminPin = '';
      sessionStorage.removeItem(`clinic_admin_pin_${state.tenantSlug}`);
      els.adminLoginCard.hidden = false;
      els.adminDashboard.hidden = true;
    }
  }
}

// Event Listeners
els.tabPatient.addEventListener('click', () => switchTab('patient'));
els.tabAdmin.addEventListener('click', () => switchTab('admin'));

els.patientShiftMorning.addEventListener('click', () => setPatientShift('morning'));
els.patientShiftEvening.addEventListener('click', () => setPatientShift('evening'));

els.bookingForm.querySelectorAll('input[name="booking-shift"]').forEach((radio) => {
  radio.addEventListener('change', (e) => {
    setPatientShift(e.target.value);
  });
});

els.adminTabMorning.addEventListener('click', () => setAdminShift('morning'));
els.adminTabEvening.addEventListener('click', () => setAdminShift('evening'));

function setAdminMobilePanel(panel) {
  const showQueue = panel === 'queue';
  els.adminPanelQueue.classList.toggle('active', showQueue);
  els.adminPanelShift.classList.toggle('active', !showQueue);
  els.adminPanelQueue.setAttribute('aria-selected', String(showQueue));
  els.adminPanelShift.setAttribute('aria-selected', String(!showQueue));
  els.adminQueueCard.classList.toggle('admin-panel-hidden-mobile', !showQueue);
  els.adminShiftCard.classList.toggle('admin-panel-hidden-mobile', showQueue);
}

els.adminPanelQueue.addEventListener('click', () => setAdminMobilePanel('queue'));
els.adminPanelShift.addEventListener('click', () => setAdminMobilePanel('shift'));

els.bookingForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.bookingError.hidden = true;
  const shift = els.bookingForm.querySelector('input[name="booking-shift"]:checked')?.value || 'morning';
  try {
    const res = await api(apiUrl('/appointments'), {
      method: 'POST',
      body: JSON.stringify({
        shift,
        name: els.patientName.value,
        phone: els.patientPhone.value,
      }),
    });
    state.myTicketId = res.appointment.id;
    localStorage.setItem(`clinic_my_ticket_id_${state.tenantSlug}`, res.appointment.id);
    els.patientName.value = '';
    els.patientPhone.value = '';
    setPatientShift(shift);
    await loadPublicStatus();
    els.myTicketBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    els.bookingError.textContent = err.message;
    els.bookingError.hidden = false;
  }
});

els.clearTicketBtn.addEventListener('click', () => {
  state.myTicketId = '';
  localStorage.removeItem(`clinic_my_ticket_id_${state.tenantSlug}`);
  els.myTicketBox.hidden = true;
  els.lookupResult.hidden = true;
});

document.querySelectorAll('.password-toggle').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = document.getElementById(btn.getAttribute('data-target'));
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    const eye = btn.querySelector('.icon-eye');
    const eyeOff = btn.querySelector('.icon-eye-off');
    if (eye) eye.hidden = show;
    if (eyeOff) eyeOff.hidden = !show;
  });
});

els.lookupForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = els.lookupInput.value.trim();
  if (!q) return;
  const isQueueNum = /^#?\d{1,4}$/.test(q);
  const param = isQueueNum
    ? `queueNumber=${encodeURIComponent(q.replace('#', ''))}&shift=${encodeURIComponent(state.patientShift)}`
    : `phone=${encodeURIComponent(q)}`;

  try {
    const data = await api(apiUrl(`/appointments/lookup?${param}`));
    if (data.appointments.length === 0) {
      els.lookupResult.textContent = 'No matching ticket found.';
      els.lookupResult.hidden = false;
      return;
    }
    const latest = data.appointments[data.appointments.length - 1];
    state.myTicketId = latest.id;
    localStorage.setItem(`clinic_my_ticket_id_${state.tenantSlug}`, latest.id);
    setPatientShift(latest.shift);
    els.lookupResult.textContent = `Loaded ${latest.shift} ticket #${latest.queueNumber} (${latest.name}).`;
    els.lookupResult.hidden = false;
    await loadPublicStatus();
  } catch (err) {
    els.lookupResult.textContent = err.message;
    els.lookupResult.hidden = false;
  }
});

els.adminLoginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.adminLoginError.hidden = true;
  const pin = els.adminPinInput.value.trim();
  try {
    await api(apiUrl('/admin/login'), {
      method: 'POST',
      body: JSON.stringify({ pin }),
    });
    state.adminPin = pin;
    sessionStorage.setItem(`clinic_admin_pin_${state.tenantSlug}`, pin);
    els.adminPinInput.value = '';
    await loadAdminStatus();
  } catch (err) {
    els.adminLoginError.textContent = err.message;
    els.adminLoginError.hidden = false;
  }
});

els.shiftForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.shiftFeedback.hidden = true;
  els.shiftError.hidden = true;
  try {
    const data = await api(apiUrl('/admin/shift'), {
      method: 'PUT',
      body: JSON.stringify({
        name: els.adminDocName.value,
        specialty: els.adminDocSpecialty.value,
        slotMinutes: Number(els.adminSlotMins.value),
        status: els.adminClinicStatus.value,
        shifts: {
          morning: {
            enabled: els.adminMorningEnabled.checked,
            start: els.adminMorningStart.value,
            end: els.adminMorningEnd.value,
          },
          evening: {
            enabled: els.adminEveningEnabled.checked,
            start: els.adminEveningStart.value,
            end: els.adminEveningEnd.value,
          },
        },
      }),
    });
    state.adminData = data;
    renderAdminView(data);
    els.shiftFeedback.textContent = 'Shift timings updated. All waiting times recalculated.';
    els.shiftFeedback.hidden = false;
  } catch (err) {
    els.shiftError.textContent = err.message;
    els.shiftError.hidden = false;
  }
});

els.callNextBtn.addEventListener('click', async () => {
  try {
    const data = await api(apiUrl('/admin/queue/next'), {
      method: 'POST',
      body: JSON.stringify({ shift: state.adminShift }),
    });
    state.adminData = data;
    renderAdminView(data);
  } catch (err) {
    alert(err.message);
  }
});

async function updateLiveTiming(payload) {
  try {
    const data = await api(apiUrl('/admin/queue/timing'), {
      method: 'POST',
      body: JSON.stringify({ shift: state.adminShift, ...payload }),
    });
    state.adminData = data;
    renderAdminView(data);
  } catch (err) {
    alert(err.message);
  }
}

els.reduceTimeBtn.addEventListener('click', () => updateLiveTiming({ deltaMinutes: -5 }));
els.addTimeBtn.addEventListener('click', () => updateLiveTiming({ deltaMinutes: 5 }));
els.resetOffsetBtn.addEventListener('click', () => updateLiveTiming({ resetOffset: true }));
els.holdTimingBtn.addEventListener('click', () => {
  const currentlyHeld = Boolean(state.adminData?.doctor?.shifts?.[state.adminShift]?.hold);
  updateLiveTiming({ hold: !currentlyHeld });
});

els.resetQueueBtn.addEventListener('click', async () => {
  if (!confirm(`Clear all appointments and reset ${state.adminShift} shift queue to #1?`)) return;
  try {
    const data = await api(apiUrl('/admin/queue/reset'), {
      method: 'POST',
      body: JSON.stringify({ shift: state.adminShift }),
    });
    state.adminData = data;
    renderAdminView(data);
  } catch (err) {
    alert(err.message);
  }
});

els.adminQueueList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const id = btn.getAttribute('data-id');
  const status = btn.getAttribute('data-action');
  try {
    const data = await api(apiUrl(`/admin/appointments/${encodeURIComponent(id)}`), {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
    state.adminData = data;
    renderAdminView(data);
  } catch (err) {
    alert(err.message);
  }
});

loadPublicStatus();
setInterval(() => {
  if (state.activeTab === 'patient') {
    loadPublicStatus();
  } else if (state.adminPin) {
    loadAdminStatus();
  }
}, 10000);
