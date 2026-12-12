// ============================================================
// SIPATEN — Tahap 1 Test Suite: Overnight Security Check-Out Flow (H+1)
// Verifies:
// 1. Friday Night (Shift II — Malam): inside checkout window vs expired missed checkout
// 2. Mon–Thu Night (Shift III): inside checkout window vs expired missed checkout
// 3. Weekend Sat–Sun Night (Shift II — Malam): inside checkout window vs expired missed checkout
// 4. Missed checkout displays status WITHOUT locking today's valid check-in
// 5. Old records preserved untouched
// ============================================================

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  resolveSecurityDashboardFlow,
  resolveSecurityShiftRecords,
} from '../src/lib/securityOvernightFlow.ts'
import {
  getAttendanceButtonState,
  checkAttendanceWindow,
  isCheckoutWindowExpired,
  isOvernightSecurityShift,
} from '../src/lib/scheduleEngine.ts'
import type { AttendanceRecord } from '../src/types/attendance.ts'

function createMasukRecord(overrides: Partial<AttendanceRecord>): AttendanceRecord {
  return {
    id: `masuk-${Math.random().toString(36).slice(2, 9)}`,
    employee_name: 'Petugas Security',
    normalized_name: 'petugas security',
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2_malam',
    work_date: '2026-12-11',
    recorded_at: '2026-12-11T19:05:00+07:00',
    scheduled_start: '19:00',
    scheduled_end: '19:30',
    attendance_status: 'tepat_waktu',
    late_minutes: 0,
    review_status: 'belum_diperiksa',
    created_at: '2026-12-11T19:05:00+07:00',
    updated_at: '2026-12-11T19:05:00+07:00',
    ...overrides,
  }
}

function createPulangRecord(overrides: Partial<AttendanceRecord>): AttendanceRecord {
  return {
    id: `pulang-${Math.random().toString(36).slice(2, 9)}`,
    employee_name: 'Petugas Security',
    normalized_name: 'petugas security',
    category: 'Security',
    attendance_type: 'pulang',
    shift: 'shift_2_malam',
    work_date: '2026-12-11',
    recorded_at: '2026-12-12T07:15:00+07:00',
    scheduled_start: '07:00',
    scheduled_end: '07:30',
    attendance_status: 'tepat_waktu',
    late_minutes: 0,
    review_status: 'belum_diperiksa',
    created_at: '2026-12-12T07:15:00+07:00',
    updated_at: '2026-12-12T07:15:00+07:00',
    ...overrides,
  }
}

// ─────────────────────────────────────────────────────────────
// 1. JUMAT MALAM (shift_2_malam) → SABTU PAGI (07.00–07.30 WIB)
// ─────────────────────────────────────────────────────────────
test('1. Jumat Malam (shift_2_malam) masih dalam jendela check-out Sabtu 07:15 WIB -> prioritas check-out', () => {
  const friMasuk = createMasukRecord({
    id: 'fri-in-1',
    shift: 'shift_2_malam',
    work_date: '2026-12-11',
    recorded_at: '2026-12-11T19:10:00+07:00',
  })

  const sat0715 = new Date('2026-12-12T07:15:00+07:00')
  const flow = resolveSecurityDashboardFlow([friMasuk], null, '2026-12-12', '2026-12-11', sat0715)

  assert.equal(flow.ongoingRecord?.id, 'fri-in-1')
  assert.equal(flow.targetShift, 'shift_2_malam')
  assert.equal(flow.todayRecords.masuk?.id, 'fri-in-1')
  assert.equal(flow.todayRecords.pulang, null)
  assert.equal(flow.missedOvernightInfo, null)

  const btn = getAttendanceButtonState('Security', { ...flow.todayRecords, istirahat: null }, flow.targetShift, '2026-12-11', sat0715)
  assert.equal(btn.status, 'can_pulang')
  assert.equal(checkAttendanceWindow('Security', 'pulang', 'shift_2_malam', '2026-12-11', sat0715), 'open')
})

test('2. Jumat Malam (shift_2_malam) sebelum jendela buka Sabtu 06:45 WIB -> waiting_pulang', () => {
  const friMasuk = createMasukRecord({
    id: 'fri-in-early',
    shift: 'shift_2_malam',
    work_date: '2026-12-11',
    recorded_at: '2026-12-11T19:05:00+07:00',
  })

  const sat0645 = new Date('2026-12-12T06:45:00+07:00')
  const flow = resolveSecurityDashboardFlow([friMasuk], null, '2026-12-12', '2026-12-11', sat0645)

  assert.equal(flow.ongoingRecord?.id, 'fri-in-early')
  assert.equal(flow.targetShift, 'shift_2_malam')
  const btn = getAttendanceButtonState('Security', { ...flow.todayRecords, istirahat: null }, flow.targetShift, '2026-12-11', sat0645)
  assert.equal(btn.status, 'waiting_pulang')
})

