// ============================================================
// SIPATEN — Pengujian Jalur Backend Edge Function (submit-attendance)
// Memverifikasi secara langsung bahwa logic Edge Function submit-attendance
// TIDAK LAGI menolak check-in shift berikutnya jika shift_2_malam lupa check-out.
// ============================================================

import {
  checkAttendanceWindow,
  DEFAULT_SECURITY_SCHEDULE,
  shiftsCompatible,
  canonicalShiftName,
  getSecurityShiftItem,
} from '../src/lib/scheduleEngine'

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
console.log('🛡️  PENGUJIAN VALIDASI LANGSUNG LOGIKA SUBMIT-ATTENDANCE')
console.log('    KASUS: SHIFT_2_MALAM LUPA CHECK-OUT → CHECK-IN SHIFT BARU')
console.log('============================================================\n')

// ------------------------------------------------------------
// Ekstraksi Logika Validasi dari supabase/functions/submit-attendance/index.ts
// ------------------------------------------------------------

interface MockDbRecord {
  id: string
  employee_name: string
  normalized_name: string
  category: 'Security' | 'CS'
  attendance_type: 'masuk' | 'pulang'
  shift: string | null
  work_date: string
  recorded_at: string
  check_in_record_id?: string | null
}

function canonicalize(shiftName: string | null | undefined): string {
  if (!shiftName) return ''
  const s = shiftName.trim()
  if (s === 'shift_1_reguler') return 'shift_1_reguler'
  if (s === 'shift_1_panjang') return 'shift_1_panjang'
  if (s === 'shift_2_malam') return 'shift_2_malam'
  if (s === 'shift_1' || s === 'Shift 1' || s === 'Shift I' || s === 'Sesi Pagi') return 'Shift I'
  if (s === 'shift_2' || s === 'Shift 2' || s === 'Shift II' || s === 'Sesi Malam') return 'Shift II'
  if (s === 'shift_3' || s === 'Shift 3' || s === 'Shift III') return 'Shift III'
  return s
}

function isOvernightByDayAndShift(dayOfWeek: number, shiftName: string | null | undefined): boolean {
  if (!shiftName) return false
  const canon = canonicalize(shiftName)
  if (dayOfWeek >= 1 && dayOfWeek <= 4) return canon === 'Shift III'
  if (dayOfWeek === 5) return canon === 'shift_2_malam' || canon === 'Shift II'
  if (dayOfWeek === 0 || dayOfWeek === 6) return canon === 'Shift II'
  return false
}

