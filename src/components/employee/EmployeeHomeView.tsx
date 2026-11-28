// ============================================================
// SIPATEN — Employee Home View (CS & Security)
// Responsive: 2-column grid on desktop, single column on mobile
// 100% real Supabase data, camera & attendance preserved
// ============================================================

import React, { useState, useEffect, useMemo } from 'react'
import { Link } from 'react-router-dom'
import {
  Calendar, Check, Clock, ChevronRight, Camera,
  MapPin, AlertCircle, Sunrise, Sunset, Sparkles,
} from 'lucide-react'
import { useAuth } from '../../hooks/useAuth'
import { supabase } from '../../lib/supabase'
import OperationalStatusBadge from '../common/OperationalStatusBadge'
import {
  deriveCSOperationalStatus,
  deriveSecurityOperationalStatus,
  type OperationalStatusType,
} from '../../lib/operationalStatus'
import {
  formatJakartaDate,
  formatJakartaTime,
  getScheduleInfo,
  getCSScheduleSync,
  preloadSchedules,
  getNextAttendanceInfo,
  getAttendanceButtonState,
  getSecurityShiftCheckInStatus,
  getSecurityShiftDisplayLabel,
  isOvernightSecurityShift,
  isCheckoutWindowExpired,
  getAutoSelectSecurityShift,
  getSecurityAvailableOptions,
  shiftsCompatible,
  calculate30DayRecap,
  calculateSecurity30DayRecap,
  buildSecurityShiftSessions,
  getJakartaWeekDays,
  calculateCSWeeklyAttendance,
  type Security30DayRecap,
  type SecurityShiftSession,
  type WeekDayCount,
} from '../../lib/scheduleEngine'
import type { AttendanceRecord, SecurityShiftOption } from '../../types/attendance'
import { getEffectiveNow, subscribeToMockClock } from '../../lib/mockClock'
import TakeAttendanceModal from '../../pages/attendance/TakeAttendanceModal'
import ShiftSelectionModal from './ShiftSelectionModal'
import ServiceMenuGrid from './ServiceMenuGrid'
import {
  SecurityShiftStatusCard,
  SecurityScheduleCard,
  Security30DayRecapCard,
  SecurityShiftHistoryCard,
  SecurityWeeklyChartCard,
} from './SecurityDashboard'
import {
  CSWeeklyChartCard,
  CS30DayRecapCard,
} from './CSDashboard'

interface EmployeeHomeViewProps {
  category: 'CS' | 'Security'
}

/**
 * Resolves the relevant check-in (masuk) and check-out (pulang) records for a specific
 * Security shift option across today and yesterday (for overnight crossovers).
 */
function resolveSecurityShiftRecords(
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

  // 3. Check if targetShift was an overnight shift from yesterday that was completed today
  const yestClosed = secMasukList.find(r =>
    r.work_date === yesterdayDateStr &&
    shiftsCompatible(r.shift, targetShift) &&
    isOvernightSecurityShift(yesterdayDateStr, r.shift) &&
    isClosed(r)
  )
  if (yestClosed) {
    const yPulang = secPulangList.find(p =>
      (p.check_in_record_id && p.check_in_record_id === yestClosed.id) ||
      (!p.check_in_record_id && p.work_date === yesterdayDateStr && shiftsCompatible(p.shift, yestClosed.shift))
    ) || null
    return { masuk: yestClosed, pulang: yPulang }
  }

  return { masuk: null, pulang: null }
}