test('3. Jumat Malam (shift_2_malam) lewat jendela check-out Sabtu 08:15 WIB -> tampil Check-Out Terlewat & tidak kunci Shift I Sabtu', () => {
  const friMasuk = createMasukRecord({
    id: 'fri-in-missed',
    shift: 'shift_2_malam',
    work_date: '2026-12-11',
    recorded_at: '2026-12-11T19:05:00+07:00',
  })

  const sat0745 = new Date('2026-12-12T07:45:00+07:00') // window Shift I Sabtu (07:30-08:00) sedang aktif!
  assert.equal(isCheckoutWindowExpired('2026-12-11', 'shift_2_malam', sat0745), true)

  const flow = resolveSecurityDashboardFlow([friMasuk], null, '2026-12-12', '2026-12-11', sat0745)

  assert.equal(flow.ongoingRecord, null, 'Shift semalam yang sudah expired tidak boleh mengunci dashboard')
  assert.ok(flow.missedOvernightInfo, 'Harus menampilkan status Check-Out Terlewat')
  assert.equal(flow.missedOvernightInfo?.masuk.id, 'fri-in-missed')
  assert.equal(flow.missedOvernightInfo?.outStart, '07:00')
  assert.equal(flow.missedOvernightInfo?.outEnd, '07:30')

  // Harus tetap mengizinkan check-in Shift I Sabtu!
  assert.equal(flow.targetShift, 'shift_1')
  assert.equal(flow.todayRecords.masuk, null)
  const btnSat = getAttendanceButtonState('Security', { ...flow.todayRecords, istirahat: null }, flow.targetShift, '2026-12-12', sat0745)
  assert.equal(btnSat.status, 'can_masuk', 'Shift I Sabtu harus bisa check-in tanpa terkunci')
})

// ─────────────────────────────────────────────────────────────
// 2. SENIN–KAMIS SHIFT III (shift_3) → H+1 PAGI (07.30–08.00 WIB)
// ─────────────────────────────────────────────────────────────
test('4. Kamis Malam (shift_3) masih dalam jendela check-out Jumat 07:45 WIB -> prioritas check-out', () => {
  const thuMasuk = createMasukRecord({
    id: 'thu-in-1',
    shift: 'shift_3',
    work_date: '2026-12-10',
    recorded_at: '2026-12-10T19:40:00+07:00',
  })

  const fri0745 = new Date('2026-12-11T07:45:00+07:00')
  assert.equal(isOvernightSecurityShift('2026-12-10', 'shift_3'), true)
  assert.equal(isCheckoutWindowExpired('2026-12-10', 'shift_3', fri0745), false)

  const flow = resolveSecurityDashboardFlow([thuMasuk], null, '2026-12-11', '2026-12-10', fri0745)

  assert.equal(flow.ongoingRecord?.id, 'thu-in-1')
  assert.equal(flow.targetShift, 'shift_3')
  assert.equal(flow.missedOvernightInfo, null)

  const btn = getAttendanceButtonState('Security', { ...flow.todayRecords, istirahat: null }, flow.targetShift, '2026-12-10', fri0745)
  assert.equal(btn.status, 'can_pulang')
})

test('5. Rabu Malam (shift_3) lewat jendela check-out Kamis 08:15 WIB -> Check-Out Terlewat & reset ke Shift I Kamis', () => {
  const wedMasuk = createMasukRecord({
    id: 'wed-in-missed',
    shift: 'shift_3',
    work_date: '2026-12-09',
    recorded_at: '2026-12-09T19:35:00+07:00',
  })

  const thu0815 = new Date('2026-12-10T08:15:00+07:00')
  const flow = resolveSecurityDashboardFlow([wedMasuk], 'shift_3', '2026-12-10', '2026-12-09', thu0815)

  assert.equal(flow.ongoingRecord, null)
  assert.ok(flow.missedOvernightInfo)
  assert.equal(flow.missedOvernightInfo?.masuk.id, 'wed-in-missed')
  assert.equal(flow.missedOvernightInfo?.outStart, '07:30')
  assert.equal(flow.missedOvernightInfo?.outEnd, '08:00')
  // Tidak terjebak ke shift_3 hari Kamis malam, tetapi kembali ke default hari ini (shift_1)
  assert.equal(flow.targetShift, 'shift_1')
  assert.equal(flow.todayRecords.masuk, null)
})

