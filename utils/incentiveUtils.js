/**
 * Shared Cumulative Receipt-Based Incentive Calculator
 *
 * Rules:
 * - Strictly `CONVERTED BUSINESS` and `ONBOARDED BUSINESS` leads qualify for incentive
 *   (`QUALIFIED BUSINESS` does not count as eligible until converted & reaching threshold).
 * - Cumulative Threshold Unlock (default ₹10,000):
 *   - `paidBeforePeriod` = sum of receipts before period start
 *   - `paidInPeriod` = sum of receipts inside [start, end]
 *   - `cumulativeAtEnd` = paidBeforePeriod + paidInPeriod
 *   - If Converted/Onboarded & `paidBeforePeriod < threshold && cumulativeAtEnd >= threshold`:
 *     Unlocks during this period -> Eligible amount = `cumulativeAtEnd` (e.g. ₹5k Nov + ₹5k Dec = ₹10k in Dec).
 *   - If Converted/Onboarded & `paidBeforePeriod >= threshold && paidInPeriod > 0`:
 *     Already unlocked earlier -> Eligible amount = `paidInPeriod` (new installment only, no double counting).
 *   - If Converted/Onboarded & `paidBeforePeriod >= threshold && paidInPeriod === 0`:
 *     Already counted in an earlier period -> `0` in this period (`alreadyUnlockedEarlier: true`).
 * - Sales Incentive = `salesCommissionPct` (default 10%) on own eligible amount.
 * - Group Manager Team Incentive = `managerCommissionPct` (default 5%) on team members' eligible amount ONLY
 *   (manager's own personal leads are kept strictly separate under 10% personal incentive).
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
export const ELIGIBLE_INCENTIVE_STATUSES = ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']

/**
 * Resolve date window for Dashboard & Incentive Report.
 * Supports: 'current_month' (default), 'till_date', 'custom', or explicit 'month' (YYYY-MM).
 */
export function resolveIncentiveDateWindow({ period = 'current_month', month = '', fromDate = '', toDate = '' } = {}) {
  const now = new Date()
  const istNow = new Date(now.getTime() + IST_OFFSET_MS)
  const istYear = istNow.getUTCFullYear()
  const istMonth = istNow.getUTCMonth() // 0-indexed
  const istDay = istNow.getUTCDate()

  if (period === 'today') {
    const start = new Date(Date.UTC(istYear, istMonth, istDay, 0, 0, 0, 0) - IST_OFFSET_MS)
    const end = new Date(Date.UTC(istYear, istMonth, istDay, 23, 59, 59, 999) - IST_OFFSET_MS)
    const todayLabel = new Date(Date.UTC(istYear, istMonth, istDay, 12)).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    })
    return {
      period: 'today',
      start,
      end,
      label: `Today (${todayLabel})`,
      daysLeftInMonth: getDaysLeftInIstMonth(istYear, istMonth, istDay),
      monthKey: `${istYear}-${String(istMonth + 1).padStart(2, '0')}`,
    }
  }

  if (period === 'till_date' || period === 'till_now') {
    return {
      period: 'till_date',
      start: null,
      end: null,
      label: 'Till Now',
      daysLeftInMonth: getDaysLeftInIstMonth(istYear, istMonth, istNow.getUTCDate()),
      monthKey: `${istYear}-${String(istMonth + 1).padStart(2, '0')}`,
    }
  }

  if (period === 'custom' && (fromDate || toDate)) {
    const start = fromDate ? new Date(`${fromDate}T00:00:00.000+05:30`) : null
    const end = toDate ? new Date(`${toDate}T23:59:59.999+05:30`) : null
    return {
      period: 'custom',
      start: start && !Number.isNaN(start.getTime()) ? start : null,
      end: end && !Number.isNaN(end.getTime()) ? end : null,
      label: `${fromDate || '...'} to ${toDate || '...'}`,
      daysLeftInMonth: getDaysLeftInIstMonth(istYear, istMonth, istNow.getUTCDate()),
      monthKey: `${istYear}-${String(istMonth + 1).padStart(2, '0')}`,
    }
  }

  // Specific month (YYYY-MM) or Current Month (default)
  let targetYear = istYear
  let targetMonth = istMonth
  if (month && /^\d{4}-\d{2}$/.test(String(month).trim())) {
    const [yStr, mStr] = String(month).trim().split('-')
    const y = Number(yStr)
    const m = Number(mStr) - 1
    if (Number.isFinite(y) && Number.isFinite(m) && m >= 0 && m <= 11) {
      targetYear = y
      targetMonth = m
    }
  }

  const start = new Date(Date.UTC(targetYear, targetMonth, 1, 0, 0, 0, 0) - IST_OFFSET_MS)
  const end = new Date(Date.UTC(targetYear, targetMonth + 1, 0, 23, 59, 59, 999) - IST_OFFSET_MS)
  const monthLabel = new Date(Date.UTC(targetYear, targetMonth, 15)).toLocaleDateString('en-IN', {
    month: 'short',
    year: 'numeric',
  })

  return {
    period: 'current_month',
    start,
    end,
    label: monthLabel,
    daysLeftInMonth: getDaysLeftInIstMonth(istYear, istMonth, istNow.getUTCDate()),
    monthKey: `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}`,
  }
}