export default function EmployeeHomeView({ category }: EmployeeHomeViewProps) {
  const { user, profile, employeeProfile } = useAuth()
  // today bisa berubah saat mock clock diaktifkan; dihitung ulang tiap render berdasarkan currentTime
  const [currentTime, setCurrentTime] = useState<Date>(() => getEffectiveNow())
  const today = currentTime.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
  const yesterdayDate = new Date(currentTime)
  yesterdayDate.setDate(yesterdayDate.getDate() - 1)
  const yesterdayStr = yesterdayDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })

  const [securityRawRecords, setSecurityRawRecords] = useState<AttendanceRecord[]>([])

  const [todayRecords, setTodayRecords] = useState<{
    masuk: AttendanceRecord | null
    istirahat: AttendanceRecord | null
    pulang: AttendanceRecord | null
  }>({ masuk: null, istirahat: null, pulang: null })

  const [monthStats, setMonthStats] = useState({ hadir: 0, terlambat: 0, tidakHadir: 0 })
  const [securityRecap, setSecurityRecap] = useState<Security30DayRecap>({
    shiftSelesai: 0,
    keterlambatan: 0,
    pulangBelumLengkap: 0,
    totalCatatan: 0,
    totalShifts: 0,
  })
  const [securitySessions, setSecuritySessions] = useState<SecurityShiftSession[]>([])
  const [weekChartData, setWeekChartData] = useState<WeekDayCount[]>([])
  const [recentRecords, setRecentRecords] = useState<AttendanceRecord[]>([])

  const [isTakeModalOpen, setIsTakeModalOpen] = useState(false)
  const [attendanceTypeToTake, setAttendanceTypeToTake] = useState<'masuk' | 'istirahat' | 'pulang'>('masuk')
  const [isLoading, setIsLoading] = useState(true)

  const [selectedShift, setSelectedShift] = useState<SecurityShiftOption | null>(null)
  // Shift selection modal state (Security masuk only)
  const [isShiftPickerOpen, setIsShiftPickerOpen] = useState(false)
  const [completedOvernightInfo, setCompletedOvernightInfo] = useState<{
    masuk: AttendanceRecord
    pulang: AttendanceRecord
  } | null>(null)

  // Tick setiap detik — saat mock clock aktif, getEffectiveNow() mengembalikan waktu simulasi
  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(getEffectiveNow()), 1000)
    return () => clearInterval(timer)
  }, [])

  // Subscribe ke perubahan mock clock agar UI langsung re-render + reload data tanpa refresh browser
  useEffect(() => {
    const unsub = subscribeToMockClock(() => {
      setCurrentTime(getEffectiveNow())
      loadAttendanceData()
    })
    return unsub
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, user?.id, employeeProfile?.id])

  // Preload schedule cache and periodically refresh so changes in Settings are picked up
  useEffect(() => {
    preloadSchedules()
    const refreshSched = setInterval(() => preloadSchedules(), 60000)
    return () => clearInterval(refreshSched)
  }, [])

  useEffect(() => {
    // Clean cache on account switch
    setTodayRecords({ masuk: null, istirahat: null, pulang: null })
    setMonthStats({ hadir: 0, terlambat: 0, tidakHadir: 0 })
    setSecurityRecap({ shiftSelesai: 0, keterlambatan: 0, pulangBelumLengkap: 0, totalCatatan: 0, totalShifts: 0 })
    setSecuritySessions([])
    setWeekChartData([])
    setRecentRecords([])
    loadAttendanceData()
  }, [category, user?.id, employeeProfile?.id, employeeProfile?.normalized_name, today])

  async function loadAttendanceData() {
    setIsLoading(true)
    const employeeName = employeeProfile?.full_name || profile?.full_name
    const normName = employeeProfile?.normalized_name || (employeeName ? employeeName.toLowerCase().trim() : '')

    if (!normName && !employeeName && !user?.id) { setIsLoading(false); return }

    const idFilter = user?.id
      ? `auth_uid.eq.${user.id},employee_profile_id.eq.${employeeProfile?.id || user.id},normalized_name.eq.${normName}`
      : `normalized_name.eq.${normName}`

    // For Security Shift III overnight crossover, also query yesterday's records.
    // A guard who checked in yesterday evening (masuk) will do checkout this morning (H+1);
    // their masuk and pulang both have yesterday's work_date.
    // Gunakan getEffectiveNow() agar mock clock (dev-only) mempengaruhi kalkulasi tanggal.
    const effectiveNow = getEffectiveNow()
    const yesterday = new Date(effectiveNow)
    yesterday.setDate(yesterday.getDate() - 1)
    const yesterdayStr = yesterday.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })

    try {
      // 1. Today's records (and yesterday for Security Shift III H+1 crossover)
      const datesToQuery = category === 'Security' ? [today, yesterdayStr] : [today]
      const { data: recentList } = await supabase
        .from('attendance_records')
        .select('*')
        .in('work_date', datesToQuery)
        .eq('category', category)
        .or(idFilter)

      if (recentList) {
        const filtered = recentList.filter(r => {
          if (r.auth_uid && user?.id && r.auth_uid === user.id) return true
          if (employeeProfile?.id && r.employee_profile_id === employeeProfile.id) return true
          return r.category === category && (r.normalized_name === normName || r.employee_name === employeeName)
        })

        let masuk: AttendanceRecord | null = null
        let istirahat: AttendanceRecord | null = null
        let pulang: AttendanceRecord | null = null

        if (category === 'Security') {
          setSecurityRawRecords(filtered)
          // Separate Security masuk and pulang lists
          const secMasukList = filtered.filter(r => r.attendance_type === 'masuk')
          const secPulangList = filtered.filter(r => r.attendance_type === 'pulang')

          // Helper: is this check-in paired with any existing check-out?
          const isClosed = (m: AttendanceRecord) => {
            return secPulangList.some(p =>
              (p.check_in_record_id && p.check_in_record_id === m.id) ||
              (!p.check_in_record_id && p.work_date === m.work_date && shiftsCompatible(p.shift, m.shift))
            )
          }

          // Active Ongoing Record Detection:
          // An Active Record is an unclosed check-in whose checkout window has NOT expired yet!
          // Unclosed shifts whose checkout window has closed (lupa check-out) do NOT block new shifts.
          const unclosedTodayOngoing = secMasukList.find(r =>
            r.work_date === today &&
            !isClosed(r) &&
            !isCheckoutWindowExpired(r.work_date, r.shift, effectiveNow)
          ) || null

          const unclosedYesterdayOvernightOngoing = secMasukList.find(r =>
            r.work_date === yesterdayStr &&
            isOvernightSecurityShift(yesterdayStr, r.shift) &&
            !isClosed(r) &&
            !isCheckoutWindowExpired(r.work_date, r.shift, effectiveNow)
          ) || null

          // Priority: unclosed today ongoing, then unclosed yesterday overnight ongoing
          const ongoingRecord = unclosedTodayOngoing || unclosedYesterdayOvernightOngoing

          // Check if yesterday had an overnight shift that was completed today
          const yOvernightMasuk = secMasukList.find(r =>
            r.work_date === yesterdayStr &&
            isOvernightSecurityShift(yesterdayStr, r.shift) &&
            isClosed(r)
          ) || null

          if (yOvernightMasuk && !ongoingRecord) {
            const yPulang = secPulangList.find(p =>
              (p.check_in_record_id && p.check_in_record_id === yOvernightMasuk.id) ||
              (!p.check_in_record_id && p.work_date === yesterdayStr && shiftsCompatible(p.shift, yOvernightMasuk.shift))
            ) || null

            if (yPulang) {
              setCompletedOvernightInfo({ masuk: yOvernightMasuk, pulang: yPulang })
            }
          } else {
            setCompletedOvernightInfo(null)
          }

          // Determine target shift for display
          let targetShift: SecurityShiftOption | null = null

          if (ongoingRecord && ongoingRecord.shift) {
            targetShift = ongoingRecord.shift as SecurityShiftOption
          } else {
            const autoShift = getAutoSelectSecurityShift(today, effectiveNow)
            const availableToday = getSecurityAvailableOptions(today)
            if (autoShift && availableToday.includes(autoShift)) {
              targetShift = autoShift
            } else if (selectedShift && availableToday.includes(selectedShift as any)) {
              targetShift = selectedShift
            } else {
              targetShift = availableToday[0] || null
            }
          }

          setSelectedShift(targetShift)
          const resolved = resolveSecurityShiftRecords(targetShift, filtered, today, yesterdayStr, effectiveNow)
          masuk = resolved.masuk
          pulang = resolved.pulang
        } else {
          // CS logic (no shifts)
          masuk = filtered.find(r => r.attendance_type === 'masuk' && r.work_date === today) || null
          istirahat = filtered.find(r => r.attendance_type === 'istirahat' && r.work_date === today) || null
          pulang = filtered.find(r => r.attendance_type === 'pulang' && r.work_date === today) || null
          setCompletedOvernightInfo(null)
        }

        setTodayRecords({ masuk, istirahat, pulang })
      }

      // 2. Past 30 days for personal stats
      // Query 31 hari ke belakang agar kita bisa exclude hari ini secara eksplisit di client.
      const past30StartDate = new Date(effectiveNow)
      past30StartDate.setDate(past30StartDate.getDate() - 30)
      const past30Days = past30StartDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
      const { data: monthList } = await supabase
        .from('attendance_records')
        .select('id, work_date, attendance_type, attendance_status, shift, recorded_at, auth_uid, employee_profile_id, normalized_name, category, employee_name')
        .eq('category', category)
        .or(idFilter)
        .gte('work_date', past30Days)

      if (monthList) {
        const personalMonth = monthList.filter(r => {
          if (r.auth_uid && user?.id && r.auth_uid === user.id) return true
          if (employeeProfile?.id && r.employee_profile_id === employeeProfile.id) return true
          return r.category === category && (r.normalized_name === normName || r.employee_name === employeeName)
        })

        if (category === 'Security') {
          const secRecap = calculateSecurity30DayRecap(personalMonth, today, yesterdayStr, effectiveNow)
          setSecurityRecap(secRecap)
          const secSessions = buildSecurityShiftSessions(personalMonth, today, yesterdayStr, effectiveNow)
          setSecuritySessions(secSessions)
        } else {
          const masukRecords = personalMonth.filter(r => r.attendance_type === 'masuk')

          // Tanggal bergabung pegawai (YYYY-MM-DD) dalam timezone Jakarta
          // Cek employeeProfile.created_at, profile.created_at, atau user.created_at
          const rawCreatedAt =
            (employeeProfile as { created_at?: string } | null)?.created_at ||
            profile?.created_at ||
            user?.created_at

          const joinDateStr: string | null = rawCreatedAt
            ? new Date(rawCreatedAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
            : null

          const recapStats = calculate30DayRecap(
            category,
            masukRecords,
            joinDateStr,
            effectiveNow,
            selectedShift,
          )
          setMonthStats(recapStats)
        }
      }

      // 3. Weekly bar chart data (Strict Asia/Jakarta calendar)
      const weekDays = getJakartaWeekDays(effectiveNow)
      const mondayStr = weekDays[0].dateStr
      const sundayStr = weekDays[6].dateStr
      const { data: weekList } = await supabase
        .from('attendance_records')
        .select('work_date, attendance_type, auth_uid, employee_profile_id, normalized_name, category, employee_name')
        .eq('category', category)
        .eq('attendance_type', 'masuk')
        .or(idFilter)
        .gte('work_date', mondayStr)
        .lte('work_date', sundayStr)

      if (weekList) {
        const personalWeek = weekList.filter(r => {
          if (r.auth_uid && user?.id && r.auth_uid === user.id) return true
          if (employeeProfile?.id && r.employee_profile_id === employeeProfile.id) return true
          return r.category === category && (r.normalized_name === normName || r.employee_name === employeeName)
        })

        if (category === 'CS') {
          const resolvedWeek = calculateCSWeeklyAttendance(weekDays, personalWeek)
          setWeekChartData(resolvedWeek)
        } else {
          personalWeek.forEach(r => {
            const item = weekDays.find(w => w.dateStr === r.work_date)
            if (item) item.count += 1
          })
          setWeekChartData(weekDays)
        }
      } else {
        setWeekChartData(weekDays)
      }

      // 4. Recent 5 records
      const { data: recent } = await supabase
        .from('attendance_records')
        .select('*')
        .eq('category', category)
        .or(idFilter)
        .order('work_date', { ascending: false })
        .order('recorded_at', { ascending: false })
        .limit(10)

      if (recent) {
        const personalRecent = (recent as AttendanceRecord[]).filter(r => {
          if (r.auth_uid && user?.id && r.auth_uid === user.id) return true
          if (employeeProfile?.id && r.employee_profile_id === employeeProfile.id) return true
          return r.category === category && (r.normalized_name === normName || r.employee_name === employeeName)
        }).slice(0, 5)
        setRecentRecords(personalRecent)
      }
    } catch (err) {
      console.warn('Error fetching employee dashboard data:', err)
    } finally {
      setIsLoading(false)
    }
  }

  const scheduleDisplay = useMemo(() => {
    if (category === 'CS') {
      const cs = getCSScheduleSync()
      const fmt = (s: string, e: string) => `${s.replace(':', '.')} – ${e.replace(':', '.')} WIB`
      return {
        masuk: fmt(cs.masuk.open, cs.masuk.ontime_deadline),
        istirahat: fmt(cs.istirahat.start, cs.istirahat.end),
        pulang: fmt(cs.pulang.start, cs.pulang.end),
      }
    } else {
      const activeWorkDate = todayRecords.masuk?.work_date || today
      const sched = selectedShift ? getScheduleInfo('Security', 'masuk', selectedShift, activeWorkDate) : null
      const schedEnd = selectedShift ? getScheduleInfo('Security', 'pulang', selectedShift, activeWorkDate) : null
      return {
        masuk: sched ? `${sched.scheduledStart.replace(':', '.')} – ${sched.scheduledEnd.replace(':', '.')} WIB` : 'Pilih Shift',
        istirahat: 'Shift Kerja Berlanjut',
        pulang: schedEnd ? `${schedEnd.scheduledStart.replace(':', '.')}${schedEnd.isNextDay ? ' (H+1)' : ''} WIB` : 'Pilih Shift',
      }
    }
  }, [category, selectedShift, today, todayRecords.masuk?.work_date])

  const handleOpenTakeModal = (type: 'masuk' | 'istirahat' | 'pulang') => {
    if (category === 'Security' && type === 'masuk') {
      if (!selectedShift) {
        setIsShiftPickerOpen(true)
        return
      }
      if (todayRecords.masuk) {
        // Shift yang sedang dipilih sudah check-in — cegah duplikasi pada shift ini
        return
      }
      setAttendanceTypeToTake('masuk')
      setIsTakeModalOpen(true)
      return
    }
    if (category === 'Security' && !selectedShift && !todayRecords.masuk) {
      setIsShiftPickerOpen(true)
      return
    }
    setAttendanceTypeToTake(type)
    setIsTakeModalOpen(true)
  }

  const handleConfirmSecurityShift = (confirmedShift: SecurityShiftOption) => {
    setSelectedShift(confirmedShift)
    setIsShiftPickerOpen(false)
    const resolved = resolveSecurityShiftRecords(confirmedShift, securityRawRecords, today, yesterdayStr, currentTime)
    setTodayRecords({ masuk: resolved.masuk, istirahat: null, pulang: resolved.pulang })

    if (resolved.masuk) {
      // Shift ini sudah check-in hari ini, tidak perlu membuka modal check-in ulang
      return
    }

    const check = getSecurityShiftCheckInStatus(confirmedShift, today, currentTime)
    if (check.windowStatus === 'belum_dibuka') {
      // Shift is updated on the dashboard so officer sees the exact schedule and disabled button with countdown,
      // but camera modal is not opened because check-in window is not yet active.
      const card = document.getElementById('presensi-hari-ini-card')
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
      return
    }
    setAttendanceTypeToTake('masuk')
    setIsTakeModalOpen(true)
  }

  const handlePresensiMenuClick = () => {
    if (category === 'Security' && !selectedShift && !todayRecords.masuk) {
      setIsShiftPickerOpen(true)
      return
    }
    if (buttonState.status === 'can_masuk') {
      handleOpenTakeModal('masuk')
    } else if (buttonState.status === 'can_istirahat') {
      handleOpenTakeModal('istirahat')
    } else if (buttonState.status === 'can_pulang') {
      handleOpenTakeModal('pulang')
    } else {
      const card = document.getElementById('presensi-hari-ini-card')
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
    }
  }

  const displayName = employeeProfile?.full_name || profile?.full_name || 'Pegawai'
  const roleLabel = category === 'CS' ? 'Cleaning Service' : 'Security / Keamanan'

  // Derive next attendance info from today's completed records
  const completedTypes = [
    ...(todayRecords.masuk ? ['masuk'] : []),
    ...(todayRecords.istirahat ? ['istirahat'] : []),
    ...(todayRecords.pulang ? ['pulang'] : []),
  ] as ('masuk' | 'istirahat' | 'pulang')[]

  const effectiveWorkDate = (todayRecords.masuk?.work_date as string) || today
  const nextInfo = getNextAttendanceInfo(category, completedTypes, selectedShift, effectiveWorkDate, currentTime)
  const buttonState = getAttendanceButtonState(category, todayRecords, selectedShift, effectiveWorkDate, currentTime)

  // Clock display
  const timeStr = currentTime.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

  // Status Operasional Pegawai Dinamis (CS & Security)
  const employeeOperationalStatus: OperationalStatusType = useMemo(() => {
    if (category === 'CS') {
      return deriveCSOperationalStatus(
        todayRecords.masuk,
        todayRecords.pulang,
        currentTime,
        todayRecords.masuk?.review_status || todayRecords.pulang?.review_status,
      )
    } else {
      // Security
      if (completedOvernightInfo && !todayRecords.masuk) {
        return 'tugas_selesai'
      }
      return deriveSecurityOperationalStatus(
        todayRecords.masuk,
        todayRecords.pulang,
        selectedShift,
        todayRecords.masuk?.work_date || today,
        currentTime,
        todayRecords.masuk?.review_status || todayRecords.pulang?.review_status,
      )
    }
  }, [category, todayRecords, completedOvernightInfo, selectedShift, today, currentTime])

  // Is action currently active?
  const isActionActive = buttonState.status === 'can_masuk' || buttonState.status === 'can_istirahat' || buttonState.status === 'can_pulang'

  // Banner warna latar
  const bannerBg = todayRecords.pulang
    ? 'bg-neutral-50 border-neutral-200'
    : isActionActive
      ? 'bg-neutral-900 border-neutral-800'
      : 'bg-neutral-50 border-neutral-200'

  // Next Attendance Banner — dihitung sebelum render untuk menghindari nested ternary
  let nextAttendanceBanner: React.ReactNode
  if (todayRecords.pulang) {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-white border border-neutral-200 flex items-center justify-center flex-shrink-0 mt-0.5">
          <Check size={14} strokeWidth={2.8} className="text-neutral-700" />
        </div>
        <div>
          <p className="text-xs font-bold text-neutral-700">Semua presensi hari ini selesai</p>
          <p className="text-[11px] text-neutral-500 mt-0.5">Sampai jumpa besok. Istirahat yang cukup!</p>
        </div>
      </>
    )
  } else if (buttonState.status === 'workday_holiday') {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-neutral-100 flex items-center justify-center flex-shrink-0 mt-0.5 text-neutral-600">
          <Calendar size={13} />
        </div>
        <div>
          <p className="text-xs font-bold text-neutral-800">{buttonState.title}</p>
          <p className="text-[11px] text-neutral-500 mt-0.5">{buttonState.message}</p>
        </div>
      </>
    )
  } else if (buttonState.status === 'window_closed') {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-neutral-100 flex items-center justify-center flex-shrink-0 mt-0.5 text-neutral-600">
          <AlertCircle size={13} />
        </div>
        <div>
          <p className="text-xs font-bold text-neutral-800">{buttonState.title}</p>
          <p className="text-[11px] text-neutral-500 mt-0.5">{buttonState.message}</p>
        </div>
      </>
    )
  } else if (buttonState.status === 'can_masuk') {
    const openT = (buttonState.openTime || buttonState.startTime).replace(':', '.')
    const deadlineT = (buttonState.deadlineTime || buttonState.endTime).replace(':', '.')
    const closeT = (buttonState.closeTime || buttonState.endTime).replace(':', '.')
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-white/10 text-white flex items-center justify-center flex-shrink-0 mt-0.5">
          <Camera size={13} />
        </div>
        <div className="flex-1">
          <p className="text-[11px] font-semibold text-neutral-400">
            {buttonState.isLate ? 'Jendela Check-In (Terlambat)' : 'Jendela Check-In Dibuka'}
          </p>
          {category === 'CS' ? (
            <div className="mt-1 space-y-0.5">
              <p className="text-[10px] text-neutral-300">
                <span className="font-semibold text-white">Buka:</span> {openT} WIB
              </p>
              <p className="text-[10px] text-neutral-300">
                <span className="font-semibold text-white">Batas tepat waktu:</span> {deadlineT} WIB
              </p>
              <p className="text-[10px] text-neutral-300">
                <span className="font-semibold text-white">Tutup:</span> {closeT} WIB
              </p>
            </div>
          ) : (
            <p className="text-xs font-bold mt-0.5 text-white">
              Waktu presensi masuk: {openT} – {closeT} WIB
            </p>
          )}
          <p className="text-[10px] mt-1 text-neutral-400">
            {buttonState.isLate
              ? 'Waktu check-in telah melewati batas tepat waktu. Presensi akan dicatat sebagai terlambat.'
              : 'Ambil foto selfie di area kantor untuk melakukan presensi masuk.'}
          </p>
        </div>
      </>
    )
  } else if (buttonState.status === 'waiting_istirahat') {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-neutral-100 flex items-center justify-center flex-shrink-0 mt-0.5 text-neutral-600">
          <Clock size={13} />
        </div>
        <div>
          <p className="text-[11px] font-semibold text-neutral-500">Presensi berikutnya</p>
          <p className="text-xs font-bold mt-0.5 text-neutral-900">
            Istirahat pukul {buttonState.startTime.replace(':', '.')} WIB
          </p>
          <p className="text-[10px] mt-0.5 text-neutral-400">
            Tombol presensi istirahat akan aktif otomatis pukul {buttonState.startTime.replace(':', '.')} WIB.
          </p>
        </div>
      </>
    )
  } else if (buttonState.status === 'can_istirahat') {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-white/10 text-white flex items-center justify-center flex-shrink-0 mt-0.5">
          <Camera size={13} />
        </div>
        <div>
          <p className="text-[11px] font-semibold text-neutral-400">Waktu Istirahat Sedang Berlangsung</p>
          <p className="text-xs font-bold mt-0.5 text-white">
            Presensi istirahat: {buttonState.startTime.replace(':', '.')} – {buttonState.endTime.replace(':', '.')} WIB
          </p>
          <p className="text-[10px] mt-0.5 text-neutral-400">
            Silakan ambil foto selfie untuk mencatat presensi istirahat siang.
          </p>
        </div>
      </>
    )
  } else if (buttonState.status === 'waiting_pulang') {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-neutral-100 flex items-center justify-center flex-shrink-0 mt-0.5 text-neutral-600">
          <Clock size={13} />
        </div>
        <div>
          <p className="text-[11px] font-semibold text-neutral-500">Presensi berikutnya</p>
          <p className="text-xs font-bold mt-0.5 text-neutral-900">
            Pulang pukul {buttonState.startTime.replace(':', '.')} WIB{buttonState.note ? ` ${buttonState.note}` : ''}
          </p>
          <p className="text-[10px] mt-0.5 text-neutral-400">
            Tombol presensi pulang akan aktif saat waktu pulang tiba.
          </p>
        </div>
      </>
    )
  } else if (buttonState.status === 'can_pulang') {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-white/10 text-white flex items-center justify-center flex-shrink-0 mt-0.5">
          <Camera size={13} />
        </div>
        <div>
          <p className="text-[11px] font-semibold text-neutral-400">Waktu Check-Out Tiba</p>
          <p className="text-xs font-bold mt-0.5 text-white">
            Presensi pulang dibuka mulai pukul {buttonState.startTime.replace(':', '.')} WIB
          </p>
          <p className="text-[10px] mt-0.5 text-neutral-400">
            Silakan ambil foto selfie sebelum meninggalkan lokasi kerja.
          </p>
        </div>
      </>
    )
  } else if (category === 'Security' && !selectedShift && !todayRecords.masuk) {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-neutral-100 flex items-center justify-center flex-shrink-0 mt-0.5 text-neutral-700">
          <Clock size={13} />
        </div>
        <div>
          <p className="text-[11px] font-semibold text-neutral-500">Shift Belum Ditentukan</p>
          <p className="text-xs font-bold text-neutral-900 mt-0.5">Pilih shift tugas Anda hari ini</p>
          <p className="text-[10px] text-neutral-400 mt-0.5">Tentukan shift dinas Anda sebelum absen.</p>
        </div>
      </>
    )
  } else if (nextInfo) {
    nextAttendanceBanner = (
      <>
        <div className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 mt-0.5 ${todayRecords.masuk ? 'bg-white/10 text-white' : 'bg-neutral-100 text-neutral-600'
          }`}>
          <Clock size={13} />
        </div>
        <div>
          <p className={`text-[11px] font-semibold ${todayRecords.masuk ? 'text-neutral-400' : 'text-neutral-500'
            }`}>
            {todayRecords.masuk ? 'Presensi berikutnya' : 'Presensi hari ini dimulai'}
          </p>
          <p className={`text-xs font-bold mt-0.5 ${todayRecords.masuk ? 'text-white' : 'text-neutral-900'
            }`}>
            {nextInfo.label} pukul {nextInfo.startTime.replace(':', '.')} WIB
            {nextInfo.note ? ` ${nextInfo.note}` : ''}
          </p>
          <p className={`text-[10px] mt-0.5 ${todayRecords.masuk ? 'text-neutral-500' : 'text-neutral-400'
            }`}>
            Pastikan Anda melakukan presensi sesuai jadwal.
          </p>
        </div>
      </>
    )
  } else {
    nextAttendanceBanner = (
      <>
        <div className="w-7 h-7 rounded-full bg-neutral-100 flex items-center justify-center flex-shrink-0 mt-0.5">
          <AlertCircle size={13} className="text-neutral-400" />
        </div>
        <div>
          <p className="text-xs font-bold text-neutral-700">Jadwal belum dikonfigurasi</p>
          <p className="text-[11px] text-neutral-500 mt-0.5">Hubungi Admin untuk mengatur jadwal presensi.</p>
        </div>
      </>
    )
  }

  return (
    <>
      {/* ─── Welcome strip (full width) ─── */}
      <div className="mb-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm text-neutral-500">Selamat Datang,</p>
            <h2 className="text-xl font-bold text-neutral-900 mt-0.5">{displayName}</h2>
            <div className="flex items-center gap-2 mt-1 flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-neutral-600 bg-neutral-100 border border-neutral-200 rounded-full px-2.5 py-1">
                {category === 'CS' ? '🎧' : '🛡️'} {roleLabel}
              </span>
              {category === 'Security' && (
                <span className={`inline-flex items-center gap-1 text-xs font-semibold rounded-full px-2.5 py-1 ${
                  selectedShift
                    ? 'bg-white border border-neutral-200 text-neutral-700'
                    : 'bg-amber-50 border border-amber-200 text-amber-800'
                }`}>
                  <Clock size={11} />
                  {selectedShift ? getSecurityShiftDisplayLabel(selectedShift, todayRecords.masuk?.work_date || today) : 'Pilih Shift'}
                </span>
              )}
              {/* Animasi Status Operasional Pegawai (CS: emerald, Security: navy/teal) — Badge Perlu Perhatian dihilangkan pada dashboard pegawai */}
              {employeeOperationalStatus !== 'perlu_perhatian' && (
                <OperationalStatusBadge
                  status={employeeOperationalStatus}
                  category={category}
                  size="md"
                  hideIfPerluPerhatian
                />
              )}
            </div>
          </div>

          {/* Live Clock (desktop supplement) */}
          <div className="hidden md:flex flex-col items-end text-right flex-shrink-0">
            <p className="text-2xl font-bold text-neutral-900 font-mono tabular-nums">{timeStr}</p>
            <p className="text-xs text-neutral-400 mt-0.5">{formatJakartaDate(currentTime)}</p>
          </div>
        </div>
      </div>

      {/* ─── Two-column grid (desktop) / stacked (mobile) ─── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">

        {/* ── LEFT COLUMN (2/3 width on desktop): Main attendance + Weekly recap ── */}
        <div className="lg:col-span-2 space-y-5">

          {/* Banner konfirmasi shift overnight semalam selesai */}
          {category === 'Security' && completedOvernightInfo && !todayRecords.masuk && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 flex items-start gap-3 shadow-xs">
              <div className="w-8 h-8 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center flex-shrink-0 mt-0.5">
                <Check size={16} strokeWidth={2.5} />
              </div>
              <div className="flex-1">
                <p className="text-xs font-bold text-emerald-950">
                  Shift Semalam Telah Selesai ({getSecurityShiftDisplayLabel(completedOvernightInfo.masuk.shift, completedOvernightInfo.masuk.work_date)})
                </p>
                <p className="text-[11px] text-emerald-800 mt-0.5 leading-relaxed">
                  Presensi pulang tercatat pukul {formatJakartaTime(new Date(completedOvernightInfo.pulang.recorded_at))} WIB. Rekapitulasi dan riwayat telah diperbarui. Silakan pilih shift dinas baru di bawah ini jika Anda bertugas hari ini.
                </p>
              </div>
            </div>
          )}

          {/* A. Main Attendance Card */}
          {category === 'Security' ? (
            <SecurityShiftStatusCard
              isLoading={isLoading}
              status={
                todayRecords.pulang
                  ? 'selesai'
                  : todayRecords.masuk
                    ? buttonState.status === 'can_pulang'
                      ? 'menunggu_pulang'
                      : 'sedang_bertugas'
                    : 'belum_masuk'
              }
              selectedShift={selectedShift}
              workDateStr={todayRecords.masuk?.work_date || today}
              masukTime={todayRecords.masuk?.recorded_at ? formatJakartaTime(new Date(todayRecords.masuk.recorded_at)) : '--:--'}
              pulangTime={
                todayRecords.pulang?.recorded_at
                  ? `${formatJakartaTime(new Date(todayRecords.pulang.recorded_at))}${
                      selectedShift && isOvernightSecurityShift(todayRecords.masuk?.work_date || today, selectedShift) ? ' (H+1)' : ''
                    }`
                  : '--:--'
              }
              isLate={
                todayRecords.masuk
                  ? todayRecords.masuk.attendance_status === 'terlambat'
                  : Boolean(buttonState.status === 'can_masuk' && 'isLate' in buttonState && buttonState.isLate)
              }
              isOvernight={Boolean(selectedShift && isOvernightSecurityShift(todayRecords.masuk?.work_date || today, selectedShift))}
              buttonStateTitle={buttonState.title}
              canTakeMasuk={Boolean(selectedShift && buttonState.status === 'can_masuk')}
              canTakePulang={Boolean(buttonState.status === 'can_pulang')}
              waitingMessage={'message' in buttonState ? (buttonState as { message?: string }).message : buttonState.title}
              masukRecordId={todayRecords.masuk?.id}
              onOpenTakeModal={handleOpenTakeModal}
              onChangeShiftClick={() => {
                setIsShiftPickerOpen(true)
              }}
              onSelectShift={(shift) => {
                setSelectedShift(shift)
                const resolved = resolveSecurityShiftRecords(shift, securityRawRecords, today, yesterdayStr, currentTime)
                setTodayRecords({ masuk: resolved.masuk, istirahat: null, pulang: resolved.pulang })
              }}
            />
          ) : isLoading ? (
            <div id="presensi-hari-ini-card" className="bg-white rounded-2xl border border-neutral-200 shadow-sm overflow-hidden scroll-mt-20 p-5 space-y-5 animate-pulse">
              <div className="flex items-center justify-between pb-4 border-b border-neutral-100">
                <div className="h-4 w-36 bg-neutral-200 rounded-md" />
                <div className="h-3 w-24 bg-neutral-100 rounded-md" />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="bg-neutral-50 rounded-xl p-4 border border-neutral-100 space-y-2">
                  <div className="h-3 w-16 bg-neutral-200 rounded-md" />
                  <div className="h-8 w-24 bg-neutral-200 rounded-md" />
                </div>
                <div className="bg-neutral-50 rounded-xl p-4 border border-neutral-100 space-y-2">
                  <div className="h-3 w-16 bg-neutral-200 rounded-md" />
                  <div className="h-8 w-24 bg-neutral-200 rounded-md" />
                </div>
              </div>
              <div className="w-full py-4 bg-neutral-100 border border-neutral-200 rounded-xl flex items-center justify-center text-xs font-semibold text-neutral-400">
                Memuat data presensi...
              </div>
            </div>
          ) : (
            <div id="presensi-hari-ini-card" className="bg-white rounded-2xl border border-neutral-200 shadow-sm overflow-hidden scroll-mt-20">
              {/* Card header */}
              <div className="px-5 py-4 border-b border-neutral-100 flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2">
                  <div className="w-6 h-6 rounded-lg bg-emerald-100 border border-emerald-200 text-emerald-800 flex items-center justify-center font-bold text-xs shadow-2xs">
                    <Sparkles size={13} className="text-emerald-700" />
                  </div>
                  <h3 className="text-sm font-bold text-neutral-900">Presensi Hari Ini (CS)</h3>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-neutral-400 font-medium">{formatJakartaDate(currentTime)}</span>
                  {employeeOperationalStatus !== 'perlu_perhatian' && (
                    <OperationalStatusBadge
                      status={employeeOperationalStatus}
                      category="CS"
                      size="sm"
                      hideIfPerluPerhatian
                    />
                  )}
                </div>
              </div>

              <div className="p-5">
                {/* Check-in / Check-out time display */}
                <div className="grid grid-cols-2 gap-4 mb-5">
                  {/* Check-In */}
                  <div className="bg-neutral-50 rounded-xl p-4 border border-neutral-100">
                    <div className="flex items-center gap-2 mb-2">
                      <Sunrise size={15} className="text-neutral-500" />
                      <span className="text-[11px] font-semibold text-neutral-500 uppercase tracking-wide">Check-In</span>
                    </div>
                    {todayRecords.masuk ? (
                      <p className="text-2xl font-bold text-neutral-900 font-mono tabular-nums">
                        {todayRecords.masuk.recorded_at
                          ? formatJakartaTime(new Date(todayRecords.masuk.recorded_at))
                          : '--:--'}
                      </p>
                    ) : (
                      <p className="text-2xl font-bold text-neutral-300 font-mono">--:--</p>
                    )}
                    {todayRecords.masuk && (
                      <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                        <span className={`inline-flex items-center text-[10px] font-semibold px-2 py-0.5 rounded-full ${todayRecords.masuk.attendance_status === 'terlambat'
                            ? 'bg-neutral-900 text-white'
                            : 'bg-neutral-100 text-neutral-700 border border-neutral-200'
                          }`}>
                          {todayRecords.masuk.attendance_status === 'terlambat' ? 'Terlambat' : 'Tepat Waktu'}
                        </span>
                        {todayRecords.masuk.shift && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-neutral-100 text-neutral-800 border border-neutral-200">
                            <Clock size={10} />
                            {getSecurityShiftDisplayLabel(todayRecords.masuk.shift, todayRecords.masuk.work_date)}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Check-Out */}
                  <div className="bg-neutral-50 rounded-xl p-4 border border-neutral-100">
                    <div className="flex items-center gap-2 mb-2">
                      <Sunset size={15} className="text-neutral-500" />
                      <span className="text-[11px] font-semibold text-neutral-500 uppercase tracking-wide">Check-Out</span>
                    </div>
                    {todayRecords.pulang ? (
                      <p className="text-2xl font-bold text-neutral-900 font-mono tabular-nums">
                        {todayRecords.pulang.recorded_at
                          ? formatJakartaTime(new Date(todayRecords.pulang.recorded_at))
                          : '--:--'}
                      </p>
                    ) : (
                      <p className="text-2xl font-bold text-neutral-300 font-mono">--:--</p>
                    )}
                    {todayRecords.pulang && (
                      <span className="mt-1 inline-flex items-center text-[10px] font-semibold px-2 py-0.5 rounded-full bg-neutral-100 text-neutral-700 border border-neutral-200">
                        Selesai
                      </span>
                    )}
                  </div>
                </div>

                {/* Action Button & Scheduling Area */}
                {buttonState.status === 'workday_holiday' ? (
                  <div className="p-5 bg-neutral-50 rounded-xl border border-neutral-200 text-center space-y-2">
                    <div className="w-10 h-10 rounded-full bg-neutral-200 text-neutral-600 flex items-center justify-center mx-auto">
                      <Calendar size={18} />
                    </div>
                    <p className="text-xs font-bold text-neutral-900">{buttonState.title}</p>
                    <p className="text-[11px] text-neutral-500 leading-relaxed max-w-sm mx-auto">
                      {buttonState.message}
                    </p>
                  </div>
                ) : buttonState.status === 'waiting_masuk' ? (
                  <div className="p-4 bg-neutral-50 rounded-xl border border-neutral-200 space-y-3">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-full bg-neutral-100 border border-neutral-200 flex items-center justify-center flex-shrink-0 text-neutral-600">
                        <Clock size={16} />
                      </div>
                      <div>
                        <p className="text-xs font-bold text-neutral-900">{buttonState.title}</p>
                        <p className="text-[11px] text-neutral-500 mt-0.5">{buttonState.message}</p>
                      </div>
                    </div>
                    <button
                      disabled
                      className="w-full py-3.5 bg-neutral-200 text-neutral-400 font-bold text-sm rounded-xl flex items-center justify-center gap-2.5 cursor-not-allowed"
                    >
                      <Camera size={18} />
                      <span>Absen Masuk (Belum Dibuka)</span>
                    </button>
                  </div>
                ) : buttonState.status === 'window_closed' ? (
                  <div className="p-4 bg-neutral-50 rounded-xl border border-neutral-200 space-y-3">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-full bg-neutral-100 border border-neutral-200 flex items-center justify-center flex-shrink-0 text-neutral-600">
                        <AlertCircle size={16} />
                      </div>
                      <div>
                        <p className="text-xs font-bold text-neutral-900">{buttonState.title}</p>
                        <p className="text-[11px] text-neutral-500 mt-0.5">{buttonState.message}</p>
                      </div>
                    </div>
                    <button
                      disabled
                      className="w-full py-3.5 bg-neutral-200 text-neutral-400 font-bold text-sm rounded-xl flex items-center justify-center gap-2.5 cursor-not-allowed"
                    >
                      <Camera size={18} />
                      <span>Absen Masuk (Jendela Ditutup)</span>
                    </button>
                  </div>
                ) : buttonState.status === 'can_masuk' ? (
                  <button
                    onClick={() => handleOpenTakeModal('masuk')}
                    className="w-full py-4 bg-neutral-900 hover:bg-black text-white font-bold text-sm rounded-xl flex items-center justify-center gap-3 transition-all shadow-sm active:scale-[0.99]"
                  >
                    <Camera size={20} />
                    <span>{buttonState.title || 'Ambil Foto & Absen Masuk'}</span>
                  </button>
                ) : buttonState.status === 'waiting_istirahat' ? (
                  <div className="space-y-3">
                    <div className="p-4 bg-neutral-50 rounded-xl border border-neutral-200 flex items-start gap-3">
                      <div className="w-8 h-8 rounded-full bg-neutral-100 border border-neutral-200 flex items-center justify-center flex-shrink-0 text-neutral-600 mt-0.5">
                        <Clock size={16} />
                      </div>
                      <div className="flex-1">
                        <p className="text-xs font-bold text-neutral-900">{buttonState.title}</p>
                        <p className="text-[11px] text-neutral-500 mt-0.5 leading-relaxed">
                          {buttonState.message}
                        </p>
                      </div>
                    </div>
                    {todayRecords.masuk?.id && (
                      <Link
                        to={`/attendance/${todayRecords.masuk.id}`}
                        className="w-full py-2.5 bg-white hover:bg-neutral-50 text-neutral-700 text-xs font-semibold rounded-xl border border-neutral-200 flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <span>Lihat Detail Absen Masuk</span>
                        <ChevronRight size={14} />
                      </Link>
                    )}
                  </div>
                ) : buttonState.status === 'can_istirahat' ? (
                  <div className="space-y-3">
                    <button
                      onClick={() => handleOpenTakeModal('istirahat')}
                      className="w-full py-3.5 bg-neutral-900 hover:bg-black text-white font-bold text-sm rounded-xl flex items-center justify-center gap-3 transition-all shadow-sm active:scale-[0.99]"
                    >
                      <Camera size={18} />
                      <span>Ambil Foto &amp; Absen Istirahat</span>
                    </button>
                    {todayRecords.masuk?.id && (
                      <Link
                        to={`/attendance/${todayRecords.masuk.id}`}
                        className="w-full py-2.5 bg-white hover:bg-neutral-50 text-neutral-700 text-xs font-semibold rounded-xl border border-neutral-200 flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <span>Lihat Detail Absen Masuk</span>
                        <ChevronRight size={14} />
                      </Link>
                    )}
                  </div>
                ) : buttonState.status === 'waiting_pulang' ? (
                  <div className="space-y-3">
                    <div className="p-4 bg-neutral-50 rounded-xl border border-neutral-200 flex items-start gap-3">
                      <div className="w-8 h-8 rounded-full bg-neutral-100 border border-neutral-200 flex items-center justify-center flex-shrink-0 text-neutral-600 mt-0.5">
                        <Clock size={16} />
                      </div>
                      <div className="flex-1">
                        <p className="text-xs font-bold text-neutral-900">{buttonState.title}</p>
                        <p className="text-[11px] text-neutral-500 mt-0.5 leading-relaxed">
                          {buttonState.message}
                        </p>
                      </div>
                    </div>
                    {todayRecords.masuk?.id && (
                      <Link
                        to={`/attendance/${todayRecords.masuk.id}`}
                        className="w-full py-2.5 bg-white hover:bg-neutral-50 text-neutral-700 text-xs font-semibold rounded-xl border border-neutral-200 flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <span>Lihat Detail Absen Masuk</span>
                        <ChevronRight size={14} />
                      </Link>
                    )}
                  </div>
                ) : buttonState.status === 'can_pulang' ? (
                  <div className="space-y-3">
                    <button
                      onClick={() => handleOpenTakeModal('pulang')}
                      className="w-full py-3.5 bg-neutral-900 hover:bg-black text-white font-bold text-sm rounded-xl flex items-center justify-center gap-3 transition-all shadow-sm active:scale-[0.99]"
                    >
                      <Camera size={18} />
                      <span>Ambil Foto &amp; Absen Pulang</span>
                    </button>
                    {todayRecords.masuk?.id && (
                      <Link
                        to={`/attendance/${todayRecords.masuk.id}`}
                        className="w-full py-2.5 bg-white hover:bg-neutral-50 text-neutral-700 text-xs font-semibold rounded-xl border border-neutral-200 flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <span>Lihat Detail Absen Masuk</span>
                        <ChevronRight size={14} />
                      </Link>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center justify-center gap-3 p-4 bg-neutral-50 rounded-xl border border-neutral-100">
                    <div className="w-10 h-10 rounded-full bg-neutral-900 flex items-center justify-center text-white flex-shrink-0">
                      <Check size={20} strokeWidth={2.8} />
                    </div>
                    <div>
                      <p className="text-sm font-bold text-neutral-900">Presensi Selesai</p>
                      <p className="text-xs text-neutral-500">Semua presensi hari ini sudah tercatat.</p>
                    </div>
                  </div>
                )}
              </div>

              {/* ── Next Attendance Banner ── */}
              {!isLoading && (
                <div className={`mt-4 rounded-xl border px-4 py-3.5 flex items-start gap-3 ${bannerBg}`}>
                  {nextAttendanceBanner}
                </div>
              )}
            </div>
          )}

          {/* ── Menu Layanan (GoPay-inspired Modern Quick Actions Grid) ── */}
          <ServiceMenuGrid
            category={category}
            onPresensiClick={handlePresensiMenuClick}
          />

          {/* B. Recent Attendance Records */}
          {category === 'Security' ? (
            <SecurityShiftHistoryCard sessions={securitySessions} isLoading={isLoading} />
          ) : (
            <div className="bg-white rounded-2xl border border-neutral-200 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-neutral-100 flex items-center justify-between">
                <h3 className="text-sm font-bold text-neutral-900">Riwayat Terbaru</h3>
                <Link
                  to={category === 'CS' ? '/cs/history' : '/security/history'}
                  className="text-xs font-semibold text-neutral-500 hover:text-neutral-900 flex items-center gap-1 transition-colors"
                >
                  Lihat Semua <ChevronRight size={13} />
                </Link>
              </div>

              {isLoading ? (
                <div className="p-8 flex items-center justify-center">
                  <div className="w-6 h-6 border-2 border-neutral-900 border-t-transparent rounded-full animate-spin" />
                </div>
              ) : recentRecords.length === 0 ? (
                <div className="p-8 text-center">
                  <Calendar size={28} className="text-neutral-300 mx-auto mb-2" />
                  <p className="text-xs font-semibold text-neutral-500">Belum ada riwayat presensi</p>
                  <p className="text-[11px] text-neutral-400 mt-0.5">Presensi Anda akan muncul di sini</p>
                </div>
              ) : (
                <>
                  {/* Desktop table */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-neutral-100">
                          <th className="px-5 py-3 text-left font-semibold text-neutral-500 uppercase tracking-wide">Tanggal</th>
                          <th className="px-5 py-3 text-left font-semibold text-neutral-500 uppercase tracking-wide">Tipe</th>
                          <th className="px-5 py-3 text-left font-semibold text-neutral-500 uppercase tracking-wide">Waktu</th>
                          <th className="px-5 py-3 text-left font-semibold text-neutral-500 uppercase tracking-wide">Status</th>
                          <th className="px-5 py-3" />
                        </tr>
                      </thead>
                      <tbody>
                        {recentRecords.map(rec => {
                          const typeLabel = rec.attendance_type === 'masuk' ? 'Absen Masuk' : rec.attendance_type === 'istirahat' ? 'Istirahat' : 'Absen Pulang'
                          const timeStr = rec.recorded_at ? formatJakartaTime(new Date(rec.recorded_at)) : '--:--'
                          const isLate = rec.attendance_status === 'terlambat'
                          return (
                            <tr key={rec.id} className="border-b border-neutral-50 hover:bg-neutral-50/60 transition-colors">
                              <td className="px-5 py-3 font-medium text-neutral-700">{rec.work_date}</td>
                              <td className="px-5 py-3 font-semibold text-neutral-900">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span>{typeLabel}</span>
                                  {rec.shift && (
                                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-neutral-100 text-neutral-700 border border-neutral-200">
                                      {getSecurityShiftDisplayLabel(rec.shift, rec.work_date)}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-5 py-3 font-mono text-neutral-700">{timeStr}</td>
                              <td className="px-5 py-3">
                                <span className={`inline-flex items-center text-[10px] font-semibold px-2 py-0.5 rounded-full ${isLate ? 'bg-neutral-900 text-white' : 'bg-neutral-100 text-neutral-700 border border-neutral-200'
                                  }`}>
                                  {isLate ? 'Terlambat' : 'Tepat Waktu'}
                                </span>
                              </td>
                              <td className="px-5 py-3">
                                <Link to={`/attendance/${rec.id}`} className="text-neutral-400 hover:text-neutral-900 transition-colors">
                                  <ChevronRight size={15} />
                                </Link>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* Mobile cards */}
                  <div className="md:hidden divide-y divide-neutral-100">
                    {recentRecords.map(rec => {
                      const typeLabel = rec.attendance_type === 'masuk' ? 'Absen Masuk' : rec.attendance_type === 'istirahat' ? 'Istirahat' : 'Absen Pulang'
                      const timeStr = rec.recorded_at ? formatJakartaTime(new Date(rec.recorded_at)) : '--:--'
                      const isLate = rec.attendance_status === 'terlambat'
                      return (
                        <Link key={rec.id} to={`/attendance/${rec.id}`} className="p-4 flex items-center justify-between hover:bg-neutral-50 transition-colors">
                          <div className="flex items-center gap-3">
                            <div className="w-8 h-8 rounded-full border border-neutral-200 flex items-center justify-center text-neutral-600 flex-shrink-0">
                              <Clock size={14} />
                            </div>
                            <div>
                              <p className="text-xs font-bold text-neutral-900">{typeLabel}</p>
                              <p className="text-[11px] text-neutral-400 mt-0.5">
                                {rec.work_date} · {timeStr} {rec.shift ? `· ${getSecurityShiftDisplayLabel(rec.shift, rec.work_date)}` : ''}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${isLate ? 'bg-neutral-900 text-white' : 'bg-neutral-100 text-neutral-700 border border-neutral-200'}`}>
                              {isLate ? 'Terlambat' : 'Tepat Waktu'}
                            </span>
                            <ChevronRight size={14} className="text-neutral-400" />
                          </div>
                        </Link>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* ── RIGHT COLUMN (1/3 width on desktop): Schedule + Stats + Weekly chart ── */}
        <div className="space-y-5">
          {category === 'Security' ? (
            <>
              <SecurityScheduleCard
                currentShift={selectedShift}
                workDateStr={todayRecords.masuk?.work_date || today}
                onSelectShift={(shift) => {
                  if (todayRecords.masuk && !todayRecords.pulang) return
                  setSelectedShift(shift)
                }}
                canChangeShift={!todayRecords.masuk || Boolean(todayRecords.pulang)}
              />
              <Security30DayRecapCard recap={securityRecap} />
              <SecurityWeeklyChartCard weekChartData={weekChartData} todayDateStr={today} />
            </>
          ) : (
            <>
              {/* C. Today's Schedule Card */}
              <div className="bg-white rounded-2xl border border-neutral-200 shadow-sm overflow-hidden">
                <div className="px-5 py-4 border-b border-neutral-100 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-neutral-900">Jadwal Hari Ini</h3>
                </div>
                <div className="px-5 py-4 space-y-3">
                  {(() => {
                    const cs = (() => { try { return getCSScheduleSync() } catch { return null } })()
                    return (
                      <>
                        {/* CS Masuk: 3 distinct boundaries */}
                        <div className="flex items-start justify-between">
                          <div className="flex items-center gap-2 text-xs text-neutral-500 pt-0.5">
                            <Sunrise size={14} />
                            <span>Masuk</span>
                          </div>
                          <div className="text-right space-y-0.5">
                            <p className="text-[10px] text-neutral-500">
                              <span className="font-semibold text-neutral-700">Buka</span>{' '}
                              {cs ? cs.masuk.open.replace(':', '.') : '--'} WIB
                            </p>
                            <p className="text-[10px] text-neutral-500">
                              <span className="font-semibold text-neutral-700">Batas</span>{' '}
                              {cs ? cs.masuk.ontime_deadline.replace(':', '.') : '--'} WIB
                            </p>
                            <p className="text-[10px] text-neutral-500">
                              <span className="font-semibold text-neutral-700">Tutup</span>{' '}
                              {cs ? cs.masuk.close.replace(':', '.') : '--'} WIB
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs text-neutral-500">
                            <Clock size={14} />
                            <span>Istirahat</span>
                          </div>
                          <span className="text-xs font-bold text-neutral-900 font-mono">{scheduleDisplay.istirahat}</span>
                        </div>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs text-neutral-500">
                            <Sunset size={14} />
                            <span>Pulang</span>
                          </div>
                          <span className="text-xs font-bold text-neutral-900 font-mono">{scheduleDisplay.pulang}</span>
                        </div>
                      </>
                    )
                  })()}
                </div>
              </div>

              {/* D. Monthly Stats */}
              <CS30DayRecapCard stats={monthStats} />

              {/* E. Weekly Bar Chart */}
              <CSWeeklyChartCard weekChartData={weekChartData} todayDateStr={today} />
            </>
          )}

          {/* F. Location/GPS info pill */}
          <div className="bg-neutral-50 rounded-xl border border-neutral-200 px-4 py-3 flex items-center gap-2.5">
            <MapPin size={14} className="text-neutral-500 flex-shrink-0" />
            <div>
              <p className="text-[11px] font-semibold text-neutral-700">Validasi Lokasi Aktif</p>
              <p className="text-[10px] text-neutral-400">GPS akan diverifikasi saat presensi</p>
            </div>
          </div>
        </div>
      </div>

      {/* Security Shift Selection Modal (Masuk only) */}
      {isShiftPickerOpen && (
        <ShiftSelectionModal
          isOpen={isShiftPickerOpen}
          workDateStr={today}
          currentTime={currentTime}
          currentShift={selectedShift}
          onClose={() => setIsShiftPickerOpen(false)}
          onConfirm={handleConfirmSecurityShift}
        />
      )}

      {/* Attendance Modal */}
      {isTakeModalOpen && (
        <TakeAttendanceModal
          category={category}
          attendanceType={attendanceTypeToTake}
          shift={(todayRecords.masuk?.shift as SecurityShiftOption) || selectedShift || undefined}
          workDate={todayRecords.masuk?.work_date || today}
          checkInRecordId={todayRecords.masuk?.id}
          onClose={() => setIsTakeModalOpen(false)}
          onSuccess={() => {
            setIsTakeModalOpen(false)
            loadAttendanceData()
          }}
        />
      )}
    </>
  )
}
