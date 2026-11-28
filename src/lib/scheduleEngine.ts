// ============================================================
// SIPATEN — Schedule Engine (Dynamic DB-backed)
// CS masuk: open=07:30, ontime_deadline=08:00, close=11:59
//   before open        → tombol disabled (presensi ditolak)
//   open..deadline     → tombol aktif, status tepat_waktu
//   deadline+1..close  → tombol aktif, status terlambat
//   after close        → tombol disabled (presensi ditolak)
// Security: 3-shift rotation with Thu/Fri +N min offset
// Reads authoritative schedule from attendance_settings
// ============================================================

import type { ShiftType, SecurityShiftOption, WeekendSession, AttendanceType, AttendanceStatus, ScheduleInfo, AttendanceRecord, SecurityShiftItem, SecurityDayGroup, SecurityScheduleConfig } from '../types/attendance'
import { formatInTimeZone, toZonedTime } from 'date-fns-tz'
import { getDay, parseISO, subDays } from 'date-fns'
import { supabase } from './supabase'
import {
  getEffectiveNow,
  getEffectiveNowJakarta,
  getEffectiveTodayJakarta,
  isMockClockActive,
  setMockClock,
  clearMockClock,
  DEV_CLOCK_PRESETS,
  subscribeToMockClock,
  type MockClockPreset,
  type MockClockState,
} from './mockClock'

export {
  getEffectiveNow,
  getEffectiveNowJakarta,
  getEffectiveTodayJakarta,
  isMockClockActive,
  setMockClock,
  clearMockClock,
  DEV_CLOCK_PRESETS,
  subscribeToMockClock,
  type MockClockPreset,
  type MockClockState,
}

export const TIMEZONE = 'Asia/Jakarta'

// Day of week helpers (0=Sun, 1=Mon, ... 4=Thu, 5=Fri, 6=Sat)
export function getJakartaDayOfWeek(date: Date | string): number {
  const d = typeof date === 'string' ? parseISO(date) : date
  const zoned = toZonedTime(d, TIMEZONE)
  return getDay(zoned)
}

export const isThursdayOrFriday = (date: Date | string): boolean => {
  const day = getJakartaDayOfWeek(date)
  return day === 4 || day === 5
}

// Saturday = 6, Sunday = 0
export function isWeekend(date: Date | string): boolean {
  const day = getJakartaDayOfWeek(date)
  return day === 0 || day === 6
}

export function isFriday(date: Date | string): boolean {
  return getJakartaDayOfWeek(date) === 5
}

export function isMonToThu(date: Date | string): boolean {
  const day = getJakartaDayOfWeek(date)
  return day >= 1 && day <= 4
}

// ─────────────────────────────────────────────────────────────
// CS Schedule Types & Defaults
// ─────────────────────────────────────────────────────────────
export interface CSScheduleWindow {
  /** Waktu tombol mulai aktif (sebelumnya: presensi ditolak) */
  open: string           // HH:mm
  /** Batas akhir status tepat_waktu (inklusif). Setelah ini = terlambat. */
  ontime_deadline: string // HH:mm
  /** Waktu penutupan jendela (setelahnya: presensi ditolak) */
  close: string          // HH:mm

  // Backward compatibility aliases:
  start?: string
  end?: string
}

export interface CSSchedule {
  masuk: CSScheduleWindow
  istirahat: { start: string; end: string }
  pulang: { start: string; end: string }
}

export const DEFAULT_CS_SCHEDULE: CSSchedule = {
  masuk: { open: '07:30', ontime_deadline: '08:00', close: '11:59', start: '07:30', end: '08:00' },
  istirahat: { start: '12:00', end: '14:00' },
  pulang: { start: '16:00', end: '18:00' },
}

// Legacy alias — keep for backward compat (reads from new structure)
export const CS_SCHEDULE = {
  masuk: { start: DEFAULT_CS_SCHEDULE.masuk.open, windowEnd: DEFAULT_CS_SCHEDULE.masuk.ontime_deadline },
  istirahat: { start: DEFAULT_CS_SCHEDULE.istirahat.start, windowEnd: DEFAULT_CS_SCHEDULE.istirahat.end },
  pulang: { start: DEFAULT_CS_SCHEDULE.pulang.start, windowEnd: DEFAULT_CS_SCHEDULE.pulang.end },
} as const

// ─────────────────────────────────────────────────────────────
// Security Schedule Types & Defaults
// ─────────────────────────────────────────────────────────────
export interface ShiftSchedule {
  start: string
  window_end: string
  end: string
  end_window_end: string
  end_next_day: boolean
  end_window_end_next_day: boolean
}

export const DEFAULT_DAY_GROUPS: SecurityScheduleConfig['day_groups'] = {
  mon_thu: {
    name: 'Senin – Kamis',
    days: [1, 2, 3, 4],
    shifts: [
      {
        id: 'shift_1',
        shift_name: 'Shift I',
        label: 'Shift I',
        shift_number: 1,
        in_start: '07:00',
        in_end: '07:30',
        out_start: '16:00',
        out_end: '16:30',
        out_next_day: false,
      },
      {
        id: 'shift_2',
        shift_name: 'Shift II',
        label: 'Shift II',
        shift_number: 2,
        in_start: '15:00',
        in_end: '15:30',
        out_start: '19:30',
        out_end: '20:00',
        out_next_day: false,
      },
      {
        id: 'shift_3',
        shift_name: 'Shift III',
        label: 'Shift III',
        shift_number: 3,
        in_start: '19:30',
        in_end: '20:00',
        out_start: '07:30',
        out_end: '08:00',
        out_next_day: true,
      },
    ],
  },
  friday: {
    name: 'Jumat',
    days: [5],
    shifts: [
      {
        id: 'shift_1_reguler',
        shift_name: 'shift_1_reguler',
        label: 'Shift I — Reguler',
        shift_number: 1,
        in_start: '07:00',
        in_end: '07:30',
        out_start: '16:00',
        out_end: '16:30',
        out_next_day: false,
      },
      {
        id: 'shift_1_panjang',
        shift_name: 'shift_1_panjang',
        label: 'Shift I — Panjang (12 Jam)',
        shift_number: 2,
        in_start: '07:00',
        in_end: '07:30',
        out_start: '19:00',
        out_end: '19:30',
        out_next_day: false,
      },
      {
        id: 'shift_2_malam',
        shift_name: 'shift_2_malam',
        label: 'Shift II — Malam',
        shift_number: 3,
        in_start: '19:00',
        in_end: '19:30',
        out_start: '07:00',
        out_end: '07:30',
        out_next_day: true,
      },
    ],
  },
  weekend: {
    name: 'Sabtu – Minggu',
    days: [6, 0],
    shifts: [
      {
        id: 'shift_1',
        shift_name: 'Shift I',
        label: 'Shift I — Pagi',
        shift_number: 1,
        in_start: '07:30',
        in_end: '08:00',
        out_start: '20:00',
        out_end: '20:30',
        out_next_day: false,
      },
      {
        id: 'shift_2',
        shift_name: 'Shift II',
        label: 'Shift II — Malam',
        shift_number: 2,
        in_start: '20:00',
        in_end: '20:30',
        out_start: '07:30',
        out_end: '08:00',
        out_next_day: true,
      },
    ],
  },
}

export interface SecuritySchedule {
  thursday_friday_shift_minutes: number
  shifts: Record<ShiftType, ShiftSchedule>
  day_groups?: SecurityScheduleConfig['day_groups']
}

export const DEFAULT_SECURITY_SCHEDULE: SecuritySchedule = {
  thursday_friday_shift_minutes: 0,
  shifts: {
    'Shift I': {
      start: '07:00', window_end: '07:30',
      end: '16:00', end_window_end: '16:30',
      end_next_day: false, end_window_end_next_day: false,
    },
    'Shift II': {
      start: '15:00', window_end: '15:30',
      end: '19:30', end_window_end: '20:00',
      end_next_day: false, end_window_end_next_day: false,
    },
    'Shift III': {
      start: '19:30', window_end: '20:00',
      end: '07:30', end_window_end: '08:00',
      end_next_day: true, end_window_end_next_day: true,
    },
    // Numeric aliases (Shift 1/2/3) — same as Roman numerals
    'Shift 1': {
      start: '07:00', window_end: '07:30',
      end: '16:00', end_window_end: '16:30',
      end_next_day: false, end_window_end_next_day: false,
    },
    'Shift 2': {
      start: '15:00', window_end: '15:30',
      end: '19:30', end_window_end: '20:00',
      end_next_day: false, end_window_end_next_day: false,
    },
    'Shift 3': {
      start: '19:30', window_end: '20:00',
      end: '07:30', end_window_end: '08:00',
      end_next_day: true, end_window_end_next_day: true,
    },
  },
  day_groups: DEFAULT_DAY_GROUPS,
}

// ─────────────────────────────────────────────────────────────
// Weekend Security Schedule (Sabtu & Minggu)
// Jendela masuk: Sesi Pagi 08:00–08:30, Sesi Malam 20:00–20:30
// ─────────────────────────────────────────────────────────────
export interface WeekendSessionSchedule {
  open: string        // HH:mm — mulai jendela masuk
  close: string       // HH:mm — tutup jendela masuk (inklusif)
  out_start?: string  // HH:mm — mulai jendela pulang
  out_end?: string    // HH:mm — tutup jendela pulang
}

export interface SecurityWeekendSchedule {
  sesiPagi: WeekendSessionSchedule
  sesiMalam: WeekendSessionSchedule
}

export const DEFAULT_SECURITY_WEEKEND_SCHEDULE: SecurityWeekendSchedule = {
  sesiPagi:  { open: '07:30', close: '08:00', out_start: '20:00', out_end: '20:30' },
  sesiMalam: { open: '20:00', close: '20:30', out_start: '07:30', out_end: '08:00' },
}

/**
 * Normalizes any shift representation to standard canonical form:
 * 'Shift 1' -> 'Shift I'
 * 'Shift 2' -> 'Shift II'
 * 'Shift 3' -> 'Shift III'
 * 'Sesi Pagi' -> 'Shift I'
 * 'Sesi Malam' -> 'Shift II'
 */
export function canonicalShiftName(shift: string | null | undefined): string {
  if (!shift) return ''
  const s = shift.trim()
  if (s === 'shift_1_reguler' || s === 'Shift I — Reguler' || s === 'Shift I - Reguler' || s === 'Shift I Reguler') return 'shift_1_reguler'
  if (s === 'shift_1_panjang' || s === 'Shift I — Panjang (12 Jam)' || s === 'Shift I - Panjang (12 Jam)' || s === 'Shift I Panjang') return 'shift_1_panjang'
  if (s === 'shift_2_malam' || s === 'Shift II — Malam' || s === 'Shift II - Malam' || s === 'Shift II Malam') return 'shift_2_malam'
  // Mon–Thu internal IDs (from DEFAULT_DAY_GROUPS and DB day_groups)
  if (s === 'shift_1') return 'Shift I'
  if (s === 'shift_2') return 'Shift II'
  if (s === 'shift_3') return 'Shift III'
  if (s === 'Shift 1' || s === 'Shift I' || s === 'Sesi Pagi' || s === 'Shift I — Pagi' || s === 'Shift I - Pagi' || s === 'Shift I Pagi') return 'Shift I'
  if (s === 'Shift 2' || s === 'Shift II' || s === 'Sesi Malam') return 'Shift II'
  if (s === 'Shift 3' || s === 'Shift III') return 'Shift III'
  return s
}

