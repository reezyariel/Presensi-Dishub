// ============================================================
// SIPATEN — Security Overnight Check-Out Flow Resolver
// Pure deterministic helpers for resolving H+1 overnight sessions:
// 1. Check previous night's overnight shift BEFORE displaying new shifts
// 2. If still within checkout window -> prioritize previous checkout
// 3. If checkout window has expired -> report missed checkout without locking today's shifts
// ============================================================

import { formatInTimeZone } from 'date-fns-tz'
import type { AttendanceRecord, SecurityShiftOption } from '../types/attendance'
import {
  isOvernightSecurityShift,
  isCheckoutWindowExpired,
  shiftsCompatible,
  getAutoSelectSecurityShift,
  getSecurityAvailableOptions,
  getSecurityShiftItem,
  getSecurityShiftDisplayLabel,
} from './scheduleEngine'

const TIMEZONE = 'Asia/Jakarta'

export interface MissedOvernightCheckoutInfo {
  masuk: AttendanceRecord
  shiftLabel: string
  outStart: string
  outEnd: string
}

export interface CompletedOvernightCheckoutInfo {
  masuk: AttendanceRecord
  pulang: AttendanceRecord
}

export interface SecurityDashboardFlowState {
  ongoingRecord: AttendanceRecord | null
  targetShift: SecurityShiftOption | null
  todayRecords: {
    masuk: AttendanceRecord | null
    pulang: AttendanceRecord | null
  }
  completedOvernightInfo: CompletedOvernightCheckoutInfo | null
  missedOvernightInfo: MissedOvernightCheckoutInfo | null
}

/**
 * Checks whether a given check-in record already has a paired check-out record.
 */
export function isSecurityCheckInClosed(
  masukRecord: AttendanceRecord,
  pulangList: AttendanceRecord[],
): boolean {
  return pulangList.some(p =>
    (p.check_in_record_id && p.check_in_record_id === masukRecord.id) ||
    (!p.check_in_record_id &&
      p.work_date === masukRecord.work_date &&
      shiftsCompatible(p.shift, masukRecord.shift))
  )
}

/**
 * Normalizes a shift option if a human-readable Friday label was stored in DB
 * so schedule lookup functions always resolve the proper overnight timings.
 */
function normalizeFridayDisplayAlias(
  workDateStr: string,
  shift: string | null | undefined,
): SecurityShiftOption | null {
  if (!shift) return null
  const s = shift.trim()
  if (s === 'Shift II — Malam' || s === 'Shift II - Malam' || s === 'Shift II Malam') {
    return 'shift_2_malam'
  }
  if (s === 'Shift I — Panjang (12 Jam)' || s === 'Shift I - Panjang (12 Jam)' || s === 'Shift I Panjang') {
    return 'shift_1_panjang'
  }
  if (s === 'Shift I — Reguler' || s === 'Shift I - Reguler' || s === 'Shift I Reguler') {
    return 'shift_1_reguler'
  }
  // Keep standard options intact
  void workDateStr
  return s as SecurityShiftOption
}

/**
 * Resolves the relevant check-in and check-out records for a specific
 * Security shift option across today and yesterday (for overnight crossovers).
 */
export function resolveSecurityShiftRecords(
  targetShift: SecurityShiftOption | null,
  records: AttendanceRecord[],
  currentDateStr: string,
  yesterdayDateStr: string,
  now: Date,
): { masuk: AttendanceRecord | null; pulang: AttendanceRecord | null } {
  if (!targetShift) return { masuk: null, pulang: null }

  const secMasukList = records.filter(r => r.category === 'Security' && r.attendance_type === 'masuk')
  const secPulangList = records.filter(r => r.category === 'Security' && r.attendance_type === 'pulang')

  // 1. Check if targetShift corresponds to yesterday's overnight check-in that is NOT closed and NOT expired
  const yestOvernightOngoing = secMasukList.find(r => {
    const normShift = normalizeFridayDisplayAlias(yesterdayDateStr, r.shift)
    return (
      r.work_date === yesterdayDateStr &&
      shiftsCompatible(r.shift, targetShift) &&
      isOvernightSecurityShift(yesterdayDateStr, normShift) &&
      !isSecurityCheckInClosed(r, secPulangList) &&
      !isCheckoutWindowExpired(yesterdayDateStr, normShift, now)
    )
  })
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

  // Shift semalam (yesterday) yang sudah closed atau sudah expired TIDAK diambil sebagai transaksi hari ini.
  return { masuk: null, pulang: null }
}

/**
 * Resolves the complete Security dashboard state for H+1 overnight flow:
 * - Inspects yesterday's overnight check-in BEFORE selecting today's new shift.
 * - If still inside checkout window -> focuses the dashboard on yesterday's check-out.
 * - If checkout window has expired -> surfaces missedOvernightInfo WITHOUT locking today's check-in.
 */