// ─────────────────────────────────────────────────────────────
// 3. SABTU–MINGGU SHIFT II MALAM (shift_2) → H+1 PAGI (07.30–08.00 WIB)
// ─────────────────────────────────────────────────────────────
test('6. Sabtu Malam (shift_2) masih dalam jendela check-out Minggu 07:45 WIB -> prioritas check-out', () => {
  const satMasuk = createMasukRecord({
    id: 'sat-in-1',
    shift: 'shift_2',
    work_date: '2026-12-12',
    recorded_at: '2026-12-12T20:10:00+07:00',
  })

  const sun0745 = new Date('2026-12-13T07:45:00+07:00')
  const flow = resolveSecurityDashboardFlow([satMasuk], null, '2026-12-13', '2026-12-12', sun0745)

  assert.equal(flow.ongoingRecord?.id, 'sat-in-1')
  assert.equal(flow.targetShift, 'shift_2')
  const btn = getAttendanceButtonState('Security', { ...flow.todayRecords, istirahat: null }, flow.targetShift, '2026-12-12', sun0745)
  assert.equal(btn.status, 'can_pulang')
})

test('7. Minggu Malam (shift_2) lewat jendela check-out Senin 08:15 WIB -> Check-Out Terlewat & reset ke Shift I Senin', () => {
  const sunMasuk = createMasukRecord({
    id: 'sun-in-missed',
    shift: 'shift_2',
    work_date: '2026-12-13',
    recorded_at: '2026-12-13T20:05:00+07:00',
  })

  const mon0815 = new Date('2026-12-14T08:15:00+07:00')
  const flow = resolveSecurityDashboardFlow([sunMasuk], 'shift_2', '2026-12-14', '2026-12-13', mon0815)

  assert.equal(flow.ongoingRecord, null)
  assert.ok(flow.missedOvernightInfo)
  assert.equal(flow.missedOvernightInfo?.masuk.id, 'sun-in-missed')
  assert.equal(flow.targetShift, 'shift_1')
  assert.equal(flow.todayRecords.masuk, null)
})

// ─────────────────────────────────────────────────────────────
// 4. Transaksi Semalam Selesai & Check-In Hari Ini Setelah Missed Checkout
// ─────────────────────────────────────────────────────────────
test('8. Jumat Malam selesai check-out Sabtu pagi -> banner completed tampil, tidak missed', () => {
  const friMasuk = createMasukRecord({
    id: 'fri-done-in',
    shift: 'shift_2_malam',
    work_date: '2026-12-11',
    recorded_at: '2026-12-11T19:05:00+07:00',
  })
  const satPulang = createPulangRecord({
    id: 'fri-done-out',
    shift: 'shift_2_malam',
    work_date: '2026-12-11',
    check_in_record_id: 'fri-done-in',
    recorded_at: '2026-12-12T07:20:00+07:00',
  })

  const sat0815 = new Date('2026-12-12T08:15:00+07:00')
  const flow = resolveSecurityDashboardFlow([friMasuk, satPulang], null, '2026-12-12', '2026-12-11', sat0815)

  assert.equal(flow.ongoingRecord, null)
  assert.equal(flow.missedOvernightInfo, null)
  assert.ok(flow.completedOvernightInfo)
  assert.equal(flow.completedOvernightInfo?.pulang.id, 'fri-done-out')
  assert.equal(flow.targetShift, 'shift_1')
})

test('9. Check-in Shift baru hari ini tetap berhasil dan terpisah dari transaksi semalam yang missed', () => {
  const friMasuk = createMasukRecord({
    id: 'fri-in-missed-2',
    shift: 'shift_2_malam',
    work_date: '2026-12-11',
    recorded_at: '2026-12-11T19:05:00+07:00',
  })
  const satMasuk = createMasukRecord({
    id: 'sat-in-new',
    shift: 'shift_1',
    work_date: '2026-12-12',
    recorded_at: '2026-12-12T07:45:00+07:00',
  })

  const sat1000 = new Date('2026-12-12T10:00:00+07:00')
  const flow = resolveSecurityDashboardFlow([friMasuk, satMasuk], null, '2026-12-12', '2026-12-11', sat1000)

  assert.equal(flow.ongoingRecord?.id, 'sat-in-new')
  assert.equal(flow.targetShift, 'shift_1')
  assert.equal(flow.todayRecords.masuk?.id, 'sat-in-new')
  assert.equal(flow.todayRecords.pulang, null)
  // Transaksi Jumat tetap terdeteksi missed tanpa mengganggu Shift I Sabtu
  assert.equal(flow.missedOvernightInfo?.masuk.id, 'fri-in-missed-2')

  // Verify resolveSecurityShiftRecords directly
  const manualResolved = resolveSecurityShiftRecords('shift_1', [friMasuk, satMasuk], '2026-12-12', '2026-12-11', sat1000)
  assert.equal(manualResolved.masuk?.id, 'sat-in-new')
})

