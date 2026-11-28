/**
 * SIPATEN — Pengujian Komprehensif: Izinkan Check-in Shift Berikutnya Meskipun Lupa Check-out
 * Memvalidasi 13 Skenario Wajib Sesuai Spesifikasi:
 *
 * 1. Shift I lupa check-out lalu melakukan check-in shift berikutnya (Shift II / Shift III).
 * 2. Shift II lupa check-out lalu melakukan check-in shift berikutnya (Shift III).
 * 3. Shift III lupa check-out pada H+1 lalu melakukan check-in berikutnya (Selasa Shift I / Shift II).
 * 4. Shift I Reguler Jumat lupa check-out lalu check-in shift berikutnya.
 * 5. Shift I Panjang Jumat lupa check-out lalu check-in shift berikutnya.
 * 6. Shift II Malam Jumat lupa check-out pada Sabtu pagi lalu check-in Sabtu Shift I.
 * 7. Shift I Pagi akhir pekan lupa check-out lalu check-in shift berikutnya.
 * 8. Shift II Malam akhir pekan lupa check-out pada H+1 lalu check-in shift berikutnya (Senin Shift I).
 * 9. Check-in ganda pada shift yang sama tetap ditolak (DUPLICATE_ATTENDANCE).
 * 10. Check-in di luar jendela waktu tetap ditolak (WINDOW_NOT_OPEN).
 * 11. Riwayat presensi lama tetap tersimpan dengan check-out kosong (--:--).
 * 12. Presensi baru tercatat sebagai transaksi terpisah.
 * 13. Pastikan fitur dan jadwal CS tidak berubah.
 *
 * Jalankan dengan: npx tsx tests/security_unclosed_shift_next_checkin.test.ts
 */

import {
  simulateMockSubmitAttendance,
  getMockRecords,
  saveMockRecords,
} from '../src/lib/mockSandbox'
import {
  setMockClock,
  clearMockClock,
} from '../src/lib/mockClock'
import {
  shiftsCompatible,
  canonicalShiftName,
  getAttendanceButtonState,
  isOvernightSecurityShift,
  isCheckoutWindowExpired,
  buildSecurityShiftSessions,
  calculateSecurity30DayRecap,
  getSecurityShiftItem,
  checkAttendanceWindow,
  DEFAULT_CS_SCHEDULE,
  type SecurityShiftOption,
} from '../src/lib/scheduleEngine'
import type { AttendanceRecord } from '../src/types/attendance'

// Mock sessionStorage in Node.js test environment
const memoryStore = new Map<string, string>()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
;(globalThis as any).sessionStorage = {
  getItem: (key: string) => memoryStore.get(key) || null,
  setItem: (key: string, val: string) => memoryStore.set(key, val),
  removeItem: (key: string) => memoryStore.delete(key),
  clear: () => memoryStore.clear(),
}

function resetSandbox() {
  saveMockRecords([])
  clearMockClock()
}

let passed = 0
let failed = 0