/**
 * Checks if two security shift identifiers are compatible/refer to the same shift session.
 * Supports legacy aliases ('Shift 1' vs 'Shift I') and Friday variants
 * ('Shift I' <-> 'shift_1_panjang', 'Shift II' <-> 'shift_2_malam').
 */
export function shiftsCompatible(s1: string | null | undefined, s2: string | null | undefined): boolean {
  if (!s1 || !s2) return false
  if (s1 === s2) return true
  const c1 = canonicalShiftName(s1)
  const c2 = canonicalShiftName(s2)
  if (c1 === c2) return true
  if ((c1 === 'Shift I' && c2 === 'shift_1_panjang') || (c2 === 'Shift I' && c1 === 'shift_1_panjang')) return true
  if ((c1 === 'Shift II' && c2 === 'shift_2_malam') || (c2 === 'Shift II' && c1 === 'shift_2_malam')) return true
  return false
}

/**
 * Returns human-readable display label for any security shift option or internal ID.
 * Maps Friday internal IDs ('shift_1_reguler', 'shift_1_panjang', 'shift_2_malam')
 * to standard user-facing labels:
 * - 'shift_1_reguler' -> 'Shift I — Reguler'
 * - 'shift_1_panjang' -> 'Shift I — Panjang (12 Jam)'
 * - 'shift_2_malam'   -> 'Shift II — Malam'
 * If workDateStr is provided, retrieves the contextual shift item label if available.
 */
export function getSecurityShiftDisplayLabel(
  shift: SecurityShiftOption | string | null | undefined,
  workDateStr?: string
): string {
  if (!shift) return ''
  const s = shift.trim()
  if (s === 'shift_1_reguler') return 'Shift I — Reguler'
  if (s === 'shift_1_panjang') return 'Shift I — Panjang (12 Jam)'
  if (s === 'shift_2_malam') return 'Shift II — Malam'

  if (workDateStr) {
    try {
      const item = getSecurityShiftItem(workDateStr, s as SecurityShiftOption)
      if (item && item.label) {
        return item.label
      }
    } catch {
      // ignore
    }
  }

  if (s === 'shift_1' || s === 'Shift 1' || s === 'Shift I') return 'Shift I'
  if (s === 'shift_2' || s === 'Shift 2' || s === 'Shift II') return 'Shift II'
  if (s === 'shift_3' || s === 'Shift 3' || s === 'Shift III') return 'Shift III'
  return s
}

/**
 * Returns available SecurityShiftOptions for the given work date in Asia/Jakarta.
 * Returns internal shift IDs (from DEFAULT_DAY_GROUPS) so the payload sent to the
 * backend matches the IDs stored in day_groups.shifts[].id.
 * - Senin–Kamis: returns ['shift_1', 'shift_2', 'shift_3'] (internal IDs)
 * - Jumat:       returns ['shift_1_reguler', 'shift_1_panjang', 'shift_2_malam']
 * - Sabtu–Minggu: returns ['shift_1', 'shift_2'] (internal IDs)
 */
export function getSecurityAvailableOptions(workDateStr: string): SecurityShiftOption[] {
  const day = getJakartaDayOfWeek(workDateStr)
  if (day === 0 || day === 6) {
    // Weekend: use IDs from DEFAULT_DAY_GROUPS.weekend
    return ['shift_1', 'shift_2']
  }
  if (day === 5) {
    return ['shift_1_reguler', 'shift_1_panjang', 'shift_2_malam']
  }
  // Mon–Thu: use IDs from DEFAULT_DAY_GROUPS.mon_thu
  return ['shift_1', 'shift_2', 'shift_3']
}

/**
 * Returns true if the given SecurityShiftOption is a weekend session label.
 */
export function isWeekendSession(shift: SecurityShiftOption | null): shift is WeekendSession {
  return shift === 'Sesi Pagi' || shift === 'Sesi Malam'
}

/**
 * Returns the WeekendSessionSchedule for a given session label.
 */
export function getWeekendSessionSchedule(session: WeekendSession): WeekendSessionSchedule {
  const ws = getSecurityWeekendScheduleSync()
  return session === 'Sesi Pagi' ? ws.sesiPagi : ws.sesiMalam
}

/**
 * Determines whether a specific shift on a given work date is an overnight (cross-midnight) shift.
 * - Senin–Kamis: shift_3 / Shift III (19:30 – 07:30 H+1)
 * - Jumat: shift_2_malam / Shift II (19:00 – 07:00 H+1)
 * - Sabtu–Minggu: shift_2 / Shift II / Sesi Malam (20:00 – 07:30 H+1)
 */
export function isOvernightSecurityShift(
  workDateStr: string,
  shift: SecurityShiftOption | null,
): boolean {
  if (!shift) return false
  const day = getJakartaDayOfWeek(workDateStr)
  const canon = canonicalShiftName(shift)
  if (day >= 1 && day <= 4) {
    // shift_3 is the internal ID for Shift III (Mon–Thu overnight)
    return shift === 'shift_3' || canon === 'Shift III'
  }
  if (day === 5) {
    return shift === 'shift_2_malam' || canon === 'Shift II'
  }
  if (day === 0 || day === 6) {
    // shift_2 is the internal ID for Shift II Malam (weekend overnight)
    return shift === 'shift_2' || canon === 'Shift II' || shift === 'Sesi Malam'
  }
  return false
}

/**
 * Determines whether a shift being checked out on checkoutDate (early morning, e.g. < 12:00 WIB)
 * is an overnight shift that started yesterday.
 * - Monday morning (< 12:00): Sunday's shift_2 / Shift II / Sesi Malam
 * - Tuesday-Friday morning (< 12:00): Mon-Thu's shift_3 / Shift III
 * - Saturday morning (< 12:00): Friday's shift_2_malam / Shift II
 * - Sunday morning (< 12:00): Saturday's shift_2 / Shift II / Sesi Malam
 */
export function isOvernightCheckout(
  checkoutDateStr: string,
  shift: SecurityShiftOption | null,
): boolean {
  if (!shift) return false
  const day = getJakartaDayOfWeek(checkoutDateStr)
  const canon = canonicalShiftName(shift)
  // If checkout is on Monday (1), the overnight shift from Sunday was shift_2 / Shift II / Sesi Malam
  if (day === 1) return shift === 'shift_2' || canon === 'Shift II' || shift === 'Sesi Malam'
  // If checkout is on Tuesday-Friday (2..5), the overnight shift was shift_3 / Shift III
  if (day >= 2 && day <= 5) return shift === 'shift_3' || canon === 'Shift III'
  // If checkout is on Saturday (6), the overnight shift from Friday was shift_2_malam or Shift II
  if (day === 6) return shift === 'shift_2_malam' || canon === 'Shift II'
  // If checkout is on Sunday (0), the overnight shift from Saturday was shift_2 / Shift II / Sesi Malam
  if (day === 0) return shift === 'shift_2' || canon === 'Shift II' || shift === 'Sesi Malam'
  return false
}

/**
 * Checks whether the check-out window for a security shift on workDateStr has expired
 * relative to the given time in Asia/Jakarta timezone.
 */
export function isCheckoutWindowExpired(
  workDateStr: string,
  shift: SecurityShiftOption | string | null | undefined,
  now: Date = getEffectiveNow(),
): boolean {
  if (!shift || !workDateStr) return true
  try {
    const item = getSecurityShiftItem(workDateStr, shift as SecurityShiftOption)
    if (!item?.out_end) return true

    const [outH, outM] = item.out_end.split(':').map(Number)
    const isNextDay = Boolean(item.out_next_day || isOvernightSecurityShift(workDateStr, shift as SecurityShiftOption))

    // Parse workDateStr into YYYY-MM-DD
    const [y, m, d] = workDateStr.split('-').map(Number)
    const dayOffset = isNextDay ? 1 : 0
    const targetDate = new Date(Date.UTC(y, m - 1, d + dayOffset))
    const targetDateStr = targetDate.toISOString().slice(0, 10)

    const nowJakarta = toZonedTime(now, TIMEZONE)
    const nowDayStr = formatInTimeZone(nowJakarta, TIMEZONE, 'yyyy-MM-dd')
    const nowMins = nowJakarta.getHours() * 60 + nowJakarta.getMinutes()
    const targetEndMins = outH * 60 + outM

    if (nowDayStr > targetDateStr) return true
    if (nowDayStr < targetDateStr) return false
    return nowMins > targetEndMins
  } catch {
    return true
  }
}


/**
 * Returns the exact SecurityShiftItem for the specified work date and shift.
 */
export function getSecurityShiftItem(
  workDateStr: string,
  shift: SecurityShiftOption | null,
): SecurityShiftItem {
  const day = getJakartaDayOfWeek(workDateStr)
  const sec = getSecurityScheduleSync()
  const dayGroups = sec.day_groups || DEFAULT_DAY_GROUPS

  let group: SecurityDayGroup = dayGroups.mon_thu
  if (day === 5) {
    group = dayGroups.friday
  } else if (day === 0 || day === 6) {
    group = dayGroups.weekend
  }

  // Friday specific ID matching with backward compatibility
  if (day === 5) {
    const byId = group.shifts.find(s => s.id === shift || s.shift_name === shift)
    if (byId) return byId

    const canon = canonicalShiftName(shift)
    // Backward compat: old records with 'Shift I' -> fallback to shift_1_panjang (12 Jam, ends 19:00)
    if (canon === 'Shift I') {
      const panjang = group.shifts.find(s => s.id === 'shift_1_panjang' || s.shift_name === 'shift_1_panjang')
      if (panjang) return panjang
    }
    // Backward compat: old records with 'Shift II' -> fallback to shift_2_malam (ends 07:00 H+1)
    if (canon === 'Shift II') {
      const malam = group.shifts.find(s => s.id === 'shift_2_malam' || s.shift_name === 'shift_2_malam')
      if (malam) return malam
    }
    return group.shifts[0]
  }

  const canon = canonicalShiftName(shift)
  const found = group.shifts.find(s =>
    canonicalShiftName(s.shift_name) === canon ||
    s.id === shift ||
    (s.label && s.label.toLowerCase().includes((shift || '').toLowerCase()))
  )

  if (found) return found
  return group.shifts[0]
}

/**
 * Returns the authoritative day_groups configuration from DB cache or DEFAULT_DAY_GROUPS.
 */
export function getSecurityDayGroups(): NonNullable<SecurityScheduleConfig['day_groups']> {
  const sec = getSecurityScheduleSync()
  return (sec.day_groups || DEFAULT_DAY_GROUPS) as NonNullable<SecurityScheduleConfig['day_groups']>
}

export type SecurityShiftWindowStatus = 'belum_dibuka' | 'tepat_waktu' | 'jendela_selesai'

export interface SecurityShiftCheckInStatus {
  option: SecurityShiftOption
  label: string
  sublabel: string
  windowStatus: SecurityShiftWindowStatus
  scheduledStart: string
  scheduledEnd: string
  timeRangeDisplay: string
  workHoursDisplay: string
  isOvernight: boolean
  effectiveWorkDate: string
}

