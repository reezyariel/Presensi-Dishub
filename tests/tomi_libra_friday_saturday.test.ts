// ============================================================
// SIPATEN — Pengujian Khusus Kasus Pak Tomi Libra:
// Jumat Malam Selesai (Check-In & Check-Out) -> Sabtu Malam Check-In Baru
// ============================================================

import {
  simulateMockSubmitAttendance,
  getMockRecords,
  saveMockRecords,
} from '../src/lib/mockSandbox'
import {
  setMockClock,
  clearMockClock,
  getEffectiveNow,
} from '../src/lib/mockClock'
import {
  getSecurityShiftCheckInStatus,
  getAttendanceButtonState,
  getSecurityAvailableOptions,
  getAutoSelectSecurityShift,
  shiftsCompatible,
  isOvernightSecurityShift,
  isCheckoutWindowExpired,
  type SecurityShiftOption,
} from '../src/lib/scheduleEngine'
import type { AttendanceRecord } from '../src/types/attendance'

const memoryStore = new Map<string, string>()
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

let passCount = 0
let failCount = 0

function assert(desc: string, condition: boolean, extra?: unknown) {
  if (condition) {
    passCount++
    console.log(`  ✅ ${desc}`)
  } else {
    failCount++
    console.error(`  ❌ FAILED: ${desc}`)
    if (extra !== undefined) {
      console.error('     Details:', extra)
    }
  }
}

console.log('============================================================')
console.log('🛡️  PENGUJIAN KASUS PAK TOMI LIBRA (JUMAT SELESAI → SABTU CHECK-IN)')
console.log('============================================================\n')

const TOMI = 'Tomi Libra'

// Fungsi resolver yang telah diperbaiki: TIDAK lagi mengambil shift kemarin yang sudah closed
function resolveSecurityShiftRecordsFixed(
  targetShift: SecurityShiftOption | null,
  records: AttendanceRecord[],
  currentDateStr: string,
  yesterdayDateStr: string,
  now: Date,
): { masuk: AttendanceRecord | null; pulang: AttendanceRecord | null } {
  if (!targetShift) return { masuk: null, pulang: null }

  const secMasukList = records.filter(r => r.category === 'Security' && r.attendance_type === 'masuk')
  const secPulangList = records.filter(r => r.category === 'Security' && r.attendance_type === 'pulang')

  const isClosed = (m: AttendanceRecord) => {
    return secPulangList.some(p =>
      (p.check_in_record_id && p.check_in_record_id === m.id) ||
      (!p.check_in_record_id && p.work_date === m.work_date && shiftsCompatible(p.shift, m.shift))
    )
  }

  // 1. Check if targetShift corresponds to yesterday's overnight check-in that is NOT closed and NOT expired
  const yestOvernightOngoing = secMasukList.find(r =>
    r.work_date === yesterdayDateStr &&
    shiftsCompatible(r.shift, targetShift) &&
    isOvernightSecurityShift(yesterdayDateStr, r.shift) &&
    !isClosed(r) &&
    !isCheckoutWindowExpired(yesterdayDateStr, r.shift, now)
  )
  if (yestOvernightOngoing) {
    return { masuk: yestOvernightOngoing, pulang: null }
  }

  // 2. Check today's check-ins for targetShift
  const todayMasuk = secMasukList.find(r =>
    r.work_date === currentDateStr &&
    shiftsCompatible(r.shift, targetShift)
  ) || null

  if (todayMasuk) {
    const todayPulang = secPulangList.find(p =>
      (p.check_in_record_id && p.check_in_record_id === todayMasuk.id) ||
      (!p.check_in_record_id && p.work_date === currentDateStr && shiftsCompatible(p.shift, todayMasuk.shift))
    ) || null
    return { masuk: todayMasuk, pulang: todayPulang }
  }

  return { masuk: null, pulang: null }
}

resetSandbox()

// 1. Jumat 27 November 2026 pukul 19.49 WIB: Check-in Shift II Malam Jumat
setMockClock('2026-11-27T19:49:00+07:00')
const friIn = simulateMockSubmitAttendance({
  employee_name: TOMI,
  category: 'Security',
  attendance_type: 'masuk',
  shift: 'shift_2_malam',
  selfie_base64: 'data:image/jpeg;base64,tomi_fri_in',
  idempotency_key: 'idemp_tomi_fri_in',
  latitude: -6.175392,
  longitude: 106.827153,
})
assert('1. Jumat 19.49 WIB: Check-in Shift II Malam berhasil', Boolean(friIn.success))
assert('1b. Work date Jumat adalah 2026-11-27', friIn.data?.work_date === '2026-11-27')
assert('1c. Shift tersimpan adalah shift_2_malam', friIn.data?.shift === 'shift_2_malam')