function getDaysLeftInIstMonth(year, monthIdx, currentDay) {
  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate()
  return Math.max(0, daysInMonth - currentDay)
}

export function getEffectiveIncentiveConfig(settings) {
  const cfg = settings?.incentiveSettings || {}
  return {
    thresholdAmount: Number.isFinite(Number(cfg.thresholdAmount)) ? Number(cfg.thresholdAmount) : 10000,
    salesCommissionPct: Number.isFinite(Number(cfg.salesCommissionPct)) ? Number(cfg.salesCommissionPct) : 10,
    managerCommissionPct: Number.isFinite(Number(cfg.managerCommissionPct)) ? Number(cfg.managerCommissionPct) : 5,
  }
}

/**
 * Compute how much a lead paid strictly within [start, end] (or all-time if start & end are null),
 * and also return the latest payment date within that period.
 */
export function computeLeadPeriodPaidDetails(lead, start, end) {
  const receipts = Array.isArray(lead?.paymentReceipts) ? lead.paymentReceipts : []

  if (receipts.length > 0) {
    let paidBeforePeriod = 0
    let paidInPeriod = 0
    let latestDate = null
    for (const r of receipts) {
      const amt = Number(r?.amount) || 0
      if (amt <= 0) continue
      const dt = r?.receiptDate ? new Date(r.receiptDate) : r?.createdAt ? new Date(r.createdAt) : null
      const validDt = dt && !Number.isNaN(dt.getTime()) ? dt : null
      if (start || end) {
        if (!validDt) continue
        if (start && validDt < start) {
          paidBeforePeriod += amt
          continue
        }
        if (end && validDt > end) continue
      }
      paidInPeriod += amt
      if (validDt && (!latestDate || validDt > latestDate)) {
        latestDate = validDt
      }
    }
    return {
      paidBeforePeriod,
      paidInPeriod,
      cumulativeAtEnd: paidBeforePeriod + paidInPeriod,
      periodPaid: paidInPeriod,
      lastPaidDate: latestDate,
    }
  }

  // Legacy fallback: lead has paidAmount without itemized receipts
  const totalPaid = Number(lead?.paidAmount) || 0
  if (totalPaid <= 0) {
    return { paidBeforePeriod: 0, paidInPeriod: 0, cumulativeAtEnd: 0, periodPaid: 0, lastPaidDate: null }
  }

  const refDate =
    lead?.milestoneHistory?.convertedAt ||
    lead?.milestoneHistory?.qualifiedAt ||
    lead?.updatedAt ||
    lead?.createdAt
  const dt = refDate ? new Date(refDate) : null
  const validDt = dt && !Number.isNaN(dt.getTime()) ? dt : null
  if (!start && !end) {
    return {
      paidBeforePeriod: 0,
      paidInPeriod: totalPaid,
      cumulativeAtEnd: totalPaid,
      periodPaid: totalPaid,
      lastPaidDate: validDt,
    }
  }
  if (!validDt) {
    return { paidBeforePeriod: 0, paidInPeriod: 0, cumulativeAtEnd: 0, periodPaid: 0, lastPaidDate: null }
  }
  if (start && validDt < start) {
    return {
      paidBeforePeriod: totalPaid,
      paidInPeriod: 0,
      cumulativeAtEnd: totalPaid,
      periodPaid: 0,
      lastPaidDate: null,
    }
  }
  if (end && validDt > end) {
    return { paidBeforePeriod: 0, paidInPeriod: 0, cumulativeAtEnd: 0, periodPaid: 0, lastPaidDate: null }
  }
  return {
    paidBeforePeriod: 0,
    paidInPeriod: totalPaid,
    cumulativeAtEnd: totalPaid,
    periodPaid: totalPaid,
    lastPaidDate: validDt,
  }
}

export function computeLeadPeriodPaid(lead, start, end) {
  return computeLeadPeriodPaidDetails(lead, start, end).periodPaid
}

/**
 * Evaluate a single lead's cumulative Converted/Onboarded incentive eligibility & progress.
 */