/**
 * Pure evaluation function for Security shift check-in window.
 * Calculates exact status ('belum_dibuka' | 'tepat_waktu' | 'jendela_selesai')
 * based on Asia/Jakarta timezone, day-based shift schedule, and overnight crossovers.
 */
export function getSecurityShiftCheckInStatus(
  option: SecurityShiftOption,
  workDateStr: string,
  now: Date = getEffectiveNow(),
): SecurityShiftCheckInStatus {
  const jakartaNow = toZonedTime(now, TIMEZONE)
  const todayJakartaStr = formatInTimeZone(jakartaNow, TIMEZONE, 'yyyy-MM-dd')
  const currentHour = jakartaNow.getHours()
  const currentMinutes = currentHour * 60 + jakartaNow.getMinutes()

  const isOvernight = isOvernightSecurityShift(workDateStr, option)
  const effectiveWorkDate = workDateStr

  const shiftItem = getSecurityShiftItem(effectiveWorkDate, option)
  const sched: ShiftSchedule = {
    start: shiftItem.in_start,
    window_end: shiftItem.in_end,
    end: shiftItem.out_start,
    end_window_end: shiftItem.out_end,
    end_next_day: shiftItem.out_next_day,
    end_window_end_next_day: shiftItem.out_next_day,
  }
  const day = getJakartaDayOfWeek(effectiveWorkDate)
  const isWeekendDay = day === 0 || day === 6
  const isFri = day === 5

  const canon = canonicalShiftName(option)
  let label = shiftItem.label || option
  let sublabel = ''

  if (isWeekendDay) {
    if (canon === 'Shift I' || option === 'Sesi Pagi') {
      label = 'Shift I — Pagi'
      sublabel = 'Sesi Akhir Pekan Pagi (07:30 – 20:00 WIB)'
    } else if (canon === 'Shift II' || option === 'Sesi Malam') {
      label = 'Shift II — Malam'
      sublabel = 'Sesi Akhir Pekan Malam (20:00 – 07:30 WIB H+1)'
    } else {
      label = option
      sublabel = 'Sesi Akhir Pekan'
    }
  } else if (isFri) {
    if (option === 'shift_1_reguler') {
      label = 'Shift I — Reguler'
      sublabel = 'Shift Jumat Reguler (07:00 – 16:00 WIB)'
    } else if (option === 'shift_1_panjang') {
      label = 'Shift I — Panjang (12 Jam)'
      sublabel = 'Shift Jumat Panjang 12 Jam (07:00 – 19:00 WIB)'
    } else if (option === 'shift_2_malam') {
      label = 'Shift II — Malam'
      sublabel = 'Shift Jumat Malam (19:00 – 07:00 WIB H+1)'
    } else if (canon === 'Shift I') {
      label = 'Shift I — Panjang (12 Jam)'
      sublabel = 'Shift Jumat Panjang 12 Jam (07:00 – 19:00 WIB)'
    } else {
      label = 'Shift II — Malam'
      sublabel = 'Shift Jumat Malam (19:00 – 07:00 WIB H+1)'
    }
  } else {
    // Senin – Kamis
    if (canon === 'Shift I') {
      label = 'Shift I'
      sublabel = 'Shift Pagi – Sore (07:00 – 16:00 WIB)'
    } else if (canon === 'Shift II') {
      label = 'Shift II'
      sublabel = 'Shift Sore – Malam (15:00 – 19:30 WIB)'
    } else {
      label = 'Shift III'
      sublabel = 'Shift Malam – Pagi (19:30 – 07:30 WIB H+1)'
    }
  }

  const scheduledStart = sched.start
  const scheduledEnd = sched.window_end
  const timeRangeDisplay = `${sched.start.replace(':', '.')} – ${sched.window_end.replace(':', '.')} WIB`
  const workHoursDisplay = `${sched.start.replace(':', '.')} – ${sched.end.replace(':', '.')}${sched.end_next_day ? ' (H+1)' : ''} WIB`

  // Calculate status:
  let windowStatus: SecurityShiftWindowStatus = 'belum_dibuka'

  if (effectiveWorkDate < todayJakartaStr) {
    windowStatus = 'jendela_selesai'
  } else if (effectiveWorkDate > todayJakartaStr) {
    windowStatus = 'belum_dibuka'
  } else {
    const startMins = getTimeInMinutes(scheduledStart)
    const endMins = getTimeInMinutes(scheduledEnd)

    if (currentMinutes < startMins) {
      windowStatus = 'belum_dibuka'
    } else if (currentMinutes <= endMins) {
      windowStatus = 'tepat_waktu'
    } else {
      windowStatus = 'jendela_selesai'
    }
  }

  return {
    option,
    label,
    sublabel,
    windowStatus,
    scheduledStart,
    scheduledEnd,
    timeRangeDisplay,
    workHoursDisplay,
    isOvernight,
    effectiveWorkDate,
  }
}

/**
 * Evaluates available security shifts and auto-selects if EXACTLY ONE shift
 * is currently in its check-in window ('tepat_waktu').
 * Returns null if 0 shifts or multiple shifts are active.
 */
export function getAutoSelectSecurityShift(
  workDateStr: string,
  now: Date = getEffectiveNow(),
): SecurityShiftOption | null {
  const options = getSecurityAvailableOptions(workDateStr)
  const inWindow = options.filter(opt => {
    const evalResult = getSecurityShiftCheckInStatus(opt, workDateStr, now)
    return evalResult.windowStatus === 'tepat_waktu'
  })

  if (inWindow.length === 1) {
    return inWindow[0]
  }

  return null
}

export interface SecurityOptionWindowInfo {
  option: SecurityShiftOption
  label: string
  sublabel: string
  scheduledStart: string
  scheduledEnd: string
  timeRangeDisplay: string
  workHoursDisplay: string
  windowStatus: WindowStatus
  checkInStatus: SecurityShiftWindowStatus
  isOpenNow: boolean
  isOvernight: boolean
  effectiveWorkDate: string
}

/**
 * Returns complete time window and status info for a specific Security shift option.
 */
export function getSecurityOptionInfo(
  option: SecurityShiftOption,
  workDateStr: string,
  now: Date = getEffectiveNow(),
): SecurityOptionWindowInfo {
  const check = getSecurityShiftCheckInStatus(option, workDateStr, now)
  const windowStatus: WindowStatus =
    check.windowStatus === 'tepat_waktu'
      ? 'open'
      : check.windowStatus === 'belum_dibuka'
        ? 'not_yet'
        : 'closed_accept'

  return {
    option,
    label: check.label,
    sublabel: check.sublabel,
    scheduledStart: check.scheduledStart,
    scheduledEnd: check.scheduledEnd,
    timeRangeDisplay: check.timeRangeDisplay,
    workHoursDisplay: check.workHoursDisplay,
    windowStatus,
    checkInStatus: check.windowStatus,
    isOpenNow: check.windowStatus === 'tepat_waktu',
    isOvernight: check.isOvernight,
    effectiveWorkDate: check.effectiveWorkDate,
  }
}

/**
 * Quick helper to check if a specific security shift's masuk window is open.
 */
export function checkSecurityMasukWindow(
  option: SecurityShiftOption,
  workDateStr: string,
  now: Date = getEffectiveNow(),
): WindowStatus {
  return checkAttendanceWindow('Security', 'masuk', option, workDateStr, now)
}

// ─────────────────────────────────────────────────────────────
// Time Validation & Normalization Helpers
// ─────────────────────────────────────────────────────────────
export const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/

export function isValidTimeString(t: unknown): boolean {
  return typeof t === 'string' && TIME_REGEX.test(t.trim())
}