// 2. Sabtu 28 November 2026 pukul 07.20 WIB: Check-out Shift II Malam Jumat (H+1)
setMockClock('2026-11-28T07:20:00+07:00')
const satOut = simulateMockSubmitAttendance({
  employee_name: TOMI,
  category: 'Security',
  attendance_type: 'pulang',
  shift: 'shift_2_malam',
  check_in_record_id: friIn.data!.id,
  selfie_base64: 'data:image/jpeg;base64,tomi_sat_out',
  idempotency_key: 'idemp_tomi_sat_out',
  latitude: -6.175392,
  longitude: 106.827153,
})
assert('2. Sabtu 07.20 WIB: Check-out Shift II Malam berhasil', Boolean(satOut.success))
assert('2b. Work date check-out tetap 2026-11-27', satOut.data?.work_date === '2026-11-27')
assert('2c. Check-out terhubung ke check-in Jumat', satOut.data?.check_in_record_id === friIn.data!.id)

// 3. Sabtu 28 November 2026 pukul 20.29 WIB: Evaluasi status dashboard & tombol check-in
setMockClock('2026-11-28T20:29:00+07:00')
const nowSatNight = getEffectiveNow()
const todaySat = '2026-11-28'
const yesterdayFri = '2026-11-27'

const allRecs = getMockRecords()
const tomiRecs = allRecs.filter(r => r.employee_name === TOMI)

// Periksa target shift yang dipilih/otomatis
const autoShiftSat = getAutoSelectSecurityShift(todaySat, nowSatNight)
assert('3a. Auto-select shift pada Sabtu 20.29 WIB adalah shift_2 (Shift II Malam)', autoShiftSat === 'shift_2')

// Evaluasi dengan fungsi resolver yang diperbaiki
const resolvedFixed = resolveSecurityShiftRecordsFixed(autoShiftSat, tomiRecs, todaySat, yesterdayFri, nowSatNight)
assert('3b. Shift Sabtu masuk adalah null (belum check-in)', resolvedFixed.masuk === null)
assert('3c. Shift Sabtu pulang adalah null (belum check-out)', resolvedFixed.pulang === null)

const btnState = getAttendanceButtonState(
  'Security',
  resolvedFixed,
  autoShiftSat,
  todaySat,
  nowSatNight
)
assert('3d. Status tombol check-in adalah can_masuk', btnState.status === 'can_masuk')
assert('3e. Judul tombol adalah Ambil Foto & Absen Masuk', btnState.title === 'Ambil Foto & Absen Masuk')

// 4. Lakukan check-in Shift II Malam pada Sabtu 20.29 WIB
const satIn = simulateMockSubmitAttendance({
  employee_name: TOMI,
  category: 'Security',
  attendance_type: 'masuk',
  shift: 'shift_2',
  selfie_base64: 'data:image/jpeg;base64,tomi_sat_in',
  idempotency_key: 'idemp_tomi_sat_in',
  latitude: -6.175392,
  longitude: 106.827153,
})
assert('4a. Check-in Sabtu 20.29 WIB DITERIMA dengan sukses', Boolean(satIn.success))
assert('4b. Transaksi Sabtu memiliki ID unik berbeda dari Jumat', satIn.data?.id !== friIn.data?.id)
assert('4c. Transaksi Sabtu memiliki work_date 2026-11-28 (Sabtu)', satIn.data?.work_date === '2026-11-28')
assert('4d. Shift tersimpan adalah shift_2', satIn.data?.shift === 'shift_2')

// 5. Pastikan transaksi Jumat tetap utuh
const updatedRecs = getMockRecords().filter(r => r.employee_name === TOMI)
const friInRec = updatedRecs.find(r => r.id === friIn.data!.id)
const satOutRec = updatedRecs.find(r => r.id === satOut.data!.id)
assert('5a. Transaksi check-in Jumat tetap ada dan tidak berubah', friInRec?.work_date === '2026-11-27' && friInRec?.shift === 'shift_2_malam')
assert('5b. Transaksi check-out Sabtu pagi tetap ada dan terhubung ke Jumat', satOutRec?.work_date === '2026-11-27' && satOutRec?.check_in_record_id === friIn.data!.id)
assert('5c. Total terdapat tepat 3 record untuk Pak Tomi (Jumat masuk, Jumat pulang, Sabtu masuk)', updatedRecs.length === 3)