export function evaluateLeadIncentive(lead, { start, end, thresholdAmount, salesCommissionPct, managerCommissionPct }) {
  const { paidBeforePeriod, paidInPeriod, cumulativeAtEnd, lastPaidDate } = computeLeadPeriodPaidDetails(lead, start, end)
  const lifetimePaid = Number(lead?.paidAmount) || cumulativeAtEnd || 0
  const courseFees = lead?.courseFees != null ? Number(lead.courseFees) : null
  const agreedAmount = lead?.agreedAmount != null ? Number(lead.agreedAmount) : null
  const discountAmount = Number(lead?.discountAmount) || 0
  const effectiveFee = agreedAmount != null ? agreedAmount : courseFees
  const balanceDue = effectiveFee != null ? Math.max(0, effectiveFee - lifetimePaid) : null

  const receipts = Array.isArray(lead?.paymentReceipts) ? lead.paymentReceipts : []
  let transactions = []
  if (receipts.length > 0) {
    transactions = receipts
      .filter(r => (Number(r?.amount) || 0) > 0)
      .map((r, idx) => {
        const dt = r?.receiptDate ? new Date(r.receiptDate) : r?.createdAt ? new Date(r.createdAt) : null
        const validDt = dt && !Number.isNaN(dt.getTime()) ? dt : null
        let inPeriod = true
        if (start || end) {
          if (!validDt) inPeriod = false
          else if (start && validDt < start) inPeriod = false
          else if (end && validDt > end) inPeriod = false
        }
        return {
          id: r?._id ? String(r._id) : `rcpt-${idx}`,
          amount: Number(r.amount) || 0,
          receiptDate: validDt,
          paymentMode: r?.paymentMode || 'UPI',
          referenceNo: r?.referenceNo || '',
          note: r?.note || '',
          recordedBy: r?.recordedBy?.name || 'System',
          inPeriod,
        }
      })
      .sort((a, b) => {
        const ta = a.receiptDate ? a.receiptDate.getTime() : 0
        const tb = b.receiptDate ? b.receiptDate.getTime() : 0
        return tb - ta
      })
  } else if (lifetimePaid > 0) {
    const refDate =
      lead?.milestoneHistory?.convertedAt ||
      lead?.milestoneHistory?.qualifiedAt ||
      lead?.updatedAt ||
      lead?.createdAt
    const dt = refDate ? new Date(refDate) : null
    const validDt = dt && !Number.isNaN(dt.getTime()) ? dt : null
    transactions = [
      {
        id: 'legacy-paid',
        amount: lifetimePaid,
        receiptDate: validDt,
        paymentMode: 'Recorded Total',
        referenceNo: '',
        note: 'Legacy payment record',
        recordedBy: 'System',
        inPeriod: paidInPeriod > 0,
      },
    ]
  }

  const normalizedStatus = String(lead?.leadStatus || 'NEW LEAD').toUpperCase()
  const isEligibleStage = ELIGIBLE_INCENTIVE_STATUSES.includes(normalizedStatus)

  let isEligible = false
  let eligibleAmount = 0
  let alreadyUnlockedEarlier = false

  if (isEligibleStage && thresholdAmount > 0 && cumulativeAtEnd >= thresholdAmount) {
    if (!start && !end) {
      // Till Now
      isEligible = true
      eligibleAmount = cumulativeAtEnd
    } else if (paidBeforePeriod < thresholdAmount) {
      // Crossed threshold during this period -> full cumulative amount unlocks in this period
      isEligible = true
      eligibleAmount = cumulativeAtEnd
    } else if (paidInPeriod > 0) {
      // Already crossed before this period, new installment paid in this period -> new installment counts
      isEligible = true
      eligibleAmount = paidInPeriod
    } else {
      // Already unlocked in an earlier period and no new payment in this period
      alreadyUnlockedEarlier = true
    }
  }

  const rawProgressPct =
    thresholdAmount > 0 ? Math.min(100, Math.round((cumulativeAtEnd / thresholdAmount) * 100)) : 100
  const progressPct = isEligible || alreadyUnlockedEarlier
    ? 100
    : (!isEligibleStage && rawProgressPct >= 100 ? 99 : rawProgressPct)
  const remainingToUnlock = isEligible || alreadyUnlockedEarlier ? 0 : Math.max(0, thresholdAmount - cumulativeAtEnd)
  const potentialUnlockCommission = Math.round((thresholdAmount * salesCommissionPct) / 100)
  const salesCommission = isEligible ? Math.round((eligibleAmount * salesCommissionPct) / 100) : 0
  const managerCommission = isEligible ? Math.round((eligibleAmount * managerCommissionPct) / 100) : 0

  return {
    leadId: lead._id ? lead._id.toString() : String(lead.id || ''),
    fullName: lead.fullName || 'Student',
    phone: lead.phone || '',
    courseProgram: lead.businessProgramName || lead.courseProgram || '',
    leadStatus: lead.leadStatus || 'NEW LEAD',
    assignedRepId: lead.assignedTo?.repId ? String(lead.assignedTo.repId) : '',
    assignedRepName: lead.assignedTo?.repName || 'Unassigned',
    groupId: lead.groupId ? String(lead.groupId) : '',
    courseFees,
    agreedAmount,
    discountAmount,
    balanceDue,
    lifetimePaid,
    paidBeforePeriod,
    paidInPeriod,
    cumulativeAtEnd,
    eligibleAmount,
    periodPaid: isEligible ? eligibleAmount : paidInPeriod,
    lastPaidDate,
    transactions,
    isEligible,
    alreadyUnlockedEarlier,
    progressPct,
    remainingToUnlock,
    potentialUnlockCommission,
    salesCommission,
    managerCommission,
  }
}