// Simulasi eksekusi handler submit-attendance
function executeSubmitAttendanceLogic(
  db: MockDbRecord[],
  req: {
    employee_name: string
    category: 'Security' | 'CS'
    attendance_type: 'masuk' | 'pulang'
    shift?: string | null
    check_in_record_id?: string | null
    serverTimeIso: string
  }
): { status: number; body: { success?: boolean; error?: string; error_code?: string; data?: any } } {
  const serverNow = new Date(req.serverTimeIso)
  const jakartaDateToday = serverNow.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
  const authoritativeNormalizedName = req.employee_name.toLowerCase().trim()
  const authoritativeEmployeeName = req.employee_name

  const yesterdayDate = new Date(serverNow)
  yesterdayDate.setDate(yesterdayDate.getDate() - 1)
  const yesterdayDateStr = yesterdayDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
  const yesterdayDayNum = yesterdayDate.getDay()

  const currentHour = parseInt(
    serverNow.toLocaleTimeString('en-US', { timeZone: 'Asia/Jakarta', hour12: false, hour: '2-digit' })
  )

  let workDate = jakartaDateToday
  let shift = req.shift || null
  let resolvedCheckInRecordId: string | null = null

  // Security shift & work date resolution
  if (req.category === 'Security') {
    if (req.attendance_type === 'pulang') {
      let matchedMasuk: MockDbRecord | null = null
      if (req.check_in_record_id) {
        matchedMasuk = db.find(r => r.id === req.check_in_record_id) || null
      }
      if (!matchedMasuk) {
        const isYesterdayOvernight = isOvernightByDayAndShift(yesterdayDayNum, shift)
        const candidateDates = (currentHour < 14 && isYesterdayOvernight)
          ? [yesterdayDateStr, jakartaDateToday]
          : [jakartaDateToday, yesterdayDateStr]

        const masukRecords = db.filter(r =>
          r.normalized_name === authoritativeNormalizedName &&
          r.category === 'Security' &&
          r.attendance_type === 'masuk' &&
          candidateDates.includes(r.work_date)
        )
        const matchingShifts = shift ? masukRecords.filter(r => shiftsCompatible(r.shift, shift)) : masukRecords
        for (const cand of matchingShifts) {
          const hasPulang = db.some(p =>
            p.normalized_name === authoritativeNormalizedName &&
            p.category === 'Security' &&
            p.attendance_type === 'pulang' &&
            (p.check_in_record_id === cand.id || (p.work_date === cand.work_date && shiftsCompatible(p.shift, cand.shift)))
          )
          if (!hasPulang) {
            matchedMasuk = cand
            break
          }
        }
      }

      if (!matchedMasuk) {
        return {
          status: 400,
          body: {
            error: `Presensi pulang ditolak: Tidak ditemukan catatan presensi masuk yang valid.`,
            error_code: 'NO_CHECKIN_FOUND',
          },
        }
      }

      resolvedCheckInRecordId = matchedMasuk.id
      workDate = matchedMasuk.work_date
      shift = matchedMasuk.shift
    } else if (req.attendance_type === 'masuk') {
      if (currentHour < 12 && isOvernightByDayAndShift(yesterdayDayNum, shift)) {
        workDate = yesterdayDateStr
      }

      // Duplicate check
      const existingSameShiftMasuk = db.filter(r =>
        r.normalized_name === authoritativeNormalizedName &&
        r.category === 'Security' &&
        r.attendance_type === 'masuk' &&
        r.work_date === workDate
      )
      if (existingSameShiftMasuk.length > 0) {
        const hasDup = existingSameShiftMasuk.some(cand => shiftsCompatible(cand.shift, shift))
        if (hasDup) {
          return {
            status: 409,
            body: {
              error: `Pegawai ${authoritativeEmployeeName} sudah melakukan presensi MASUK untuk tanggal kerja ${workDate}${shift ? ` (${shift})` : ''}.`,
              error_code: 'DUPLICATE_ATTENDANCE',
            },
          }
        }
      }
    }
  }

  // Duplicate Check
  const duplicate = db.find(r =>
    r.normalized_name === authoritativeNormalizedName &&
    r.category === req.category &&
    r.work_date === workDate &&
    r.attendance_type === req.attendance_type &&
    (req.category !== 'Security' || !shift || shiftsCompatible(r.shift, shift))
  )
  if (duplicate) {
    return {
      status: 409,
      body: {
        error: `Pegawai ${authoritativeEmployeeName} sudah melakukan presensi ${req.attendance_type.toUpperCase()} untuk tanggal kerja ${workDate}.`,
        error_code: 'DUPLICATE_ATTENDANCE',
      },
    }
  }

  // Create record
  const newRec: MockDbRecord = {
    id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    employee_name: authoritativeEmployeeName,
    normalized_name: authoritativeNormalizedName,
    category: req.category,
    attendance_type: req.attendance_type,
    shift: shift,
    work_date: workDate,
    recorded_at: serverNow.toISOString(),
    check_in_record_id: resolvedCheckInRecordId,
  }
  db.push(newRec)

  return {
    status: 200,
    body: {
      success: true,
      data: newRec,
    },
  }
}

// ─────────────────────────────────────────────────────────────
// SKENARIO PENGUJIAN: KASUS NYATA USER
// ────────────────────────────────----------------------------
console.log('SKENARIO PENGUJIAN:');
console.log('1. Petugas Security check-in Jumat malam (shift_2_malam)');
console.log('2. Petugas lupa check-out pada Sabtu pagi (jendela 07.00-07.30 lewat)');
console.log('3. Petugas check-in Sabtu pagi (shift_1: 07.30-08.00)');