export function resolveSecurityDashboardFlow(
  records: AttendanceRecord[],
  currentSelectedShift: SecurityShiftOption | null,
  todayStr: string,
  yesterdayStr: string,
  now: Date,
): SecurityDashboardFlowState {
  const secMasukList = records.filter(r => r.category === 'Security' && r.attendance_type === 'masuk')
  const secPulangList = records.filter(r => r.category === 'Security' && r.attendance_type === 'pulang')

  // 1. Check yesterday's overnight shift that is unclosed & still inside checkout window
  const unclosedYesterdayOvernightOngoing = secMasukList.find(r => {
    const normShift = normalizeFridayDisplayAlias(yesterdayStr, r.shift)
    return (
      r.work_date === yesterdayStr &&
      isOvernightSecurityShift(yesterdayStr, normShift) &&
      !isSecurityCheckInClosed(r, secPulangList) &&
      !isCheckoutWindowExpired(yesterdayStr, normShift, now)
    )
  }) || null

  // 2. Check today's unclosed shift whose checkout window has not expired
  const unclosedTodayOngoing = secMasukList.find(r => {
    const normShift = normalizeFridayDisplayAlias(todayStr, r.shift)
    return (
      r.work_date === todayStr &&
      !isSecurityCheckInClosed(r, secPulangList) &&
      !isCheckoutWindowExpired(todayStr, normShift, now)
    )
  }) || null

  // Prioritize today's ongoing check-in if already started, otherwise yesterday's active overnight checkout
  const ongoingRecord = unclosedTodayOngoing || unclosedYesterdayOvernightOngoing

  // 3. Check if yesterday's overnight shift was completed today (banner shown until 14:00 WIB)
  const jakartaHour = Number(formatInTimeZone(now, TIMEZONE, 'H'))
  let completedOvernightInfo: CompletedOvernightCheckoutInfo | null = null
  if (!ongoingRecord && jakartaHour < 14) {
    const yOvernightMasuk = secMasukList.find(r => {
      const normShift = normalizeFridayDisplayAlias(yesterdayStr, r.shift)
      return (
        r.work_date === yesterdayStr &&
        isOvernightSecurityShift(yesterdayStr, normShift) &&
        isSecurityCheckInClosed(r, secPulangList)
      )
    }) || null

    if (yOvernightMasuk) {
      const yPulang = secPulangList.find(p =>
        (p.check_in_record_id && p.check_in_record_id === yOvernightMasuk.id) ||
        (!p.check_in_record_id &&
          p.work_date === yesterdayStr &&
          shiftsCompatible(p.shift, yOvernightMasuk.shift))
      ) || null

      if (yPulang) {
        completedOvernightInfo = { masuk: yOvernightMasuk, pulang: yPulang }
      }
    }
  }

  // 4. Check if yesterday's overnight shift MISSED checkout (window expired, still unclosed)
  // This NEVER blocks today's shift check-in!
  let missedOvernightInfo: MissedOvernightCheckoutInfo | null = null
  const yOvernightMissed = secMasukList.find(r => {
    const normShift = normalizeFridayDisplayAlias(yesterdayStr, r.shift)
    return (
      r.work_date === yesterdayStr &&
      isOvernightSecurityShift(yesterdayStr, normShift) &&
      !isSecurityCheckInClosed(r, secPulangList) &&
      isCheckoutWindowExpired(yesterdayStr, normShift, now)
    )
  }) || null

  if (yOvernightMissed && !unclosedYesterdayOvernightOngoing) {
    const normShift = normalizeFridayDisplayAlias(yesterdayStr, yOvernightMissed.shift)
    let outStart = '07:30'
    let outEnd = '08:00'
    try {
      const item = getSecurityShiftItem(yesterdayStr, normShift)
      if (item?.out_start) outStart = item.out_start
      if (item?.out_end) outEnd = item.out_end
    } catch {
      // keep defaults
    }
    missedOvernightInfo = {
      masuk: yOvernightMissed,
      shiftLabel: getSecurityShiftDisplayLabel(yOvernightMissed.shift, yesterdayStr),
      outStart,
      outEnd,
    }
  }

  // 5. Determine target shift for the main card
  let targetShift: SecurityShiftOption | null = null
  const yesterdayOvernightShift = completedOvernightInfo?.masuk.shift || missedOvernightInfo?.masuk.shift || null
  const isStaleYesterdayShift = Boolean(
    currentSelectedShift &&
    yesterdayOvernightShift &&
    shiftsCompatible(currentSelectedShift, yesterdayOvernightShift)
  )

  if (ongoingRecord?.shift) {
    targetShift = normalizeFridayDisplayAlias(ongoingRecord.work_date, ongoingRecord.shift) ||
      (ongoingRecord.shift as SecurityShiftOption)
  } else {
    const autoShift = getAutoSelectSecurityShift(todayStr, now)
    const availableToday = getSecurityAvailableOptions(todayStr)
    if (autoShift && availableToday.includes(autoShift)) {
      targetShift = autoShift
    } else if (currentSelectedShift && !isStaleYesterdayShift && availableToday.includes(currentSelectedShift)) {
      targetShift = currentSelectedShift
    } else {
      targetShift = availableToday[0] || null
    }
  }

  const resolved = resolveSecurityShiftRecords(
    targetShift,
    records,
    todayStr,
    yesterdayStr,
    now,
  )

  return {
    ongoingRecord,
    targetShift,
    todayRecords: resolved,
    completedOvernightInfo,
    missedOvernightInfo,
  }
}