/**
 * Normalizes any raw DB/API CS schedule object into a strictly-typed CSSchedule.
 * Handles old schemas (start/end), new 3-boundary (open/ontime_deadline/close),
 * legacy (windowEnd), partial missing fields, and null/undefined values.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalizeCSSchedule(raw: any): CSSchedule {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_CS_SCHEDULE }
  }

  const rawMasuk = raw.masuk && typeof raw.masuk === 'object' ? raw.masuk : {}
  const rawIstirahat = raw.istirahat && typeof raw.istirahat === 'object' ? raw.istirahat : {}
  const rawPulang = raw.pulang && typeof raw.pulang === 'object' ? raw.pulang : {}

  const open: string =
    isValidTimeString(rawMasuk.open)
      ? rawMasuk.open.trim()
      : isValidTimeString(rawMasuk.start)
        ? rawMasuk.start.trim()
        : DEFAULT_CS_SCHEDULE.masuk.open

  const ontime_deadline: string =
    isValidTimeString(rawMasuk.ontime_deadline)
      ? rawMasuk.ontime_deadline.trim()
      : isValidTimeString(rawMasuk.end)
        ? rawMasuk.end.trim()
        : isValidTimeString(rawMasuk.windowEnd)
          ? rawMasuk.windowEnd.trim()
          : DEFAULT_CS_SCHEDULE.masuk.ontime_deadline

  const close: string =
    isValidTimeString(rawMasuk.close)
      ? rawMasuk.close.trim()
      : DEFAULT_CS_SCHEDULE.masuk.close

  const istirahatStart: string =
    isValidTimeString(rawIstirahat.start)
      ? rawIstirahat.start.trim()
      : DEFAULT_CS_SCHEDULE.istirahat.start

  const istirahatEnd: string =
    isValidTimeString(rawIstirahat.end)
      ? rawIstirahat.end.trim()
      : isValidTimeString(rawIstirahat.windowEnd)
        ? rawIstirahat.windowEnd.trim()
        : DEFAULT_CS_SCHEDULE.istirahat.end

  const pulangStart: string =
    isValidTimeString(rawPulang.start)
      ? rawPulang.start.trim()
      : DEFAULT_CS_SCHEDULE.pulang.start

  const pulangEnd: string =
    isValidTimeString(rawPulang.end)
      ? rawPulang.end.trim()
      : isValidTimeString(rawPulang.windowEnd)
        ? rawPulang.windowEnd.trim()
        : DEFAULT_CS_SCHEDULE.pulang.end

  return {
    masuk: {
      open,
      ontime_deadline,
      close,
      start: open,
      end: ontime_deadline,
    },
    istirahat: {
      start: istirahatStart,
      end: istirahatEnd,
    },
    pulang: {
      start: pulangStart,
      end: pulangEnd,
    },
  }
}

/**
 * Validates that CS schedule has all required fields and chronological coherence:
 * open <= ontime_deadline <= close
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isCSScheduleValid(cs: any): boolean {
  if (!cs || typeof cs !== 'object' || !cs.masuk || !cs.istirahat || !cs.pulang) {
    return false
  }

  const { masuk, istirahat, pulang } = cs

  if (
    !isValidTimeString(masuk.open) ||
    !isValidTimeString(masuk.ontime_deadline) ||
    !isValidTimeString(masuk.close) ||
    !isValidTimeString(istirahat.start) ||
    !isValidTimeString(istirahat.end) ||
    !isValidTimeString(pulang.start) ||
    !isValidTimeString(pulang.end)
  ) {
    return false
  }

  const openM = getTimeInMinutes(masuk.open)
  const deadlineM = getTimeInMinutes(masuk.ontime_deadline)
  const closeM = getTimeInMinutes(masuk.close)

  if (openM > deadlineM || deadlineM > closeM) {
    return false
  }

  const istirahatStartM = getTimeInMinutes(istirahat.start)
  const istirahatEndM = getTimeInMinutes(istirahat.end)
  if (istirahatStartM >= istirahatEndM) {
    return false
  }

  const pulangStartM = getTimeInMinutes(pulang.start)
  const pulangEndM = getTimeInMinutes(pulang.end)
  if (pulangStartM >= pulangEndM) {
    return false
  }

  return true
}

/**
 * Normalizes any raw DB/API Security schedule object into a strictly-typed SecuritySchedule.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalizeSecuritySchedule(raw: any): SecuritySchedule {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SECURITY_SCHEDULE }
  }

  const tfMin =
    typeof raw.thursday_friday_shift_minutes === 'number' && !isNaN(raw.thursday_friday_shift_minutes)
      ? raw.thursday_friday_shift_minutes
      : DEFAULT_SECURITY_SCHEDULE.thursday_friday_shift_minutes

  const shifts: Record<ShiftType, ShiftSchedule> = {
    'Shift I': { ...DEFAULT_SECURITY_SCHEDULE.shifts['Shift I'] },
    'Shift II': { ...DEFAULT_SECURITY_SCHEDULE.shifts['Shift II'] },
    'Shift III': { ...DEFAULT_SECURITY_SCHEDULE.shifts['Shift III'] },
    'Shift 1': { ...DEFAULT_SECURITY_SCHEDULE.shifts['Shift I'] },
    'Shift 2': { ...DEFAULT_SECURITY_SCHEDULE.shifts['Shift II'] },
    'Shift 3': { ...DEFAULT_SECURITY_SCHEDULE.shifts['Shift III'] },
  }

  const rawShifts = raw.shifts && typeof raw.shifts === 'object' ? raw.shifts : {}
  for (const shiftName of ['Shift I', 'Shift II', 'Shift III'] as ShiftType[]) {
    const rs = rawShifts[shiftName]
    const def = DEFAULT_SECURITY_SCHEDULE.shifts[shiftName]
    if (rs && typeof rs === 'object') {
      const resolved: ShiftSchedule = {
        start: isValidTimeString(rs.start) ? rs.start.trim() : def.start,
        window_end: isValidTimeString(rs.window_end) ? rs.window_end.trim() : def.window_end,
        end: isValidTimeString(rs.end) ? rs.end.trim() : def.end,
        end_window_end: isValidTimeString(rs.end_window_end) ? rs.end_window_end.trim() : def.end_window_end,
        end_next_day: typeof rs.end_next_day === 'boolean' ? rs.end_next_day : def.end_next_day,
        end_window_end_next_day: typeof rs.end_window_end_next_day === 'boolean' ? rs.end_window_end_next_day : def.end_window_end_next_day,
      }
      shifts[shiftName] = resolved
      // Also sync numeric alias
      const numAlias = shiftName.replace('Shift I', 'Shift 1').replace('Shift II', 'Shift 2').replace('Shift III', 'Shift 3') as ShiftType
      if (numAlias !== shiftName) shifts[numAlias] = resolved
    }
  }

  // Load day_groups from DB if present and valid
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let day_groups: SecurityScheduleConfig['day_groups'] | undefined = undefined
  if (raw.day_groups && typeof raw.day_groups === 'object') {
    const dg = raw.day_groups
    // Validate: each group must have a non-empty shifts array
    const isValidGroup = (g: unknown): boolean => {
      if (!g || typeof g !== 'object') return false
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ga = g as any
      return Array.isArray(ga.shifts) && ga.shifts.length > 0 &&
        ga.shifts.every((s: unknown) => {
          if (!s || typeof s !== 'object') return false
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const si = s as any
          return typeof si.in_start === 'string' && typeof si.in_end === 'string' &&
                 typeof si.out_start === 'string' && typeof si.out_end === 'string'
        })
    }
    const isFridayValid = (g: unknown): boolean => {
      if (!isValidGroup(g)) return false
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ga = g as any
      return ga.shifts.length >= 3 &&
        ga.shifts.some((s: any) => s.id === 'shift_1_reguler' || s.shift_name === 'shift_1_reguler')
    }
    if (isValidGroup(dg.mon_thu) || isFridayValid(dg.friday) || isValidGroup(dg.weekend)) {
      day_groups = {
        mon_thu: isValidGroup(dg.mon_thu) ? dg.mon_thu : DEFAULT_DAY_GROUPS.mon_thu,
        friday:  isFridayValid(dg.friday)  ? dg.friday  : DEFAULT_DAY_GROUPS.friday,
        weekend: isValidGroup(dg.weekend) ? dg.weekend : DEFAULT_DAY_GROUPS.weekend,
      }
    }
  }

  return {
    thursday_friday_shift_minutes: tfMin,
    shifts,
    day_groups: day_groups ?? DEFAULT_DAY_GROUPS,
  }
}

/**
 * Validates Security schedule structure for given shift or all shifts.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isSecurityScheduleValid(sec: any, shift?: ShiftType | null): boolean {
  if (!sec || typeof sec !== 'object' || !sec.shifts || typeof sec.shifts !== 'object') {
    return false
  }
  const shiftsToCheck: ShiftType[] = shift ? [shift] : ['Shift I', 'Shift II', 'Shift III']
  for (const s of shiftsToCheck) {
    const shiftData = sec.shifts[s]
    if (!shiftData || typeof shiftData !== 'object') return false
    if (!isValidTimeString(shiftData.start) || !isValidTimeString(shiftData.window_end) || !isValidTimeString(shiftData.end)) {
      return false
    }
  }
  return true
}

/**
 * Normalizes any raw DB/API Security weekend schedule object into a strictly-typed SecurityWeekendSchedule.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalizeSecurityWeekendSchedule(raw: any): SecurityWeekendSchedule {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SECURITY_WEEKEND_SCHEDULE }
  }

  const rawPagi = raw.sesi_pagi || raw.sesiPagi || {}
  const rawMalam = raw.sesi_malam || raw.sesiMalam || {}

  const pagiOpen = isValidTimeString(rawPagi.open) ? rawPagi.open.trim() : DEFAULT_SECURITY_WEEKEND_SCHEDULE.sesiPagi.open
  const pagiClose = isValidTimeString(rawPagi.close) ? rawPagi.close.trim() : DEFAULT_SECURITY_WEEKEND_SCHEDULE.sesiPagi.close
  const pagiOutStart = isValidTimeString(rawPagi.out_start) ? rawPagi.out_start.trim() : DEFAULT_SECURITY_WEEKEND_SCHEDULE.sesiPagi.out_start
  const pagiOutEnd = isValidTimeString(rawPagi.out_end) ? rawPagi.out_end.trim() : DEFAULT_SECURITY_WEEKEND_SCHEDULE.sesiPagi.out_end

  const malamOpen = isValidTimeString(rawMalam.open) ? rawMalam.open.trim() : DEFAULT_SECURITY_WEEKEND_SCHEDULE.sesiMalam.open
  const malamClose = isValidTimeString(rawMalam.close) ? rawMalam.close.trim() : DEFAULT_SECURITY_WEEKEND_SCHEDULE.sesiMalam.close
  const malamOutStart = isValidTimeString(rawMalam.out_start) ? rawMalam.out_start.trim() : DEFAULT_SECURITY_WEEKEND_SCHEDULE.sesiMalam.out_start
  const malamOutEnd = isValidTimeString(rawMalam.out_end) ? rawMalam.out_end.trim() : DEFAULT_SECURITY_WEEKEND_SCHEDULE.sesiMalam.out_end

  return {
    sesiPagi: { open: pagiOpen, close: pagiClose, out_start: pagiOutStart, out_end: pagiOutEnd },
    sesiMalam: { open: malamOpen, close: malamClose, out_start: malamOutStart, out_end: malamOutEnd },
  }
}

// ─────────────────────────────────────────────────────────────
// DB Settings Cache (module-level, refreshed on demand)
// ─────────────────────────────────────────────────────────────
let _csScheduleCache: CSSchedule | null = null
let _securityScheduleCache: SecuritySchedule | null = null
let _securityWeekendScheduleCache: SecurityWeekendSchedule | null = null
let _cacheLoadedAt = 0

async function loadScheduleCache(force = false): Promise<void> {
  const now = Date.now()
  if (!force && _cacheLoadedAt > 0 && now - _cacheLoadedAt < 60_000) return // 1 min cache

  try {
    const { data, error } = await supabase
      .from('attendance_settings')
      .select('setting_key, setting_value')
      .in('setting_key', ['cs_schedule', 'security_schedule', 'security_weekend_schedule'])

    if (error) {
      console.warn('Failed to load schedule from attendance_settings:', error.message)
    }

    if (data) {
      for (const row of data) {
        if (row.setting_key === 'cs_schedule') {
          _csScheduleCache = normalizeCSSchedule(row.setting_value)
        } else if (row.setting_key === 'security_schedule') {
          _securityScheduleCache = normalizeSecuritySchedule(row.setting_value)
        } else if (row.setting_key === 'security_weekend_schedule') {
          _securityWeekendScheduleCache = normalizeSecurityWeekendSchedule(row.setting_value)
        }
      }
    }
    _cacheLoadedAt = now
  } catch (err) {
    console.warn('Error loading schedule cache:', err)
  }
}

export async function getCSSchedule(): Promise<CSSchedule> {
  await loadScheduleCache()
  return _csScheduleCache ? normalizeCSSchedule(_csScheduleCache) : DEFAULT_CS_SCHEDULE
}

export async function getSecurityScheduleFromDB(): Promise<SecuritySchedule> {
  await loadScheduleCache()
  return _securityScheduleCache ? normalizeSecuritySchedule(_securityScheduleCache) : DEFAULT_SECURITY_SCHEDULE
}

export async function getSecurityWeekendScheduleFromDB(): Promise<SecurityWeekendSchedule> {
  await loadScheduleCache()
  return getSecurityWeekendScheduleSync()
}

export function invalidateScheduleCache(): void {
  _cacheLoadedAt = 0
  _csScheduleCache = null
  _securityScheduleCache = null
  _securityWeekendScheduleCache = null
}

// ─────────────────────────────────────────────────────────────
// Synchronous fallback (for components that can't await)
// ─────────────────────────────────────────────────────────────
export function getCSScheduleSync(): CSSchedule {
  return _csScheduleCache ? normalizeCSSchedule(_csScheduleCache) : DEFAULT_CS_SCHEDULE
}

export function getSecurityScheduleSync(): SecuritySchedule {
  return _securityScheduleCache ? normalizeSecuritySchedule(_securityScheduleCache) : DEFAULT_SECURITY_SCHEDULE
}

export function getSecurityWeekendScheduleSync(): SecurityWeekendSchedule {
  return _securityWeekendScheduleCache ? normalizeSecurityWeekendSchedule(_securityWeekendScheduleCache) : DEFAULT_SECURITY_WEEKEND_SCHEDULE
}

// ─────────────────────────────────────────────────────────────
// Apply Thu/Fri offset to shift schedule
// ─────────────────────────────────────────────────────────────
function addMinutesToTime(timeStr: string, minutes: number): string {
  const [h, m] = timeStr.split(':').map(Number)
  const total = h * 60 + m + minutes
  const hh = Math.floor(total / 60) % 24
  const mm = total % 60
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

function getShiftedSchedule(base: ShiftSchedule, offsetMin: number): ShiftSchedule {
  return {
    start: addMinutesToTime(base.start, offsetMin),
    window_end: addMinutesToTime(base.window_end, offsetMin),
    end: addMinutesToTime(base.end, offsetMin),
    end_window_end: addMinutesToTime(base.end_window_end, offsetMin),
    end_next_day: base.end_next_day,
    end_window_end_next_day: base.end_window_end_next_day,
  }
}

// ─────────────────────────────────────────────────────────────
// Get Security shift schedule for given date and shift (sync)
// ─────────────────────────────────────────────────────────────
export function getSecuritySchedule(workDate: string, shift: ShiftType): ShiftSchedule {
  const sec = getSecurityScheduleSync()
  const base = sec.shifts[shift] ?? DEFAULT_SECURITY_SCHEDULE.shifts[shift]
  const date = parseISO(workDate)
  if (isThursdayOrFriday(date)) {
    return getShiftedSchedule(base, sec.thursday_friday_shift_minutes)
  }
  return base
}

// ─────────────────────────────────────────────────────────────
// Pre-load schedule cache at app startup (call once)
// ─────────────────────────────────────────────────────────────
export async function preloadSchedules(): Promise<void> {
  await loadScheduleCache(true)
}

// ─────────────────────────────────────────────────────────────
// Get ScheduleInfo for display (synchronous, uses cache)
// ─────────────────────────────────────────────────────────────
export function getScheduleInfo(
  category: 'CS' | 'Security',
  attendanceType: AttendanceType,
  shift: SecurityShiftOption | null,
  workDate: string,
): ScheduleInfo | null {
  if (category === 'CS') {
    const cs = getCSScheduleSync()
    if (attendanceType === 'masuk') {
      return {
        scheduledStart: cs.masuk.open,
        scheduledEnd: cs.masuk.ontime_deadline,
        isNextDay: false,
        dayType: 'normal',
      }
    }
    const s = attendanceType === 'istirahat' ? cs.istirahat : cs.pulang
    return {
      scheduledStart: s.start,
      scheduledEnd: s.end,
      isNextDay: false,
      dayType: 'normal',
    }
  }

  if (!shift) return null

  // Security: use day-based schedule engine
  try {
    const item = getSecurityShiftItem(workDate, shift)
    if (attendanceType === 'masuk') {
      return {
        scheduledStart: item.in_start,
        scheduledEnd: item.in_end,
        isNextDay: false,
        dayType: 'normal',
      }
    }
    return {
      scheduledStart: item.out_start,
      scheduledEnd: item.out_end,
      isNextDay: item.out_next_day,
      dayType: 'normal',
    }
  } catch {
    // Weekend sessions fallback: only masuk info
    if (isWeekendSession(shift)) {
      const ws = getWeekendSessionSchedule(shift)
      if (attendanceType === 'masuk') {
        return {
          scheduledStart: ws.open,
          scheduledEnd: ws.close,
          isNextDay: false,
          dayType: 'normal',
        }
      }
      return {
        scheduledStart: ws.out_start || (shift === 'Sesi Pagi' ? '20:00' : '07:30'),
        scheduledEnd: ws.out_end || (shift === 'Sesi Pagi' ? '20:30' : '08:00'),
        isNextDay: shift === 'Sesi Malam',
        dayType: 'normal',
      }
    }

    // Weekday shift (Shift I/II/III) fallback
    const shiftKey = shift as ShiftType
    const date = parseISO(workDate)
    const sec = getSecurityScheduleSync()
    const base = sec.shifts[shiftKey] ?? DEFAULT_SECURITY_SCHEDULE.shifts[shiftKey]
    const shifted = isThursdayOrFriday(date)
    const s = shifted ? getShiftedSchedule(base, sec.thursday_friday_shift_minutes) : base

    if (attendanceType === 'masuk') {
      return {
        scheduledStart: s.start,
        scheduledEnd: s.window_end,
        isNextDay: false,
        dayType: shifted ? 'shifted' : 'normal',
      }
    }

    return {
      scheduledStart: s.end,
      scheduledEnd: s.end_window_end,
      isNextDay: s.end_next_day,
      dayType: shifted ? 'shifted' : 'normal',
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Parse HH:mm time on a given date
// ─────────────────────────────────────────────────────────────
function parseTimeOnDate(timeStr: string, date: Date, nextDay = false): Date {
  const [h, m] = timeStr.split(':').map(Number)
  const d = new Date(date)
  if (nextDay) d.setDate(d.getDate() + 1)
  d.setHours(h, m, 0, 0)
  return d
}

// ─────────────────────────────────────────────────────────────
// Determine work_date for Security overnight shifts (e.g. Sunday Shift II, Mon-Thu Shift III)
// ─────────────────────────────────────────────────────────────
export function determineOvernightWorkDate(recordedAt: Date): string {
  const jakartaTime = toZonedTime(recordedAt, TIMEZONE)
  const hour = jakartaTime.getHours()
  if (hour < 12) {
    const workDate = subDays(jakartaTime, 1)
    return formatInTimeZone(workDate, TIMEZONE, 'yyyy-MM-dd')
  }
  return formatInTimeZone(jakartaTime, TIMEZONE, 'yyyy-MM-dd')
}

// Backward compatibility alias
export const determineShiftIIIWorkDate = determineOvernightWorkDate


// ─────────────────────────────────────────────────────────────
// Calculate attendance status (synchronous, uses cache)
//
// CS POLICY:
//   - masuk tepat_waktu jika check-in pada atau sebelum scheduledEnd (08:00)
//   - masuk terlambat jika check-in setelah scheduledEnd (08:00), dengan
//     late_minutes dihitung dari scheduledEnd.
//   - Jadwal masuk CS: start=07:30, end=08:00 (batas terlambat)
// Security: Compare against shift start; late if after scheduled start.
// ─────────────────────────────────────────────────────────────
export function calculateAttendanceStatus(
  category: 'CS' | 'Security',
  attendanceType: AttendanceType,
  shift: SecurityShiftOption | null,
  workDateStr: string,
  recordedAt: Date,
): { status: AttendanceStatus; lateMinutes: number; scheduledStart: string; scheduledEnd: string } {
  const workDate = parseISO(workDateStr)
  const recorded = toZonedTime(recordedAt, TIMEZONE)

  // Only masuk is evaluated for lateness
  if (attendanceType !== 'masuk') {
    return { status: 'tepat_waktu', lateMinutes: 0, scheduledStart: '', scheduledEnd: '' }
  }

  if (category === 'CS') {
    // CS policy:
    //   tepat_waktu  jika masuk pada atau sebelum ontime_deadline (08:00)
    //   terlambat    jika masuk SETELAH ontime_deadline tapi sebelum/pada close
    //   (Penolakan sebelum open / setelah close ditangani di edge function)
    const cs = getCSScheduleSync()
    const scheduledStart = cs.masuk.open             // '07:30'
    const scheduledEnd = cs.masuk.ontime_deadline   // '08:00' — batas tepat_waktu

    const lateDeadline = parseTimeOnDate(scheduledEnd, workDate)
    const diffMs = recorded.getTime() - lateDeadline.getTime()
    const diffMin = Math.floor(diffMs / 60000)

    if (diffMin > 0) {
      return {
        status: 'terlambat',
        lateMinutes: diffMin,
        scheduledStart,
        scheduledEnd,
      }
    }
    return {
      status: 'tepat_waktu',
      lateMinutes: 0,
      scheduledStart,
      scheduledEnd,
    }
  }

  if (!shift) throw new Error('shift required for Security')

  try {
    const item = getSecurityShiftItem(workDateStr, shift)
    const startStr = item.in_start
    const endStr = item.in_end

    const windowEndDate = parseTimeOnDate(endStr, workDate)
    const diffMs = recorded.getTime() - windowEndDate.getTime()
    const diffMin = Math.floor(diffMs / 60000)

    if (diffMin <= 0) {
      return { status: 'tepat_waktu', lateMinutes: 0, scheduledStart: startStr, scheduledEnd: endStr }
    }

    return {
      status: 'terlambat',
      lateMinutes: diffMin,
      scheduledStart: startStr,
      scheduledEnd: endStr,
    }
  } catch {
    // Weekend sessions fallback: tepat_waktu if within [open, close], terlambat after close
    if (isWeekendSession(shift)) {
      const ws = getWeekendSessionSchedule(shift)
      const closeDate = parseTimeOnDate(ws.close, workDate)
      const diffMs = recorded.getTime() - closeDate.getTime()
      const diffMin = Math.floor(diffMs / 60000)
      if (diffMin <= 0) {
        return { status: 'tepat_waktu', lateMinutes: 0, scheduledStart: ws.open, scheduledEnd: ws.close }
      }
      return { status: 'terlambat', lateMinutes: diffMin, scheduledStart: ws.open, scheduledEnd: ws.close }
    }

    // Weekday shift (Shift I/II/III) fallback
    const shiftKey = shift as ShiftType
    const s = getSecuritySchedule(workDateStr, shiftKey)
    const startStr = s.start
    const endStr = s.window_end

    const windowEndDate = parseTimeOnDate(endStr, workDate)
    const diffMs = recorded.getTime() - windowEndDate.getTime()
    const diffMin = Math.floor(diffMs / 60000)

    if (diffMin <= 0) {
      return { status: 'tepat_waktu', lateMinutes: 0, scheduledStart: startStr, scheduledEnd: endStr }
    }

    return {
      status: 'terlambat',
      lateMinutes: diffMin,
      scheduledStart: startStr,
      scheduledEnd: endStr,
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Check if attendance window is open (synchronous)
// Returns:
//   'not_yet'      — sebelum waktu open (tombol disabled)
//   'open'         — dalam jendela (tombol aktif)
//   'closed_accept'— TIDAK DIGUNAKAN untuk CS masuk (digantikan 'closed')
//   'closed'       — setelah waktu penutupan (tombol disabled, backend menolak)
// ─────────────────────────────────────────────────────────────
export type WindowStatus = 'not_yet' | 'open' | 'closed_accept' | 'closed'

export function checkAttendanceWindow(
  category: 'CS' | 'Security',
  attendanceType: AttendanceType,
  shift: SecurityShiftOption | null,
  workDateStr: string,
  now: Date,
): WindowStatus {
  const workDate = parseISO(workDateStr)
  const current = toZonedTime(now, TIMEZONE)

  if (category === 'CS') {
    const cs = getCSScheduleSync()
    if (attendanceType === 'masuk') {
      // masuk: 3-boundary system
      const openTime = parseTimeOnDate(cs.masuk.open, workDate)
      const closeTime = parseTimeOnDate(cs.masuk.close, workDate)
      if (current < openTime) return 'not_yet'
      if (current > closeTime) return 'closed'
      return 'open'  // open includes both tepat_waktu and terlambat zones
    }
    // istirahat / pulang: simple start/end window
    const s = attendanceType === 'istirahat' ? cs.istirahat : cs.pulang
    const start = parseTimeOnDate(s.start, workDate)
    const end = parseTimeOnDate(s.end, workDate)
    if (current < start) return 'not_yet'
    if (current <= end) return 'open'
    return 'closed_accept'
  }

  // Security
  if (!shift) return 'not_yet'

  const todayStr = formatInTimeZone(current, TIMEZONE, 'yyyy-MM-dd')
  let effectiveWorkDateStr = workDateStr
  if (
    attendanceType === 'pulang' &&
    current.getHours() < 12 &&
    (isOvernightSecurityShift(workDateStr, shift) || (workDateStr === todayStr && isOvernightCheckout(todayStr, shift)))
  ) {
    effectiveWorkDateStr = determineOvernightWorkDate(now)
  }
  const effectiveDate = parseISO(effectiveWorkDateStr)

  try {
    const item = getSecurityShiftItem(effectiveWorkDateStr, shift)
    if (attendanceType === 'masuk') {
      const start = parseTimeOnDate(item.in_start, effectiveDate)
      const end = parseTimeOnDate(item.in_end, effectiveDate)
      if (current < start) return 'not_yet'
      if (current <= end) return 'open'
      return 'closed_accept'
    }

    // pulang
    const start = parseTimeOnDate(item.out_start, effectiveDate, item.out_next_day)
    const end = parseTimeOnDate(item.out_end, effectiveDate, item.out_next_day)
    if (current < start) return 'not_yet'
    if (current <= end) return 'open'
    return 'closed_accept'
  } catch {
    // Weekend sessions fallback
    if (isWeekendSession(shift)) {
      const ws = getWeekendSessionSchedule(shift)
      if (attendanceType === 'masuk') {
        const openTime = parseTimeOnDate(ws.open, effectiveDate)
        const closeTime = parseTimeOnDate(ws.close, effectiveDate)
        if (current < openTime) return 'not_yet'
        if (current <= closeTime) return 'open'
        return 'closed_accept'
      }

      // Weekend pulang: Sesi Pagi ends at 20:00 (same day), Sesi Malam ends at 08:00 (H+1)
      if (shift === 'Sesi Pagi') {
        const outStart = ws.out_start || '20:00'
        const outEnd = ws.out_end || '20:30'
        const pulangStart = parseTimeOnDate(outStart, workDate, false)
        const pulangEnd = parseTimeOnDate(outEnd, workDate, false)
        if (current < pulangStart) return 'not_yet'
        if (current <= pulangEnd) return 'open'
        return 'closed_accept'
      }

      if (shift === 'Sesi Malam') {
        const outStart = ws.out_start || '07:30'
        const outEnd = ws.out_end || '08:00'
        const pulangStart = parseTimeOnDate(outStart, effectiveDate, true) // H+1
        const pulangEnd = parseTimeOnDate(outEnd, effectiveDate, true)
        if (current < pulangStart) return 'not_yet'
        if (current <= pulangEnd) return 'open'
        return 'closed_accept'
      }

      return 'open'
    }

    // Weekday shifts (Shift I/II/III) fallback
    const shiftKey = (shift === 'Shift 1' ? 'Shift I' : shift === 'Shift 2' ? 'Shift II' : shift === 'Shift 3' ? 'Shift III' : shift) as ShiftType
    const s = getSecuritySchedule(effectiveWorkDateStr, shiftKey)

    if (attendanceType === 'masuk') {
      const start = parseTimeOnDate(s.start, effectiveDate)
      const end = parseTimeOnDate(s.window_end, effectiveDate)
      if (current < start) return 'not_yet'
      if (current <= end) return 'open'
      return 'closed_accept'
    }

    // pulang
    const start = parseTimeOnDate(s.end, workDate, s.end_next_day)
    const end = parseTimeOnDate(s.end_window_end, workDate, s.end_window_end_next_day)
    if (current < start) return 'not_yet'
    if (current <= end) return 'open'
    return 'closed_accept'
  }
}

// ─────────────────────────────────────────────────────────────
// Format time helpers
// ─────────────────────────────────────────────────────────────
export function nowJakarta(): Date {
  return getEffectiveNowJakarta()
}

export function formatJakartaTime(date: Date | string, fmt = 'HH:mm'): string {
  const d = typeof date === 'string' ? new Date(date) : date
  return formatInTimeZone(d, TIMEZONE, fmt)
}

export function formatJakartaDate(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  return formatInTimeZone(d, TIMEZONE, 'dd MMMM yyyy')
}

export function formatJakartaDateTime(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  return formatInTimeZone(d, TIMEZONE, 'dd MMM yyyy, HH:mm')
}

export function todayJakarta(): string {
  return getEffectiveTodayJakarta()
}

export function getDayName(dateStr: string): string {
  const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu']
  const date = parseISO(dateStr)
  return days[getDay(date)]
}

// ─────────────────────────────────────────────────────────────
// Get next attendance step info after a completed step.
//
// Returns:
//   { type: AttendanceType, label: string, startTime: string, note?: string }
//   or null if all attendance is done for today.
//
// Used to display "Presensi berikutnya: Istirahat pukul 12.00 WIB"
// after a successful check-in.
// ─────────────────────────────────────────────────────────────
export interface NextAttendanceInfo {
  type: AttendanceType
  label: string
  startTime: string   // HH:mm
  note?: string
}

export function getTimeInMinutes(timeStr: string): number {
  const [h, m] = timeStr.split(':').map(Number)
  return h * 60 + m
}

export function getNextAttendanceInfo(
  category: 'CS' | 'Security',
  completedTypes: AttendanceType[],
  shift: SecurityShiftOption | null,
  workDateStr: string,
  now: Date = getEffectiveNow(),
): NextAttendanceInfo | null {
  const hasMasuk = completedTypes.includes('masuk')
  const hasIstirahat = completedTypes.includes('istirahat')
  const hasPulang = completedTypes.includes('pulang')

  // All done
  if (hasPulang) return null

  if (category === 'CS') {
    const cs = getCSScheduleSync()
    const jakartaNow = toZonedTime(now, TIMEZONE)
    const currentMinutes = jakartaNow.getHours() * 60 + jakartaNow.getMinutes()
    const istirahatEndMins = getTimeInMinutes(cs.istirahat.end)

    if (!hasMasuk) {
      return { type: 'masuk', label: 'Presensi Masuk', startTime: cs.masuk.open }
    }
    // If break was missed and istirahat period ended, next attendance is pulang
    if (!hasIstirahat && currentMinutes <= istirahatEndMins) {
      return { type: 'istirahat', label: 'Presensi Istirahat', startTime: cs.istirahat.start }
    }
    return { type: 'pulang', label: 'Presensi Pulang', startTime: cs.pulang.start }
  }

  // Security
  if (!shift) return null

  try {
    const item = getSecurityShiftItem(workDateStr, shift)
    if (!hasMasuk) {
      return { type: 'masuk', label: 'Presensi Masuk', startTime: item.in_start }
    }
    const note = item.out_next_day ? '(H+1)' : undefined
    return {
      type: 'pulang',
      label: 'Presensi Pulang',
      startTime: item.out_start,
      note,
    }
  } catch {
    // Weekend sessions fallback
    if (isWeekendSession(shift)) {
      const ws = getWeekendSessionSchedule(shift)
      if (!hasMasuk) {
        return { type: 'masuk', label: 'Presensi Masuk', startTime: ws.open }
      }
      return { type: 'pulang', label: 'Presensi Pulang', startTime: ws.close }
    }

    // Weekday shifts fallback
    const shiftKey = shift as ShiftType
    const s = getSecuritySchedule(workDateStr, shiftKey)

    if (!hasMasuk) {
      return { type: 'masuk', label: 'Presensi Masuk', startTime: s.start }
    }
    // Security has no istirahat step — after masuk, next is pulang
    const note = s.end_next_day ? '(H+1)' : undefined
    return {
      type: 'pulang',
      label: 'Presensi Pulang',
      startTime: s.end,
      note,
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Authoritative Attendance Button State Engine
// Controls exact appearance, availability, and scheduling messages
// for employee attendance actions (CS & Security)
// ─────────────────────────────────────────────────────────────
export type AttendanceButtonState =
  | {
    status: 'workday_holiday'
    title: string
    message: string
  }
  | {
    status: 'waiting_masuk'
    title: string
    startTime: string
    message: string
    openTime?: string
    deadlineTime?: string
    closeTime?: string
  }
  | {
    status: 'can_masuk'
    title: string
    startTime: string
    endTime: string
    isLate: boolean  // true jika saat ini sudah melewati ontime_deadline
    openTime?: string
    deadlineTime?: string
    closeTime?: string
  }
  | {
    status: 'window_closed'  // jendela presensi masuk sudah ditutup
    title: string
    message: string
    openTime?: string
    deadlineTime?: string
    closeTime?: string
  }
  | {
    status: 'waiting_istirahat'
    title: string
    startTime: string
    message: string
  }
  | {
    status: 'can_istirahat'
    title: string
    startTime: string
    endTime: string
  }
  | {
    status: 'waiting_pulang'
    title: string
    startTime: string
    message: string
    note?: string
  }
  | {
    status: 'can_pulang'
    title: string
    startTime: string
    note?: string
  }
  | {
    status: 'completed'
    title: string
    message: string
  }

export function getAttendanceButtonState(
  category: 'CS' | 'Security',
  completedRecords: {
    masuk: AttendanceRecord | null
    istirahat: AttendanceRecord | null
    pulang: AttendanceRecord | null
  },
  shift: SecurityShiftOption | null,
  workDateStr: string,
  now: Date = getEffectiveNow(),
): AttendanceButtonState {
  // 1. If already checked out (pulang is done)
  if (completedRecords.pulang) {
    return {
      status: 'completed',
      title: 'Presensi Selesai',
      message: 'Semua presensi hari ini sudah tercatat.',
    }
  }

  const jakartaNow = toZonedTime(now, TIMEZONE)
  const currentMinutes = jakartaNow.getHours() * 60 + jakartaNow.getMinutes()

  // ─────────────────────────────────────────────────────────────
  // CS Branch
  // ─────────────────────────────────────────────────────────────
  if (category === 'CS') {
    const cs = getCSScheduleSync()
    const masukOpenMins = getTimeInMinutes(cs.masuk.open)
    const masukDeadlineMins = getTimeInMinutes(cs.masuk.ontime_deadline)
    const masukCloseMins = getTimeInMinutes(cs.masuk.close)
    const istirahatStartMins = getTimeInMinutes(cs.istirahat.start)
    const istirahatEndMins = getTimeInMinutes(cs.istirahat.end)
    const pulangStartMins = getTimeInMinutes(cs.pulang.start)

    // A. Before Check-In
    if (!completedRecords.masuk) {
      // CS operates Monday – Sunday (7 hari penuh); tidak ada pemblokiran hari.

      // Sebelum jendela dibuka
      if (currentMinutes < masukOpenMins) {
        return {
          status: 'waiting_masuk',
          title: `Presensi Masuk Dibuka Pukul ${cs.masuk.open.replace(':', '.')} WIB`,
          startTime: cs.masuk.open,
          openTime: cs.masuk.open,
          deadlineTime: cs.masuk.ontime_deadline,
          closeTime: cs.masuk.close,
          message: `Waktu check-in belum dimulai. Tombol akan aktif otomatis pukul ${cs.masuk.open.replace(':', '.')} WIB.`,
        }
      }

      // Setelah jendela ditutup
      if (currentMinutes > masukCloseMins) {
        return {
          status: 'window_closed',
          title: 'Jendela Presensi Masuk Ditutup',
          openTime: cs.masuk.open,
          deadlineTime: cs.masuk.ontime_deadline,
          closeTime: cs.masuk.close,
          message: `Waktu presensi masuk telah berakhir pukul ${cs.masuk.close.replace(':', '.')} WIB. Presensi hari ini tidak dapat dilakukan.`,
        }
      }

      // Dalam jendela: tandai apakah sudah melewati batas tepat_waktu
      const isLate = currentMinutes > masukDeadlineMins
      return {
        status: 'can_masuk',
        title: isLate ? 'Absen Masuk (Terlambat)' : 'Ambil Foto & Absen Masuk',
        startTime: cs.masuk.open,
        endTime: cs.masuk.close,
        openTime: cs.masuk.open,
        deadlineTime: cs.masuk.ontime_deadline,
        closeTime: cs.masuk.close,
        isLate,
      }
    }

    // B. After Check-In, Haven't Checked Out
    // Case 1: Haven't taken istirahat
    if (!completedRecords.istirahat) {
      // Before istirahat start time (e.g. before 12.00 WIB)
      if (currentMinutes < istirahatStartMins) {
        return {
          status: 'waiting_istirahat',
          title: `Presensi berikutnya: Istirahat pukul ${cs.istirahat.start.replace(':', '.')} WIB`,
          startTime: cs.istirahat.start,
          message: `Check-in berhasil. Tombol presensi istirahat akan aktif otomatis pukul ${cs.istirahat.start.replace(':', '.')} WIB.`,
        }
      }

      // Within istirahat window (e.g. 12.00 - 14.00 WIB)
      if (currentMinutes <= istirahatEndMins) {
        return {
          status: 'can_istirahat',
          title: 'Ambil Foto & Absen Istirahat',
          startTime: cs.istirahat.start,
          endTime: cs.istirahat.end,
        }
      }

      // Past istirahat window (> 14.00 WIB), missed break -> advance to pulang
      if (currentMinutes < pulangStartMins) {
        return {
          status: 'waiting_pulang',
          title: `Presensi berikutnya: Pulang pukul ${cs.pulang.start.replace(':', '.')} WIB`,
          startTime: cs.pulang.start,
          message: `Waktu istirahat telah berakhir. Tombol presensi pulang akan aktif pukul ${cs.pulang.start.replace(':', '.')} WIB.`,
        }
      }

      return {
        status: 'can_pulang',
        title: 'Ambil Foto & Absen Pulang',
        startTime: cs.pulang.start,
      }
    }

    // Case 2: Already taken istirahat
    if (currentMinutes < pulangStartMins) {
      return {
        status: 'waiting_pulang',
        title: `Presensi berikutnya: Pulang pukul ${cs.pulang.start.replace(':', '.')} WIB`,
        startTime: cs.pulang.start,
        message: `Presensi istirahat telah tercatat. Tombol presensi pulang akan aktif pukul ${cs.pulang.start.replace(':', '.')} WIB.`,
      }
    }

    return {
      status: 'can_pulang',
      title: 'Ambil Foto & Absen Pulang',
      startTime: cs.pulang.start,
    }
  }

  // ─────────────────────────────────────────────────────────────
  // Security Branch (Day-Based Shift Engine)
  // ─────────────────────────────────────────────────────────────

  if (!shift && !completedRecords.masuk) {
    return {
      status: 'waiting_masuk',
      title: 'Pilih Shift Terlebih Dahulu',
      startTime: '--:--',
      message: 'Silakan pilih shift tugas Anda terlebih dahulu sebelum melakukan presensi.',
    }
  }

  const currentShift = (shift as SecurityShiftOption) || (completedRecords.masuk?.shift as SecurityShiftOption) || 'Shift I'
  const displayLabel = getSecurityShiftDisplayLabel(currentShift, workDateStr)
  const item = getSecurityShiftItem(workDateStr, currentShift)
  const isOvernight = item.out_next_day || isOvernightSecurityShift(workDateStr, currentShift)
  const masukStartMins = getTimeInMinutes(item.in_start)
  const masukWindowEndMins = getTimeInMinutes(item.in_end)
  const pulangStartMins = getTimeInMinutes(item.out_start)
  const note = isOvernight ? '(H+1)' : undefined

  // A. Before Check-In (Strict for all shifts)
  if (!completedRecords.masuk) {
    if (currentMinutes < masukStartMins) {
      return {
        status: 'waiting_masuk',
        title: `Presensi Masuk Dibuka Pukul ${item.in_start.replace(':', '.')} WIB`,
        startTime: item.in_start,
        message: `Waktu check-in ${displayLabel} belum dimulai. Tombol akan aktif pukul ${item.in_start.replace(':', '.')} WIB.`,
      }
    }

    const isLate = currentMinutes > masukWindowEndMins
    return {
      status: 'can_masuk',
      title: isLate ? 'Absen Masuk (Terlambat)' : 'Ambil Foto & Absen Masuk',
      startTime: item.in_start,
      endTime: item.in_end,
      isLate,
    }
  }

  // B. After Check-In, Haven't Checked Out
  const todayJakartaStr = formatInTimeZone(jakartaNow, TIMEZONE, 'yyyy-MM-dd')
  const masukWorkDate = completedRecords.masuk.work_date || workDateStr
  const isNextDay = todayJakartaStr > masukWorkDate
  const pulangWindowEndMins = getTimeInMinutes(item.out_end)

  if (isOvernight) {
    // Overnight shifts (e.g. Shift III Mon–Thu, Shift II Friday, Shift II Weekend)
    if (!isNextDay) {
      return {
        status: 'waiting_pulang',
        title: `Presensi berikutnya: Pulang pukul ${item.out_start.replace(':', '.')} WIB (H+1)`,
        startTime: item.out_start,
        note: '(H+1)',
        message: `Check-in ${displayLabel} tercatat. Tombol presensi pulang akan aktif besok pagi pukul ${item.out_start.replace(':', '.')} WIB.`,
      }
    }

    if (currentMinutes < pulangStartMins) {
      return {
        status: 'waiting_pulang',
        title: `Presensi berikutnya: Pulang pukul ${item.out_start.replace(':', '.')} WIB`,
        startTime: item.out_start,
        message: `Tombol presensi pulang ${displayLabel} akan aktif pukul ${item.out_start.replace(':', '.')} WIB.`,
      }
    }

    if (currentMinutes > pulangWindowEndMins) {
      return {
        status: 'window_closed',
        title: 'Jendela Presensi Pulang Ditutup',
        message: `Jendela presensi pulang ${displayLabel} telah ditutup pada pukul ${item.out_end.replace(':', '.')} WIB (H+1). Presensi pulang di luar jendela waktu tidak dapat dilakukan.`,
      }
    }

    return {
      status: 'can_pulang',
      title: 'Ambil Foto & Absen Pulang',
      startTime: item.out_start,
      note: undefined,
    }
  }

  // Same-day shifts (Shift I & II Mon–Thu, Shift I Friday, Shift I Weekend)
  if (currentMinutes < pulangStartMins) {
    return {
      status: 'waiting_pulang',
      title: `Presensi berikutnya: Pulang pukul ${item.out_start.replace(':', '.')} WIB`,
      startTime: item.out_start,
      note,
      message: `Check-in tercatat. Tombol presensi pulang akan aktif pukul ${item.out_start.replace(':', '.')} WIB.`,
    }
  }

  if (currentMinutes > pulangWindowEndMins) {
    return {
      status: 'window_closed',
      title: 'Jendela Presensi Pulang Ditutup',
      message: `Jendela presensi pulang ${displayLabel} telah ditutup pada pukul ${item.out_end.replace(':', '.')} WIB. Presensi pulang di luar jendela waktu tidak dapat dilakukan.`,
    }
  }

  return {
    status: 'can_pulang',
    title: 'Ambil Foto & Absen Pulang',
    startTime: item.out_start,
    note,
  }
}

// ─────────────────────────────────────────────────────────────
// 30-Day Attendance Recap Calculation Engine
// ─────────────────────────────────────────────────────────────
export interface RecapDayStats {
  hadir: number      // Total unique workdays present (distinct work_date)
  terlambat: number  // Total unique workdays late (distinct work_date)
  tidakHadir: number // Total unique scheduled workdays absent (jatuh tempo without attendance)
}

export interface RecapMasukRecord {
  work_date: string
  attendance_type: string
  attendance_status?: string
}

/**
 * Authoritative 30-day attendance recap calculator for SIPATEN.
 *
 * Rules:
 * 1. Counts WORKDAYS (unique work_date), never raw rows, preventing duplicate counting.
 * 2. Only counts scheduled workdays that have ELAPSED (jatuh tempo):
 *    - CS: Mon–Fri only (Sat & Sun excluded).
 *    - Security: Mon–Sat only (Sun excluded).
 * 3. Today is NOT counted as absent unless the check-in window has officially closed today
 *    and the employee did not check in.
 * 4. Future days are NEVER counted as absent.
 * 5. Days before the employee's join date (created_at) are NEVER counted as absent.
 * 6. If the employee has NO attendance history and NO join date within the window,
 *    returns 0/0/0 (avoids fabricating 22 absences for uninitialized/demo accounts).
 */