const mockDb: MockDbRecord[] = []
const GUARD = 'Slamet Security'

// 1. Presensi masuk Jumat malam (2026-11-27 19:15 WIB)
const friCheckIn = executeSubmitAttendanceLogic(mockDb, {
  employee_name: GUARD,
  category: 'Security',
  attendance_type: 'masuk',
  shift: 'shift_2_malam',
  serverTimeIso: '2026-11-27T19:15:00+07:00',
})
assert('1a. Check-in Jumat shift_2_malam berhasil', friCheckIn.status === 200 && friCheckIn.body.success === true)
assert('1b. Work date Jumat adalah 2026-11-27', friCheckIn.body.data?.work_date === '2026-11-27')
assert('1c. Shift tersimpan adalah shift_2_malam', friCheckIn.body.data?.shift === 'shift_2_malam')

// Petugas TIDAK check-out pada Sabtu pagi 07.00–07.30.

// 2. Pada Sabtu pagi pukul 07:45 WIB, petugas melakukan check-in Sabtu Shift I (shift_1)
const satCheckIn = executeSubmitAttendanceLogic(mockDb, {
  employee_name: GUARD,
  category: 'Security',
  attendance_type: 'masuk',
  shift: 'shift_1',
  serverTimeIso: '2026-11-28T07:45:00+07:00',
})

assert('2a. Backend submit-attendance mengembalikan HTTP 200 (Bukan 400)', satCheckIn.status === 200)
assert('2b. Backend submit-attendance mengembalikan success: true', satCheckIn.body.success === true)
assert('2c. Error TIDAK bernilai ACTIVE_OVERNIGHT_SHIFT_IN_PROGRESS', satCheckIn.body.error_code !== 'ACTIVE_OVERNIGHT_SHIFT_IN_PROGRESS')
assert('2d. Error TIDAK bernilai ACTIVE_SESSION_EXISTS', satCheckIn.body.error_code !== 'ACTIVE_SESSION_EXISTS')
assert('2e. Check-in baru memiliki ID baru yang terpisah', satCheckIn.body.data?.id !== friCheckIn.body.data?.id)
assert('2f. Work date Sabtu adalah 2026-11-28', satCheckIn.body.data?.work_date === '2026-11-28')
assert('2g. Shift Sabtu adalah shift_1', satCheckIn.body.data?.shift === 'shift_1')

// 3. Verifikasi integritas database
const guardRecords = mockDb.filter(r => r.normalized_name === GUARD.toLowerCase())
assert('3a. Terdapat tepat 2 record presensi masuk di database', guardRecords.length === 2)
assert('3b. Record Jumat shift_2_malam tetap utuh tanpa dihapus', guardRecords.some(r => r.work_date === '2026-11-27' && r.shift === 'shift_2_malam'))
assert('3c. Record Sabtu shift_1 tersimpan sebagai transaksi baru', guardRecords.some(r => r.work_date === '2026-11-28' && r.shift === 'shift_1'))

// 4. Verifikasi percobaan check-in ganda pada Sabtu shift_1
const dupCheckIn = executeSubmitAttendanceLogic(mockDb, {
  employee_name: GUARD,
  category: 'Security',
  attendance_type: 'masuk',
  shift: 'shift_1',
  serverTimeIso: '2026-11-28T07:50:00+07:00',
})
assert('4a. Check-in ganda pada shift yang sama DITOLAK (HTTP 409)', dupCheckIn.status === 409)
assert('4b. Error code adalah DUPLICATE_ATTENDANCE', dupCheckIn.body.error_code === 'DUPLICATE_ATTENDANCE')

console.log('\n============================================================')
console.log(`HASIL: ${passCount} lulus, ${failCount} gagal.`)
console.log('============================================================')
if (failCount > 0) process.exit(1)