// 6. Pastikan tidak terjadi duplikasi check-in pada Sabtu Shift II
const satDupIn = simulateMockSubmitAttendance({
  employee_name: TOMI,
  category: 'Security',
  attendance_type: 'masuk',
  shift: 'shift_2',
  selfie_base64: 'data:image/jpeg;base64,tomi_sat_dup',
  idempotency_key: 'idemp_tomi_sat_dup',
  latitude: -6.175392,
  longitude: 106.827153,
})
assert('6a. Check-in kedua pada Sabtu Shift II DITOLAK', !satDupIn.success)
assert('6b. Error code penolakan adalah DUPLICATE_ATTENDANCE', satDupIn.error_code === 'DUPLICATE_ATTENDANCE')

// ─────────────────────────────────────────────────────────────
// SKENARIO PERGANTIAN HARI LAINNYA: MINGGU MALAM → SENIN SHIFT II
// ─────────────────────────────────────────────────────────────
console.log('\nSKENARIO PERGANTIAN HARI LAIN: MINGGU MALAM → SENIN SHIFT II')
resetSandbox()
const BUDI = 'Budi Security'

// Minggu 29 Nov 20.15 WIB: Masuk Shift II (Minggu Malam)
setMockClock('2026-11-29T20:15:00+07:00')
const sunIn = simulateMockSubmitAttendance({
  employee_name: BUDI,
  category: 'Security',
  attendance_type: 'masuk',
  shift: 'shift_2',
  selfie_base64: 'data:image/jpeg;base64,budi_sun_in',
  idempotency_key: 'idemp_budi_sun_in',
  latitude: -6.175392,
  longitude: 106.827153,
})
assert('7a. Check-in Minggu Shift II berhasil', Boolean(sunIn.success))

// Senin 30 Nov 07.45 WIB: Pulang Shift II Minggu (H+1)
setMockClock('2026-11-30T07:45:00+07:00')
const monOut = simulateMockSubmitAttendance({
  employee_name: BUDI,
  category: 'Security',
  attendance_type: 'pulang',
  shift: 'shift_2',
  check_in_record_id: sunIn.data!.id,
  selfie_base64: 'data:image/jpeg;base64,budi_mon_out',
  idempotency_key: 'idemp_budi_mon_out',
  latitude: -6.175392,
  longitude: 106.827153,
})
assert('7b. Check-out Senin pagi berhasil', Boolean(monOut.success))

// Senin 30 Nov 15.15 WIB: Masuk Shift II Senin (15.00-15.30 WIB)
setMockClock('2026-11-30T15:15:00+07:00')
const nowMonNoon = getEffectiveNow()
const budiRecs = getMockRecords().filter(r => r.employee_name === BUDI)
const resolvedMon = resolveSecurityShiftRecordsFixed('shift_2', budiRecs, '2026-11-30', '2026-11-29', nowMonNoon)
assert('7c. Shift II Senin siang belum tercatat (masuk = null)', resolvedMon.masuk === null)
assert('7d. Shift II Senin siang belum tercatat (pulang = null)', resolvedMon.pulang === null)

const btnMon = getAttendanceButtonState('Security', resolvedMon, 'shift_2', '2026-11-30', nowMonNoon)
assert('7e. Tombol check-in Shift II Senin aktif (can_masuk)', btnMon.status === 'can_masuk')

const monIn = simulateMockSubmitAttendance({
  employee_name: BUDI,
  category: 'Security',
  attendance_type: 'masuk',
  shift: 'shift_2',
  selfie_base64: 'data:image/jpeg;base64,budi_mon_in',
  idempotency_key: 'idemp_budi_mon_in',
  latitude: -6.175392,
  longitude: 106.827153,
})
assert('7f. Check-in Shift II Senin berhasil', Boolean(monIn.success))
assert('7g. Work date Senin adalah 2026-11-30', monIn.data?.work_date === '2026-11-30')

console.log('\n============================================================')
console.log(`HASIL AKHIR: ${passCount} lulus, ${failCount} gagal.`)
console.log('============================================================')
if (failCount > 0) process.exit(1)