export function calculate30DayRecap(
  category: 'CS' | 'Security',
  masukRecords: RecapMasukRecord[],
  joinDateStr?: string | null,
  now: Date = getEffectiveNow(),
  _shift?: SecurityShiftOption | null,
): RecapDayStats {
  void _shift

  // Deduplicate records by work_date:
  const hadirDates = new Set<string>()
  const terlambatDates = new Set<string>()

  for (const r of masukRecords) {
    if (r.work_date && r.attendance_type === 'masuk') {
      hadirDates.add(r.work_date)
      if (r.attendance_status === 'terlambat') {
        terlambatDates.add(r.work_date)
      }
    }
  }

  const totalHadir = hadirDates.size
  const totalLate = terlambatDates.size

  // 30 days ago in Jakarta timezone
  const past30StartDate = new Date(now)
  past30StartDate.setDate(past30StartDate.getDate() - 30)
  const past30DaysStr = past30StartDate.toLocaleDateString('en-CA', { timeZone: TIMEZONE })

  // Rule 6: If employee has no attendance records and no join date (or join date outside window),
  // do NOT fabricate absences for an unrecorded past period.
  if (masukRecords.length === 0 && (!joinDateStr || joinDateStr < past30DaysStr)) {
    return { hadir: 0, terlambat: 0, tidakHadir: 0 }
  }

  const elapsedScheduledDays: string[] = []

  // Iterate backwards from yesterday (i=1) to 30 days ago (i=30)
  for (let i = 1; i <= 30; i++) {
    const d = new Date(now)
    d.setDate(now.getDate() - i)
    const dStr = d.toLocaleDateString('en-CA', { timeZone: TIMEZONE })

    // Rule: Skip days before employee joined
    if (joinDateStr && dStr < joinDateStr) continue
    // Rule: Skip days outside the 30-day window
    if (dStr < past30DaysStr) continue

    const dow = d.toLocaleDateString('en-US', { timeZone: TIMEZONE, weekday: 'short' })
    const isScheduledWorkday = category === 'CS'
      ? true  // CS beroperasi Senin–Minggu (7 hari penuh)
      : (dow !== 'Sun')

    if (isScheduledWorkday) {
      elapsedScheduledDays.push(dStr)
    }
  }

  // Today (i=0):
  // Today is the active/current day.
  // Per Ketentuan 4 ("Jangan menghitung tanggal mendatang atau hari kerja yang jadwalnya belum dimulai sebagai absen"),
  // hari ini tidak dihitung sebagai absen pada rekap 30 hari.
  // Kehadiran hari ini (jika sudah presensi masuk) tetap tercatat pada totalHadir.

  // Absences = scheduled elapsed days without attendance
  let absentCount = 0
  for (const dateStr of elapsedScheduledDays) {
    if (!hadirDates.has(dateStr)) {
      absentCount++
    }
  }

  return {
    hadir: totalHadir,
    terlambat: totalLate,
    tidakHadir: absentCount,
  }
}

