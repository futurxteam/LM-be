import Lead from '../models/Lead.js'

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

/**
 * Normalize a phone number to its last 10 digits (ignoring country code, spaces, punctuation).
 */
export function normalizePhone(phone) {
  if (!phone) return ''
  const digits = String(phone).replace(/\D/g, '')
  if (!digits) return ''
  return digits.length >= 10 ? digits.slice(-10) : digits
}

/**
 * Find an existing lead matching the given phone number (last 10 digits).
 * Checks both normalizedPhone and legacy raw phone fields.
 */
export async function findDuplicateLeadByPhone(phone, excludeLeadId = null) {
  const norm = normalizePhone(phone)
  if (!norm || norm.length < 7) return null

  const escaped = norm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Build regex that matches the digits even if separated by spaces/dashes in raw phone
  const fuzzyDigits = norm.split('').join('[\\s\\-\\.\\(\\)]*')

  const query = {
    $or: [
      { normalizedPhone: norm },
      { phone: { $regex: `${escaped}$` } },
      { phone: { $regex: `${fuzzyDigits}$` } },
    ],
  }
  if (excludeLeadId) {
    query._id = { $ne: excludeLeadId }
  }

  return Lead.findOne(query)
    .select('_id fullName phone leadStatus assignedTo createdTime leadSource platform campaignName')
    .lean()
}

/**
 * Resolve the effective display Lead Source for a lead, respecting:
 * 1. Explicit lead.leadSource (ignoring legacy 'Manual'/'Manual Entry' values)
 * 2. Admin campaign-to-source mappings
 * 3. Platform inference (Instagram / Facebook / College / Workshop / Referral / Other)
 */
export function resolveLeadSource(lead, campaignSourceMappings = []) {
  const explicit = String(lead?.leadSource || '').trim()
  if (explicit && !/^manual(\s+entry)?$/i.test(explicit)) {
    return explicit
  }

  const campaignName = String(lead?.campaignName || '').trim().toLowerCase()
  if (campaignName && Array.isArray(campaignSourceMappings) && campaignSourceMappings.length > 0) {
    const match = campaignSourceMappings.find(
      (m) => m?.campaignName && String(m.campaignName).trim().toLowerCase() === campaignName
    )
    if (match?.source) return match.source
  }

  const platform = String(lead?.platform || '').trim().toLowerCase()
  if (platform.includes('insta') || platform === 'ig') return 'Instagram'
  if (platform.includes('face') || platform === 'fb' || platform.includes('meta')) return 'Facebook'
  if (platform.includes('college')) return 'College'
  if (platform.includes('workshop')) return 'Workshop'
  if (platform.includes('refer')) return 'Referral'
  if (lead?.referral?.isReferred) return 'Referral'
  if (lead?.collegeName) return 'College'
  return 'Other'
}

/**
 * Parse "HH:mm" string into minutes since midnight [0..1439].
 */
export function parseTimeToMinutes(hhmm, fallbackMinutes = 540) {
  if (!hhmm || typeof hhmm !== 'string') return fallbackMinutes
  const parts = hhmm.trim().split(':')
  const h = Number(parts[0])
  const m = Number(parts[1] || 0)
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return fallbackMinutes
  }
  return h * 60 + m
}

/**
 * Get IST minutes since midnight and day of week (0=Sun..6=Sat) for a Date.
 */
export function getIstClock(date = new Date()) {
  const d = new Date(date)
  const ist = new Date(d.getTime() + IST_OFFSET_MS)
  return {
    dayOfWeek: ist.getUTCDay(),
    hours: ist.getUTCHours(),
    minutes: ist.getUTCMinutes(),
    minutesOfDay: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
    formatted: `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')} IST`,
  }
}

/**
 * Check if minutesOfDay falls inside [startMin, endMin) (supports overnight wraps too).
 */
export function isWithinTimeWindow(minutesOfDay, startMin, endMin) {
  if (startMin === endMin) return false
  if (startMin < endMin) {
    return minutesOfDay >= startMin && minutesOfDay < endMin
  }
  // Overnight window (e.g. 22:00 to 06:00)
  return minutesOfDay >= startMin || minutesOfDay < endMin
}

/**
 * Classify a timestamp against a counselor's shiftSchedule.
 * Returns 'Normal', 'Overtime', or 'Other'.
 */
export function classifyShiftForUser(date, shiftSchedule = {}) {
  const { minutesOfDay } = getIstClock(date)
  const normalStart = parseTimeToMinutes(shiftSchedule?.normalStart, 9 * 60)
  const normalEnd = parseTimeToMinutes(shiftSchedule?.normalEnd, 17 * 60)
  if (isWithinTimeWindow(minutesOfDay, normalStart, normalEnd)) {
    return 'Normal'
  }
  const otStart = parseTimeToMinutes(shiftSchedule?.overtimeStart, 17 * 60)
  const otEnd = parseTimeToMinutes(shiftSchedule?.overtimeEnd, 20 * 60)
  if (isWithinTimeWindow(minutesOfDay, otStart, otEnd)) {
    return 'Overtime'
  }
  return 'Other'
}

