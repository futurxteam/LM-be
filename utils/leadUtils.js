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
 * Infer a lead's base/platform source (Instagram, Facebook, College, Workshop, Referral, Other).
 */
function inferPlatformSource(lead) {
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
 * Resolve ALL effective Lead Sources dynamically for a lead (returns array of 1 or 2 sources).
 * Supports 3 per-campaign attribution modes configured by Admin:
 * - 'linked_only': Appears ONLY under the linked source (e.g. ['College'])
 * - 'both': Appears under BOTH the linked source AND its original platform (e.g. ['College', 'Instagram'])
 * - 'platform_only' (or enabled === false): Appears ONLY under its original platform (e.g. ['Instagram'])
 */
export function resolveLeadSources(lead, campaignSourceMappings = []) {
  const campaignName = String(lead?.campaignName || '').trim().toLowerCase()
  const basePlatform = inferPlatformSource(lead)

  if (campaignName && Array.isArray(campaignSourceMappings) && campaignSourceMappings.length > 0) {
    const match = campaignSourceMappings.find(
      (m) => m?.campaignName && String(m.campaignName).trim().toLowerCase() === campaignName
    )
    if (match?.source) {
      const mode = match.mode || (match.enabled === false ? 'platform_only' : 'linked_only')
      if (mode === 'both') {
        const list = [match.source]
        if (basePlatform && basePlatform.toLowerCase() !== String(match.source).trim().toLowerCase()) {
          list.push(basePlatform)
        }
        return list
      }
      if (mode === 'linked_only') {
        return [match.source]
      }
      // mode === 'platform_only': ignore any previously stamped mapped source and return original platform
      const explicit = String(lead?.leadSource || '').trim()
      if (
        explicit &&
        !/^manual(\s+entry)?$/i.test(explicit) &&
        explicit.toLowerCase() !== String(match.source).trim().toLowerCase()
      ) {
        return [explicit]
      }
      return [basePlatform]
    }
  }

  const explicit = String(lead?.leadSource || '').trim()
  if (explicit && !/^manual(\s+entry)?$/i.test(explicit)) {
    return [explicit]
  }
  return [basePlatform]
}

/**
 * Resolve primary single display Lead Source for a lead.
 */
export function resolveLeadSource(lead, campaignSourceMappings = []) {
  return resolveLeadSources(lead, campaignSourceMappings)[0] || 'Other'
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
 * Normalize a counselor's shiftSchedule into an array of customizable Active Time Sets.
 * Backward-compatible with legacy normalStart/normalEnd/overtimeStart/overtimeEnd fields.
 */
export function normalizeUserTimeSets(shiftSchedule = {}) {
  const rawList = shiftSchedule?.timeSets
  if (shiftSchedule?.timeSetsConfigured && Array.isArray(rawList)) {
    return rawList.map((ts, idx) => ({
      id: String(ts?.id || `ts_${idx + 1}`),
      label: String(ts?.label || `Timeset ${idx + 1}`).trim() || `Timeset ${idx + 1}`,
      start: String(ts?.start || '09:00').trim(),
      end: String(ts?.end || '17:00').trim(),
      enabled: ts?.enabled !== false,
    }))
  }
  if (Array.isArray(rawList) && rawList.length > 0) {
    return rawList.map((ts, idx) => ({
      id: String(ts?.id || `ts_${idx + 1}`),
      label: String(ts?.label || `Timeset ${idx + 1}`).trim() || `Timeset ${idx + 1}`,
      start: String(ts?.start || '09:00').trim(),
      end: String(ts?.end || '17:00').trim(),
      enabled: ts?.enabled !== false,
    }))
  }

  // Legacy fallback migration
  const fallback = [
    {
      id: 'ts_1',
      label: 'Timeset 1',
      start: String(shiftSchedule?.normalStart || '09:00').trim(),
      end: String(shiftSchedule?.normalEnd || '17:00').trim(),
      enabled: true,
    },
  ]
  if (shiftSchedule?.overtimeEnabled) {
    fallback.push({
      id: 'ts_2',
      label: 'Timeset 2',
      start: String(shiftSchedule?.overtimeStart || '17:00').trim(),
      end: String(shiftSchedule?.overtimeEnd || '20:00').trim(),
      enabled: true,
    })
  }
  return fallback
}

/**
 * Find the first enabled Time Set covering the given Date (in IST).
 * Returns the matched Time Set object or null if outside all enabled Time Sets.
 */
export function findActiveTimeSetForUser(date, shiftSchedule = {}) {
  const { minutesOfDay } = getIstClock(date)
  const timeSets = normalizeUserTimeSets(shiftSchedule)
  for (const ts of timeSets) {
    if (ts.enabled === false) continue
    const startMin = parseTimeToMinutes(ts.start, -1)
    const endMin = parseTimeToMinutes(ts.end, -1)
    if (startMin < 0 || endMin < 0) continue
    if (isWithinTimeWindow(minutesOfDay, startMin, endMin)) {
      return ts
    }
  }
  return null
}

/**
 * Classify a timestamp against a counselor's shiftSchedule Time Sets.
 * Returns the matched Time Set label (e.g. 'Timeset 1', 'Timeset 2') or 'Outside Time Sets'.
 */
export function classifyShiftForUser(date, shiftSchedule = {}) {
  const matched = findActiveTimeSetForUser(date, shiftSchedule)
  return matched ? matched.label : 'Outside Time Sets'
}