// ─────────────────────────────────────────────────────────────
// Security Operational 30-Day Recap & Shift Session Builder
// Spec:
// 1. Shift Selesai: Shifts with both check-in (masuk) and check-out (pulang)
// 2. Keterlambatan Masuk: Check-ins marked 'terlambat'
// 3. Pulang Belum Lengkap: Past shifts with check-in but no check-out
// 4. Total Catatan Absensi: Total attendance records logged
// 5. Shift III overnight crossover correctly paired (Day N masuk + Day N+1 pulang)
// ─────────────────────────────────────────────────────────────

export interface SecurityRecapRecord {
  id?: string
  work_date: string
  attendance_type: 'masuk' | 'istirahat' | 'pulang' | string
  attendance_status?: 'tepat_waktu' | 'terlambat' | string
  shift?: SecurityShiftOption | string | null
  recorded_at?: string
  auth_uid?: string
  employee_profile_id?: string
  normalized_name?: string
  category?: string
  employee_name?: string
}

export interface Security30DayRecap {
  shiftSelesai: number
  keterlambatan: number
  pulangBelumLengkap: number
  totalCatatan: number
  totalShifts: number
}

export interface SecurityShiftSession {
  id: string
  work_date: string
  shift: SecurityShiftOption
  isOvernight: boolean
  masuk: SecurityRecapRecord | null
  pulang: SecurityRecapRecord | null
  status: 'selesai' | 'sedang_bertugas' | 'menunggu_pulang' | 'tidak_lengkap'
  isLate: boolean
  masukTime: string
  pulangTime: string
  masukRecordId?: string
  pulangRecordId?: string
}