function assert(label: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✅ ${label}`)
    passed++
  } else {
    console.error(`  ❌ FAILED: ${label}${detail ? ` — ${detail}` : ''}`)
    failed++
  }
}

console.log('\n============================================================')
console.log('🛡️  PENGUJIAN VALIDASI: IZINKAN CHECK-IN SHIFT BERIKUTNYA')
console.log('    MESKIPUN LUPA CHECK-OUT (13 SKENARIO WAJIB)')
console.log('============================================================\n')

const GUARD = 'Slamet Security'

// ─────────────────────────────────────────────────────────────
// SKENARIO 1: Senin Shift I Lupa Check-Out Lalu Check-In Shift II
// Shift I: Masuk 07.00–07.30, Pulang 16.00–16.30
// Shift II: Masuk 15.00–15.30, Pulang 19.30–20.00
// ─────────────────────────────────────────────────────────────
console.log('SKENARIO 1: Shift I Lupa Check-Out → Check-In Shift II (Senin)')
{
  resetSandbox()
  // 1a. Check-in Shift I pada 07:15 WIB
  setMockClock('2026-11-02T07:15:00+07:00')
  const inShift1 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1',
    selfie_base64: 'data:image/jpeg;base64,selfie_shift1_in',
    idempotency_key: 'idemp_s1_shift1_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('1a. Check-in Shift I berhasil', Boolean(inShift1.success))
  const idShift1 = inShift1.data!.id

  // 1b. Pada pukul 15:15 WIB (jendela masuk Shift II buka: 15.00–15.30),
  // petugas belum/lupa check-out dari Shift I. Petugas check-in Shift II.
  setMockClock('2026-11-02T15:15:00+07:00')
  const inShift2 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2',
    selfie_base64: 'data:image/jpeg;base64,selfie_shift2_in',
    idempotency_key: 'idemp_s1_shift2_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('1b. Check-in Shift II DIIZINKAN meskipun Shift I belum check-out', Boolean(inShift2.success))
  assert('1c. Shift II tercatat sebagai record terpisah dengan ID berbeda', inShift2.data?.id !== idShift1)
  assert('1d. Shift II shift = shift_2', inShift2.data?.shift === 'shift_2')
  assert('1e. Shift I record tetap ada di storage', getMockRecords().some(r => r.id === idShift1))
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 2: Senin Shift II Lupa Check-Out Lalu Check-In Shift III
// Shift II: Masuk 15.00–15.30, Pulang 19.30–20.00
// Shift III: Masuk 19.30–20.00, Pulang 07.30–08.00 H+1
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 2: Shift II Lupa Check-Out → Check-In Shift III (Senin Malam)')
{
  resetSandbox()
  // 2a. Check-in Shift II pada 15:15 WIB
  setMockClock('2026-11-02T15:15:00+07:00')
  const inShift2 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2',
    selfie_base64: 'data:image/jpeg;base64,selfie_s2_in',
    idempotency_key: 'idemp_s2_shift2_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('2a. Check-in Shift II berhasil', Boolean(inShift2.success))

  // 2b. Pada pukul 19:45 WIB, petugas lupa check-out Shift II (jendela 19.30–20.00)
  // dan langsung check-in Shift III (jendela 19.30–20.00).
  setMockClock('2026-11-02T19:45:00+07:00')
  const inShift3 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_3',
    selfie_base64: 'data:image/jpeg;base64,selfie_s2_shift3_in',
    idempotency_key: 'idemp_s2_shift3_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('2b. Check-in Shift III DIIZINKAN meskipun Shift II lupa check-out', Boolean(inShift3.success))
  assert('2c. Shift III tersimpan sebagai transaksi baru terpisah', inShift3.data?.shift === 'shift_3')
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 3: Shift III Lupa Check-Out H+1 Lalu Check-In Shift Berikutnya
// Senin Shift III (19.30–07.30 H+1), Pulang: 07.30–08.00 Selasa
// Selasa Shift II (15.00–15.30)
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 3: Shift III Lupa Check-Out H+1 → Check-In Shift Berikutnya (Selasa)')
{
  resetSandbox()
  // 3a. Check-in Senin Shift III pada 19:45 WIB
  setMockClock('2026-11-02T19:45:00+07:00')
  const inShift3 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_3',
    selfie_base64: 'data:image/jpeg;base64,selfie_s3_in',
    idempotency_key: 'idemp_s3_shift3_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('3a. Check-in Senin Shift III berhasil', Boolean(inShift3.success))
  assert('3b. Work date adalah 2026-11-02', inShift3.data?.work_date === '2026-11-02')

  // 3b. Selasa pagi 07.30–08.00 terlewat. Petugas lupa check-out.
  // Pada Selasa 15:15 WIB (Shift II Selasa: 15.00–15.30), petugas check-in Shift II.
  setMockClock('2026-11-03T15:15:00+07:00')
  const inTueShift2 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2',
    selfie_base64: 'data:image/jpeg;base64,selfie_s3_tue_in',
    idempotency_key: 'idemp_s3_tue_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('3c. Check-in Selasa Shift II DIIZINKAN meskipun Senin Shift III lupa check-out H+1', Boolean(inTueShift2.success))
  assert('3d. Work date Selasa adalah 2026-11-03', inTueShift2.data?.work_date === '2026-11-03')
  assert('3e. Record Senin Shift III tetap utuh tanpa check-out palsu', getMockRecords().some(r => r.id === inShift3.data!.id && r.attendance_type === 'masuk'))
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 4: Shift I Reguler Jumat Lupa Check-Out
// Jumat Shift I Reguler: 07.00–16.00 (Check-in 07.00–07.30, Pulang 16.00–16.30)
// Jumat Shift II Malam: 19.00–07.00 H+1 (Check-in 19.00–19.30)
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 4: Shift I Reguler Jumat Lupa Check-Out → Check-In Shift II Malam')
{
  resetSandbox()
  // 4a. Check-in Shift I Reguler Jumat 07:15 WIB
  setMockClock('2026-11-06T07:15:00+07:00')
  const inFriReg = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1_reguler',
    selfie_base64: 'data:image/jpeg;base64,selfie_fri_reg_in',
    idempotency_key: 'idemp_fri_reg_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('4a. Check-in Jumat Shift I Reguler berhasil', Boolean(inFriReg.success))

  // 4b. Petugas lupa check-out pada 16.00–16.30.
  // Pada 19:15 WIB, petugas check-in Shift II Malam Jumat (19.00–19.30).
  setMockClock('2026-11-06T19:15:00+07:00')
  const inFriNight = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2_malam',
    selfie_base64: 'data:image/jpeg;base64,selfie_fri_night_in',
    idempotency_key: 'idemp_fri_night_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('4b. Check-in Jumat Shift II Malam DIIZINKAN meskipun Shift I Reguler lupa check-out', Boolean(inFriNight.success))
  assert('4c. Shift II Malam tercatat sebagai transaksi baru', inFriNight.data?.shift === 'shift_2_malam')
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 5: Shift I Panjang Jumat Lupa Check-Out
// Jumat Shift I Panjang (12 Jam): 07.00–19.00 (Check-in 07.00–07.30, Pulang 19.00–19.30)
// Jumat Shift II Malam: Check-in 19.00–19.30
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 5: Shift I Panjang Jumat Lupa Check-Out → Check-In Shift II Malam')
{
  resetSandbox()
  // 5a. Check-in Shift I Panjang Jumat 07:15 WIB
  setMockClock('2026-11-06T07:15:00+07:00')
  const inFriLong = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1_panjang',
    selfie_base64: 'data:image/jpeg;base64,selfie_fri_long_in',
    idempotency_key: 'idemp_fri_long_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('5a. Check-in Jumat Shift I Panjang berhasil', Boolean(inFriLong.success))

  // 5b. Pada 19:15 WIB (jendela masuk Shift II Malam: 19.00–19.30), check-in Shift II Malam
  setMockClock('2026-11-06T19:15:00+07:00')
  const inFriNight = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2_malam',
    selfie_base64: 'data:image/jpeg;base64,selfie_fri_long_night_in',
    idempotency_key: 'idemp_fri_long_night_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('5b. Check-in Shift II Malam DIIZINKAN meskipun Shift I Panjang lupa check-out', Boolean(inFriNight.success))
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 6: Shift II Malam Jumat Lupa Check-Out pada Sabtu Pagi
// Jumat Shift II Malam: 19.00–07.00 H+1 (Pulang 07.00–07.30 Sabtu)
// Sabtu Shift I: Masuk 07.30–08.00, Pulang 20.00–20.30
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 6: Shift II Malam Jumat Lupa Check-Out Sabtu Pagi → Check-In Sabtu Shift I')
{
  resetSandbox()
  // 6a. Check-in Jumat Shift II Malam pada 19:15 WIB
  setMockClock('2026-11-06T19:15:00+07:00')
  const inFriNight = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2_malam',
    selfie_base64: 'data:image/jpeg;base64,selfie_fri_night_s6',
    idempotency_key: 'idemp_fri_night_s6',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('6a. Check-in Jumat Shift II Malam berhasil', Boolean(inFriNight.success))

  // 6b. Sabtu pagi: Jendela pulang 07.00–07.30 terlewat (lupa check-out).
  // Pada Sabtu 07:45 WIB (jendela check-in Sabtu Shift I: 07.30–08.00), petugas check-in Sabtu Shift I.
  setMockClock('2026-11-07T07:45:00+07:00')
  const inSatShift1 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1',
    selfie_base64: 'data:image/jpeg;base64,selfie_sat_s1_in',
    idempotency_key: 'idemp_sat_s1_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('6b. Check-in Sabtu Shift I DIIZINKAN meskipun Jumat malam lupa check-out Sabtu pagi', Boolean(inSatShift1.success))
  assert('6c. Work date Sabtu adalah 2026-11-07', inSatShift1.data?.work_date === '2026-11-07')
  assert('6d. Jumat malam tetap tersimpan dengan work_date 2026-11-06', inFriNight.data?.work_date === '2026-11-06')
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 7: Shift I Pagi Akhir Pekan Lupa Check-Out
// Sabtu Shift I Pagi: 07.30–20.00 (Pulang 20.00–20.30)
// Sabtu Shift II Malam: Masuk 20.00–20.30
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 7: Shift I Pagi Akhir Pekan Lupa Check-Out → Check-In Shift II Malam')
{
  resetSandbox()
  // 7a. Check-in Sabtu Shift I Pagi pada 07:45 WIB
  setMockClock('2026-11-07T07:45:00+07:00')
  const inSat1 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1',
    selfie_base64: 'data:image/jpeg;base64,selfie_sat1_s7',
    idempotency_key: 'idemp_sat1_s7',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('7a. Check-in Sabtu Shift I Pagi berhasil', Boolean(inSat1.success))

  // 7b. Petugas lupa check-out pada 20.00–20.30.
  // Pada 20:15 WIB, check-in Sabtu Shift II Malam (20.00–20.30).
  setMockClock('2026-11-07T20:15:00+07:00')
  const inSat2 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2',
    selfie_base64: 'data:image/jpeg;base64,selfie_sat2_s7',
    idempotency_key: 'idemp_sat2_s7',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('7b. Check-in Sabtu Shift II Malam DIIZINKAN meskipun Shift I Pagi lupa check-out', Boolean(inSat2.success))
  assert('7c. Shift II Malam tersimpan terpisah', inSat2.data?.shift === 'shift_2')
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 8: Shift II Malam Akhir Pekan Lupa Check-Out H+1
// Minggu Shift II Malam: 20.00–07.30 H+1 (Pulang 07.30–08.00 Senin)
// Senin Shift I: Masuk 07.00–07.30
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 8: Shift II Malam Akhir Pekan Lupa Check-Out H+1 → Check-In Senin Shift I')
{
  resetSandbox()
  // 8a. Check-in Minggu Shift II Malam pada 20:15 WIB
  setMockClock('2026-11-08T20:15:00+07:00')
  const inSun2 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2',
    selfie_base64: 'data:image/jpeg;base64,selfie_sun2_s8',
    idempotency_key: 'idemp_sun2_s8',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('8a. Check-in Minggu Shift II Malam berhasil', Boolean(inSun2.success))
  assert('8b. Work date Minggu adalah 2026-11-08', inSun2.data?.work_date === '2026-11-08')

  // 8b. Pada Senin pagi 07:15 WIB (jendela check-in Senin Shift I: 07.00–07.30),
  // petugas belum/lupa check-out dari Minggu Shift II (jendela pulang Minggu Shift II adalah 07.30–08.00).
  // Petugas check-in ke Senin Shift I.
  setMockClock('2026-11-09T07:15:00+07:00')
  const inMon1 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1',
    selfie_base64: 'data:image/jpeg;base64,selfie_mon1_s8',
    idempotency_key: 'idemp_mon1_s8',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('8c. Check-in Senin Shift I DIIZINKAN meskipun Minggu Shift II lupa check-out H+1', Boolean(inMon1.success))
  assert('8d. Work date Senin adalah 2026-11-09', inMon1.data?.work_date === '2026-11-09')
  assert('8e. Minggu Shift II tetap tersimpan dengan work_date 2026-11-08', inSun2.data?.work_date === '2026-11-08')
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 9: Check-In Ganda pada Shift yang Sama Tetap Ditolak
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 9: Check-In Ganda pada Shift yang Sama Tetap Ditolak')
{
  resetSandbox()
  setMockClock('2026-11-02T07:15:00+07:00')
  const firstIn = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1',
    selfie_base64: 'data:image/jpeg;base64,selfie_dup_1',
    idempotency_key: 'idemp_dup_1',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('9a. Check-in pertama Shift I berhasil', Boolean(firstIn.success))

  // Coba check-in kedua kali pada shift yang sama (shift_1) di hari yang sama
  const secondIn = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1',
    selfie_base64: 'data:image/jpeg;base64,selfie_dup_2',
    idempotency_key: 'idemp_dup_2',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('9b. Check-in kedua pada shift yang sama DITOLAK', !secondIn.success)
  assert('9c. Error code adalah DUPLICATE_ATTENDANCE', secondIn.error_code === 'DUPLICATE_ATTENDANCE')

  // Kompatibilitas label: 'Shift I' kompatibel dengan 'shift_1' -> juga harus ditolak
  const legacyLabelIn = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'Shift I',
    selfie_base64: 'data:image/jpeg;base64,selfie_dup_3',
    idempotency_key: 'idemp_dup_3',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('9d. Check-in dengan label sinonim (Shift I) juga DITOLAK DUPLICATE_ATTENDANCE', !legacyLabelIn.success && legacyLabelIn.error_code === 'DUPLICATE_ATTENDANCE')
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 10: Check-In di Luar Jendela Waktu Tetap Ditolak
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 10: Check-In di Luar Jendela Waktu Tetap Ditolak')
{
  resetSandbox()
  // Senin Shift I: Masuk 07.00–07.30 WIB.
  // Pukul 06:45 WIB: Jendela belum dibuka -> windowStatus = 'belum_dibuka'
  const winBefore = checkAttendanceWindow('Security', 'masuk', 'shift_1', '2026-11-02', new Date('2026-11-02T06:45:00+07:00'))
  assert('10a. Sebelum jendela masuk (06:45 WIB) status window adalah not_yet', winBefore === 'not_yet')

  // Jam 07:15 WIB: Dalam jendela masuk -> windowStatus = 'open'
  const winOpen = checkAttendanceWindow('Security', 'masuk', 'shift_1', '2026-11-02', new Date('2026-11-02T07:15:00+07:00'))
  assert('10b. Dalam jendela masuk (07:15 WIB) status window adalah open', winOpen === 'open')
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 11: Riwayat Presensi Lama Tetap Tersimpan dengan Check-Out Kosong (--:--)
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 11: Riwayat Presensi Lama Tetap Tersimpan dengan Check-Out Kosong')
{
  resetSandbox()
  // 11a. Check-in Shift I pada 07:15 WIB (Senin)
  setMockClock('2026-11-02T07:15:00+07:00')
  simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1',
    selfie_base64: 'data:image/jpeg;base64,s11_shift1',
    idempotency_key: 'idemp_s11_shift1',
    latitude: -6.175392,
    longitude: 106.827153,
  })

  // 11b. Check-in Shift III pada 19:45 WIB (Senin malam) tanpa check-out Shift I
  setMockClock('2026-11-02T19:45:00+07:00')
  simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_3',
    selfie_base64: 'data:image/jpeg;base64,s11_shift3',
    idempotency_key: 'idemp_s11_shift3',
    latitude: -6.175392,
    longitude: 106.827153,
  })

  // Evaluasi riwayat sesi via buildSecurityShiftSessions
  const records = getMockRecords()
  const sessions = buildSecurityShiftSessions(
    records,
    '2026-11-02',
    '2026-11-01',
    new Date('2026-11-02T20:00:00+07:00')
  )

  const s1Session = sessions.find(s => shiftsCompatible(s.shift, 'shift_1'))
  const s3Session = sessions.find(s => shiftsCompatible(s.shift, 'shift_3'))

  assert('11c. Terdapat 2 sesi shift terpisah untuk hari Senin', sessions.length === 2)
  assert('11d. Sesi Shift I memiliki jam masuk tercatat', s1Session?.masukTime !== '--:--')
  assert('11e. Sesi Shift I memiliki jam pulang KOSONG (--:--)', s1Session?.pulangTime === '--:--')
  assert('11f. Sesi Shift I berstatus tidak_lengkap (Belum Pulang)', s1Session?.status === 'tidak_lengkap')
  assert('11g. Sesi Shift III memiliki jam masuk tercatat', s3Session?.masukTime !== '--:--')
  assert('11h. Sesi Shift III berstatus sedang_bertugas', s3Session?.status === 'sedang_bertugas')

  // Verifikasi rekap 30 hari
  const recap = calculateSecurity30DayRecap(
    records,
    '2026-11-02',
    '2026-11-01',
    new Date('2026-11-02T20:00:00+07:00')
  )
  assert('11i. Rekap menghitung 1 shift tidak lengkap (Shift I)', recap.pulangBelumLengkap === 1)
  assert('11j. Rekap totalShifts = 2', recap.totalShifts === 2)
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 12: Presensi Baru Tercatat Sebagai Transaksi Terpisah
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 12: Presensi Baru Tercatat Sebagai Transaksi Terpisah')
{
  resetSandbox()
  // Masuk Shift I
  setMockClock('2026-11-02T07:15:00+07:00')
  const r1 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_1',
    selfie_base64: 'data:image/jpeg;base64,s12_1',
    idempotency_key: 'idemp_s12_1',
    latitude: -6.175392,
    longitude: 106.827153,
  })

  // Masuk Shift II
  setMockClock('2026-11-02T15:15:00+07:00')
  const r2 = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'masuk',
    shift: 'shift_2',
    selfie_base64: 'data:image/jpeg;base64,s12_2',
    idempotency_key: 'idemp_s12_2',
    latitude: -6.175392,
    longitude: 106.827153,
  })

  // Check-out Shift II pada 19:45 WIB
  setMockClock('2026-11-02T19:45:00+07:00')
  const r2Out = simulateMockSubmitAttendance({
    employee_name: GUARD,
    category: 'Security',
    attendance_type: 'pulang',
    shift: 'shift_2',
    check_in_record_id: r2.data!.id,
    selfie_base64: 'data:image/jpeg;base64,s12_2_out',
    idempotency_key: 'idemp_s12_2_out',
    latitude: -6.175392,
    longitude: 106.827153,
  })

  const allRecs = getMockRecords()
  const recShift1Masuk = allRecs.find(r => r.id === r1.data!.id)
  const recShift2Masuk = allRecs.find(r => r.id === r2.data!.id)
  const recShift2Pulang = allRecs.find(r => r.id === r2Out.data!.id)

  assert('12a. Terdapat tepat 3 record di database', allRecs.length === 3)
  assert('12b. Record masuk Shift I tersimpan', recShift1Masuk?.shift === 'shift_1' && recShift1Masuk?.attendance_type === 'masuk')
  assert('12c. Record masuk Shift II tersimpan', recShift2Masuk?.shift === 'shift_2' && recShift2Masuk?.attendance_type === 'masuk')
  assert('12d. Record pulang Shift II tersimpan', recShift2Pulang?.shift === 'shift_2' && recShift2Pulang?.attendance_type === 'pulang')
  assert('12e. Pulang Shift II terhubung ke masuk Shift II via check_in_record_id', recShift2Pulang?.check_in_record_id === recShift2Masuk?.id)
  assert('12f. Record masuk Shift I TIDAK terhubung ke checkout manapun', !allRecs.some(r => r.check_in_record_id === recShift1Masuk?.id))
}

// ─────────────────────────────────────────────────────────────
// SKENARIO 13: Pastikan Fitur dan Jadwal CS Tidak Berubah (Zero CS Regression)
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO 13: Integritas Penuh Jadwal & Fitur CS (Zero CS Regression)')
{
  assert('13a. CS Masuk open tetap 07:30', DEFAULT_CS_SCHEDULE.masuk.open === '07:30')
  assert('13b. CS Masuk ontime_deadline tetap 08:00', DEFAULT_CS_SCHEDULE.masuk.ontime_deadline === '08:00')
  assert('13c. CS Masuk close tetap 11:59', DEFAULT_CS_SCHEDULE.masuk.close === '11:59')
  assert('13d. CS Istirahat start tetap 12:00', DEFAULT_CS_SCHEDULE.istirahat.start === '12:00')
  assert('13e. CS Istirahat end tetap 14:00', DEFAULT_CS_SCHEDULE.istirahat.end === '14:00')
  assert('13f. CS Pulang start tetap 16:00', DEFAULT_CS_SCHEDULE.pulang.start === '16:00')
  assert('13g. CS Pulang end tetap 18:00', DEFAULT_CS_SCHEDULE.pulang.end === '18:00')

  // Check-in CS
  resetSandbox()
  const csGuard = 'Siti CS'
  setMockClock('2026-11-02T07:45:00+07:00')
  const csIn = simulateMockSubmitAttendance({
    employee_name: csGuard,
    category: 'CS',
    attendance_type: 'masuk',
    shift: null,
    selfie_base64: 'data:image/jpeg;base64,cs_selfie_in',
    idempotency_key: 'idemp_cs_in',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('13h. Check-in CS berhasil', Boolean(csIn.success))
  assert('13i. Check-in CS category = CS', csIn.data?.category === 'CS')
  assert('13j. Check-in CS shift = null', csIn.data?.shift === null)

  // Duplikat check-in CS pada hari yang sama tetap ditolak
  const csDupIn = simulateMockSubmitAttendance({
    employee_name: csGuard,
    category: 'CS',
    attendance_type: 'masuk',
    shift: null,
    selfie_base64: 'data:image/jpeg;base64,cs_selfie_dup',
    idempotency_key: 'idemp_cs_dup',
    latitude: -6.175392,
    longitude: 106.827153,
  })
  assert('13k. Check-in kedua CS di hari yang sama DITOLAK DUPLICATE_ATTENDANCE', !csDupIn.success && csDupIn.error_code === 'DUPLICATE_ATTENDANCE')
}

console.log('\n============================================================')
if (failed === 0) {
  console.log(`🎉 SELURUH ${passed} PENGUJIAN LULUS DENGAN SEMPURNA!`)
} else {
  console.error(`💥 TERDAPAT ${failed} PENGUJIAN GAGAL DARI ${passed + failed} TOTAL PENGUJIAN.`)
}
console.log('============================================================\n')

if (failed > 0) {
  process.exit(1)
}