export function calculateSecurity30DayRecap(
  records: SecurityRecapRecord[],
  todayStr: string,
  yesterdayStr: string,
  now: Date = getEffectiveNow(),
): Security30DayRecap {
  const groupMap = new Map<string, { masuk: SecurityRecapRecord | null; pulang: SecurityRecapRecord | null; work_date: string; shift: SecurityShiftOption }>()

  for (const r of records) {
    if (r.attendance_type !== 'masuk' && r.attendance_type !== 'pulang') continue
    const shift = (r.shift as SecurityShiftOption) || 'Shift I'
    const key = `${r.work_date}___${shift}`
    if (!groupMap.has(key)) {
      groupMap.set(key, { masuk: null, pulang: null, work_date: r.work_date, shift })
    }
    const grp = groupMap.get(key)!
    if (r.attendance_type === 'masuk') {
      grp.masuk = r
    } else if (r.attendance_type === 'pulang') {
      grp.pulang = r
    }
  }

  let shiftSelesai = 0
  let keterlambatan = 0
  let pulangBelumLengkap = 0

  // Current Jakarta hour to evaluate overnight Shift III handover
  const currentJakartaHour = toZonedTime(now, TIMEZONE).getHours()

  for (const grp of groupMap.values()) {
    const hasMasuk = grp.masuk !== null
    const hasPulang = grp.pulang !== null

    if (hasMasuk && grp.masuk!.attendance_status === 'terlambat') {
      keterlambatan++
    }

    if (hasMasuk && hasPulang) {
      shiftSelesai++
    } else if (hasMasuk && !hasPulang) {
      const isOvernight =
        isOvernightSecurityShift(grp.work_date, grp.shift) ||
        grp.shift === 'Shift III' ||
        grp.shift === 'Shift 3' ||
        grp.shift === 'Sesi Malam' ||
        grp.shift === 'shift_2_malam'
      const isTodayShift = grp.work_date === todayStr
      const isYesterdayShift = grp.work_date === yesterdayStr

      if (isTodayShift) {
        // Today's shift: if the checkout window has already closed, count as incomplete past shift.
        if (isCheckoutWindowExpired(grp.work_date, grp.shift, now)) {
          pulangBelumLengkap++
        }
      } else if (isYesterdayShift && isOvernight) {
        // Overnight shift from yesterday: if checkout window has closed, count as incomplete.
        if (isCheckoutWindowExpired(grp.work_date, grp.shift, now) || currentJakartaHour >= 11) {
          pulangBelumLengkap++
        }
      } else {
        // Any other past shift without checkout
        pulangBelumLengkap++
      }
    }
  }

  const validRecords = records.filter(r => r.attendance_type === 'masuk' || r.attendance_type === 'pulang')

  return {
    shiftSelesai,
    keterlambatan,
    pulangBelumLengkap,
    totalCatatan: validRecords.length,
    totalShifts: groupMap.size,
  }
}

export function buildSecurityShiftSessions(
  records: SecurityRecapRecord[],
  todayStr: string,
  yesterdayStr: string,
  now: Date = getEffectiveNow(),
): SecurityShiftSession[] {
  const groupMap = new Map<string, { masuk: SecurityRecapRecord | null; pulang: SecurityRecapRecord | null; work_date: string; shift: SecurityShiftOption }>()

  for (const r of records) {
    if (r.attendance_type !== 'masuk' && r.attendance_type !== 'pulang') continue
    const shift = (r.shift as SecurityShiftOption) || 'Shift I'
    const key = `${r.work_date}___${shift}`
    if (!groupMap.has(key)) {
      groupMap.set(key, { masuk: null, pulang: null, work_date: r.work_date, shift })
    }
    const grp = groupMap.get(key)!
    if (r.attendance_type === 'masuk') {
      grp.masuk = r
    } else if (r.attendance_type === 'pulang') {
      grp.pulang = r
    }
  }

  const sessions: SecurityShiftSession[] = []

  for (const [key, grp] of groupMap.entries()) {
    const isOvernight =
      isOvernightSecurityShift(grp.work_date, grp.shift) ||
      grp.shift === 'Shift III' ||
      grp.shift === 'Shift 3' ||
      grp.shift === 'Sesi Malam' ||
      grp.shift === 'shift_2_malam'
    const hasMasuk = grp.masuk !== null
    const hasPulang = grp.pulang !== null

    const isTodayShift = grp.work_date === todayStr
    const isOvernightActive = isOvernight && grp.work_date === yesterdayStr

    let status: SecurityShiftSession['status'] = 'selesai'

    if (hasMasuk && hasPulang) {
      status = 'selesai'
    } else if (hasMasuk && !hasPulang) {
      if (isTodayShift || isOvernightActive) {
        if (isCheckoutWindowExpired(grp.work_date, grp.shift, now)) {
          status = 'tidak_lengkap'
        } else {
          const win = checkAttendanceWindow('Security', 'pulang', grp.shift, grp.work_date, now)
          if (win === 'open') {
            status = 'menunggu_pulang'
          } else {
            status = 'sedang_bertugas'
          }
        }
      } else {
        status = 'tidak_lengkap'
      }
    } else if (!hasMasuk && hasPulang) {
      status = 'selesai'
    }

    const masukTime = grp.masuk?.recorded_at ? formatJakartaTime(new Date(grp.masuk.recorded_at)) : '--:--'
    let pulangTime = '--:--'
    if (grp.pulang?.recorded_at) {
      const pt = formatJakartaTime(new Date(grp.pulang.recorded_at))
      pulangTime = isOvernight ? `${pt} (H+1)` : pt
    }

    sessions.push({
      id: key,
      work_date: grp.work_date,
      shift: grp.shift,
      isOvernight,
      masuk: grp.masuk,
      pulang: grp.pulang,
      status,
      isLate: grp.masuk?.attendance_status === 'terlambat',
      masukTime,
      pulangTime,
      masukRecordId: grp.masuk?.id,
      pulangRecordId: grp.pulang?.id,
    })
  }

  // Sort sessions descending by work_date (newest first), then by shift order
  sessions.sort((a, b) => {
    if (a.work_date !== b.work_date) {
      return b.work_date.localeCompare(a.work_date)
    }
    return b.shift.localeCompare(a.shift)
  })

  return sessions
}

// ─────────────────────────────────────────────────────────────
// Jakarta Weekly Calendar & CS Attendance Calculation
// ─────────────────────────────────────────────────────────────
export interface WeekDayCount {
  day: string
  label: string
  count: number
  dateStr: string
}

/**
 * Returns the 7 days of the current week (Senin to Minggu)
 * in Asia/Jakarta timezone, strictly formatted as YYYY-MM-DD.
 */
export function getJakartaWeekDays(refDate: Date = getEffectiveNow()): WeekDayCount[] {
  const todayStr = refDate.toLocaleDateString('en-CA', { timeZone: TIMEZONE })
  const [y, m, d] = todayStr.split('-').map(Number)

  // Use noon UTC to prevent any DST or midnight shift
  const jktNoon = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
  const dayOfWeek = jktNoon.getUTCDay() // 0=Sun, 1=Mon, ..., 6=Sat

  // Monday as start of week: diffToMonday = (dayOfWeek + 6) % 7
  const diffToMonday = (dayOfWeek + 6) % 7
  const monday = new Date(jktNoon)
  monday.setUTCDate(jktNoon.getUTCDate() - diffToMonday)

  const dayLabels = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min']
  const weekDays: WeekDayCount[] = []

  for (let i = 0; i < 7; i++) {
    const dayDate = new Date(monday)
    dayDate.setUTCDate(monday.getUTCDate() + i)
    const yStr = dayDate.getUTCFullYear()
    const mStr = String(dayDate.getUTCMonth() + 1).padStart(2, '0')
    const dStr = String(dayDate.getUTCDate()).padStart(2, '0')

    weekDays.push({
      day: dayLabels[i],
      label: dayLabels[i],
      count: 0,
      dateStr: `${yStr}-${mStr}-${dStr}`,
    })
  }

  return weekDays
}

/**
 * Calculates CS weekly attendance from raw attendance records.
 * Ensures:
 * - Only valid 'masuk' records count toward attendance.
 * - Deduplicates by work_date (no double counting if multiple entries exist on the same date).
 * - Preserves exact order and metadata for Monday through Sunday.
 */
export function calculateCSWeeklyAttendance(
  weekDays: WeekDayCount[],
  records: { work_date: string; attendance_type?: string }[],
): WeekDayCount[] {
  const attendedDates = new Set<string>()

  for (const r of records) {
    if (r.work_date && (!r.attendance_type || r.attendance_type.toLowerCase().trim() === 'masuk')) {
      attendedDates.add(r.work_date)
    }
  }

  return weekDays.map(w => ({
    ...w,
    count: attendedDates.has(w.dateStr) ? 1 : 0,
  }))
}

