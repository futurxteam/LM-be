import mongoose from 'mongoose'
import Lead from '../models/Lead.js'
import User from '../models/User.js'
import CounselorGroup from '../models/CounselorGroup.js'
import LeadManagementRequest from '../models/LeadManagementRequest.js'
import { deriveHeatTierFromStatus, getOrCreateCrmSettings } from '../models/CrmSettings.js'
import { normalizePhone } from '../utils/leadUtils.js'
import { sanitizePhone } from '../utils/leadParser.js'
import { allocateLead } from '../services/allocationService.js'
import { notifyAppPushEvent } from '../services/pushNotificationService.js'
import { recycleNonConnectLeads } from '../services/nonConnectRecycleService.js'
import { formatIstTime12h, parseIstTime, scheduleNonConnectRecycleCron } from '../services/nonConnectRecycleCron.js'

const VALID_LEAD_STATUSES = [
  'NEW LEAD',
  'NON-CONNECT',
  'NON PROSPECT',
  'HOT',
  'WARM',
  'COLD',
  'LOST',
  'QUALIFIED BUSINESS',
  'CONVERTED BUSINESS',
  'ONBOARDED BUSINESS',
]

function isAdminUser(user) {
  return user?.role === 'admin'
}

function isManagerUser(user) {
  return !isAdminUser(user) && (user?.role === 'manager' || Boolean(user?.isGroupManager))
}

async function getManagerAllowedRepIds(user) {
  if (isAdminUser(user)) return null
  const callerId = String(user?._id || user?.id || '')
  const callerObjId = mongoose.Types.ObjectId.isValid(callerId)
    ? new mongoose.Types.ObjectId(callerId)
    : null
  const groups = await CounselorGroup.find({
    $or: [
      ...(callerObjId ? [{ managerId: callerObjId }] : []),
      { managerId: callerId },
    ],
  }).lean()
  const ids = new Set([callerId])
  groups.forEach(g => {
    ;(g.memberIds || []).forEach(mid => ids.add(String(mid)))
  })
  return Array.from(ids)
}

function leadInManagerScope(lead, allowedRepIds) {
  if (!allowedRepIds) return true
  const repId = lead?.assignedTo?.repId ? String(lead.assignedTo.repId) : ''
  return allowedRepIds.includes(repId)
}

function normalizeNameKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenizeName(norm) {
  return norm.split(' ').filter(t => t.length >= 2)
}

function levenshtein(a, b) {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    const curr = [i]
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = curr
  }
  return prev[n]
}

function namesAreSimilar(normA, normB) {
  if (!normA || !normB) return false
  if (normA === normB) return true
  const compactA = normA.replace(/\s+/g, '')
  const compactB = normB.replace(/\s+/g, '')
  if (compactA.length >= 4 && compactA === compactB) return true
  if (compactA.length >= 4 && compactB.length >= 4 && (compactA.includes(compactB) || compactB.includes(compactA))) {
    return true
  }

  // Fuzzy Levenshtein similarity on full normalized name (catches typos like Fatima/Fathima, Vargese/Varghese)
  const maxLen = Math.max(compactA.length, compactB.length)
  if (maxLen >= 5) {
    const dist = levenshtein(compactA, compactB)
    const similarity = 1 - dist / maxLen
    if (dist <= 2 && similarity >= 0.75) return true
  }

  const tokensA = tokenizeName(normA)
  const tokensB = tokenizeName(normB)
  if (tokensA.length > 0 && tokensB.length > 0) {
    // Same or nearly identical first name (length >= 4, edit distance <= 1)
    const firstA = tokensA[0]
    const firstB = tokensB[0]
    const firstMatches =
      firstA === firstB ||
      (Math.min(firstA.length, firstB.length) >= 4 && levenshtein(firstA, firstB) <= 1)

    if (firstMatches) {
      // One has only a first name (e.g. "Anju" vs "Anju Mathew")
      if (tokensA.length === 1 || tokensB.length === 1) return true
      // Second token shares same initial or is fuzzy-similar (e.g. "Neha T" vs "Neha Thomas", "Arun Kumar" vs "Arun Kumaran")
      const restA = tokensA[1]
      const restB = tokensB[1]
      if (restA[0] === restB[0] && (restA.length === 1 || restB.length === 1 || restA.startsWith(restB) || restB.startsWith(restA))) {
        return true
      }
      if (Math.min(restA.length, restB.length) >= 4 && levenshtein(restA, restB) <= 2) {
        return true
      }
    }

    // 2+ shared tokens in any order
    if (tokensA.length >= 2 && tokensB.length >= 2) {
      const setB = new Set(tokensB)
      const overlap = tokensA.filter(t => setB.has(t)).length
      if (overlap >= 2) return true
    }
  }
  return false
}

function deriveRefundedAmount(l) {
  const direct = Number(l.refundedAmount) || 0
  if (direct > 0) return direct
  // Fallback for leads refunded before refundedAmount field was added
  const fh = Array.isArray(l.financialHistory) ? l.financialHistory : []
  let sum = 0
  for (const entry of fh) {
    if (typeof entry?.note === 'string' && /Status Reversal Refund/i.test(entry.note)) {
      const prev = Number(entry.previousValues?.paidAmount) || 0
      const next = Number(entry.newValues?.paidAmount) || 0
      if (prev > next) sum += prev - next
    }
  }
  return sum
}

function formatLeadSummary(l) {
  return {
    id: l._id.toString(),
    shortId: l._id.toString().slice(-6).toUpperCase(),
    metaLeadId: l.metaLeadId || '',
    fullName: l.fullName || 'Student',
    phone: l.phone || '',
    normalizedPhone: l.normalizedPhone || normalizePhone(l.phone || ''),
    email: l.email || '',
    courseProgram: l.businessProgramName || l.courseProgram || '',
    district: l.district || l.preferredLocation || '',
    source: l.source || l.leadSource || '',
    assignmentStatus: l.assignmentStatus || 'UNASSIGNED',
    assignedTo: l.assignedTo || null,
    leadStatus: l.leadStatus || 'NEW LEAD',
    status: l.status || 'Not Contacted',
    subStatus: l.subStatus || '',
    courseFees: l.courseFees ?? null,
    agreedAmount: l.agreedAmount ?? null,
    paidAmount: Number(l.paidAmount) || 0,
    refundedAmount: deriveRefundedAmount(l),
    isCompleted: Boolean(l.isCompleted),
    isDropped: Boolean(l.isDropped),
    isCycleEnded: Boolean(l.isCycleEnded),
    cycleNumber: l.cycleNumber || 1,
    createdTime: l.createdTime || l.createdAt || null,
  }
}

async function executeDuplicateUpdate(lead, updates = {}, actor = {}, reason = '') {
  const changed = []
  if (updates.fullName !== undefined && String(updates.fullName).trim() && String(updates.fullName).trim() !== lead.fullName) {
    changed.push(`Name: "${lead.fullName}" → "${String(updates.fullName).trim()}"`)
    lead.fullName = String(updates.fullName).trim()
  }
  if (updates.phone !== undefined && String(updates.phone).trim() && String(updates.phone).trim() !== lead.phone) {
    const cleanPhone = sanitizePhone(updates.phone)
    changed.push(`Phone: "${lead.phone}" → "${cleanPhone}"`)
    lead.phone = cleanPhone
    lead.normalizedPhone = normalizePhone(cleanPhone)
  }
  if (updates.email !== undefined && String(updates.email).trim().toLowerCase() !== (lead.email || '')) {
    changed.push(`Email updated`)
    lead.email = String(updates.email).trim().toLowerCase()
  }
  if (updates.courseProgram !== undefined && String(updates.courseProgram).trim() !== (lead.courseProgram || '')) {
    changed.push(`Course: "${lead.courseProgram || '—'}" → "${String(updates.courseProgram).trim()}"`)
    lead.courseProgram = String(updates.courseProgram).trim()
  }
  if (updates.district !== undefined && String(updates.district).trim() !== (lead.district || '')) {
    changed.push(`District updated`)
    lead.district = String(updates.district).trim()
    if (lead.district) lead.preferredLocation = lead.district
  }

  lead.notes = lead.notes || []
  lead.notes.unshift({
    text: `Duplicate Management Update (${changed.join(', ') || 'No field diff'})${reason ? ` • Reason: ${reason}` : ''}`,
    author: actor.name || 'Admin',
    status: lead.status || 'Not Contacted',
    subStatus: lead.subStatus || lead.leadStatus || 'Updated',
    timestamp: new Date(),
  })

  await lead.save()
  return lead
}

async function executeDuplicateDelete(lead) {
  await Lead.deleteOne({ _id: lead._id })
  return { deletedId: lead._id.toString(), fullName: lead.fullName }
}

async function executeForceStatusChange(
  lead,
  {
    requestedStatus,
    assignmentAction = 'keep',
    targetRepId = '',
    paymentHandling = 'none',
    refundAmount = 0,
    reason = '',
  },
  actor = {}
) {
  const prevStatus = lead.leadStatus || 'NEW LEAD'
  const nextStatus = String(requestedStatus || '').toUpperCase().trim()
  if (!VALID_LEAD_STATUSES.includes(nextStatus)) {
    throw new Error(`Invalid target status: ${nextStatus}`)
  }

  const now = new Date()
  const prevPaid = Number(lead.paidAmount) || 0
  let financialNote = ''

  // 1. Handle Payment / Refund if lead has paidAmount > 0
  if (prevPaid > 0 && paymentHandling === 'refunded') {
    const cleanRefund = Math.min(prevPaid, Math.max(0, Number(refundAmount) || prevPaid))
    const newPaid = Math.max(0, prevPaid - cleanRefund)

    // Reconcile paymentReceipts so sum(paymentReceipts) === newPaid
    const oldReceipts = Array.isArray(lead.paymentReceipts) ? lead.paymentReceipts.map(r => (r.toObject ? r.toObject() : r)) : []
    if (newPaid === 0) {
      lead.paymentReceipts = []
    } else if (oldReceipts.length > 0) {
      // Deduct refundAmount starting from most recent receipts backwards
      const sorted = [...oldReceipts].sort(
        (a, b) => new Date(b.receiptDate || b.createdAt || 0).getTime() - new Date(a.receiptDate || a.createdAt || 0).getTime()
      )
      let remainingRefund = cleanRefund
      const adjusted = []
      for (const rcpt of sorted) {
        const amt = Number(rcpt.amount) || 0
        if (remainingRefund <= 0) {
          adjusted.push(rcpt)
        } else if (amt <= remainingRefund) {
          remainingRefund -= amt
        } else {
          adjusted.push({ ...rcpt, amount: amt - remainingRefund, note: `${rcpt.note ? `${rcpt.note} • ` : ''}Partial refund adjusted` })
          remainingRefund = 0
        }
      }
      lead.paymentReceipts = adjusted.reverse()
    }

    lead.paidAmount = newPaid
    lead.refundedAmount = (Number(lead.refundedAmount) || 0) + cleanRefund
    lead.overpaidFlag = lead.agreedAmount != null ? newPaid > Number(lead.agreedAmount) : false

    lead.financialHistory = lead.financialHistory || []
    lead.financialHistory.unshift({
      previousValues: {
        businessProgramName: lead.businessProgramName || '',
        businessProgramVariant: lead.businessProgramVariant || '',
        courseFees: lead.courseFees ?? null,
        agreedAmount: lead.agreedAmount ?? null,
        discountAmount: lead.discountAmount || 0,
        paidAmount: prevPaid,
      },
      newValues: {
        businessProgramName: lead.businessProgramName || '',
        businessProgramVariant: lead.businessProgramVariant || '',
        courseFees: lead.courseFees ?? null,
        agreedAmount: lead.agreedAmount ?? null,
        discountAmount: lead.discountAmount || 0,
        paidAmount: newPaid,
      },
      leadStatus: nextStatus,
      note: `Status Reversal Refund: ₹${cleanRefund.toLocaleString('en-IN')} returned (Net Paid: ₹${newPaid.toLocaleString('en-IN')})${reason ? ` • ${reason}` : ''}`,
      changedBy: {
        userId: String(actor.userId || ''),
        name: actor.name || 'Admin',
        role: actor.role || 'admin',
      },
      changedAt: now,
    })
    financialNote = `Payment Refunded: ₹${cleanRefund.toLocaleString('en-IN')} (Net Paid: ₹${newPaid.toLocaleString('en-IN')})`
  } else if (prevPaid > 0 && paymentHandling === 'kept') {
    lead.financialHistory = lead.financialHistory || []
    lead.financialHistory.unshift({
      previousValues: {
        businessProgramName: lead.businessProgramName || '',
        businessProgramVariant: lead.businessProgramVariant || '',
        courseFees: lead.courseFees ?? null,
        agreedAmount: lead.agreedAmount ?? null,
        discountAmount: lead.discountAmount || 0,
        paidAmount: prevPaid,
      },
      newValues: {
        businessProgramName: lead.businessProgramName || '',
        businessProgramVariant: lead.businessProgramVariant || '',
        courseFees: lead.courseFees ?? null,
        agreedAmount: lead.agreedAmount ?? null,
        discountAmount: lead.discountAmount || 0,
        paidAmount: prevPaid,
      },
      leadStatus: nextStatus,
      note: `Status Reversal — Amount Kept/Retained: ₹${prevPaid.toLocaleString('en-IN')}${reason ? ` • ${reason}` : ''}`,
      changedBy: {
        userId: String(actor.userId || ''),
        name: actor.name || 'Admin',
        role: actor.role || 'admin',
      },
      changedAt: now,
    })
    financialNote = `Amount Kept/Retained: ₹${prevPaid.toLocaleString('en-IN')}`
  }

  // 2. Apply Force Status & Lifecycle Flags
  lead.leadStatus = nextStatus
  lead.heatTier = deriveHeatTierFromStatus(nextStatus)
  lead.selectedCategory = nextStatus.toLowerCase().replace(/[^a-z0-9]+/g, '_')
  lead.selectedCategoryLabel = nextStatus
  lead.milestoneHistory = lead.milestoneHistory || {}

  if (nextStatus === 'NEW LEAD') {
    lead.status = 'Not Contacted'
    lead.subStatus = 'Assigned - Pending First Call'
    lead.isDropped = false
    lead.isCompleted = false
    lead.isCycleEnded = false
    lead.cycleEndReason = null
    lead.canRecycle = false
  } else if (nextStatus === 'NON-CONNECT') {
    lead.status = 'Not Contacted'
    lead.subStatus = 'NON-CONNECT'
    lead.isDropped = false
    lead.isCompleted = false
    lead.isCycleEnded = false
    lead.cycleEndReason = null
    lead.canRecycle = false
  } else if (nextStatus === 'LOST') {
    lead.status = 'Contacted'
    lead.subStatus = 'LOST'
    lead.isDropped = true
    lead.isCompleted = false
    lead.isCycleEnded = true
    lead.cycleEndReason = 'LOST'
    lead.canRecycle = true
    lead.lostReason = reason || 'Force-marked Lost via Lead Management'
  } else if (nextStatus === 'NON PROSPECT') {
    lead.status = 'Contacted'
    lead.subStatus = 'NON PROSPECT'
    lead.isDropped = true
    lead.isCompleted = false
    lead.isCycleEnded = true
    lead.cycleEndReason = 'NON_PROSPECT'
    lead.canRecycle = false
  } else if (nextStatus === 'CONVERTED BUSINESS') {
    lead.status = 'Contacted'
    lead.subStatus = 'CONVERTED BUSINESS'
    lead.isDropped = false
    lead.isCompleted = true
    lead.isCycleEnded = true
    lead.cycleEndReason = 'CONVERTED'
    lead.canRecycle = false
    if (!lead.milestoneHistory.convertedAt) lead.milestoneHistory.convertedAt = now
  } else if (nextStatus === 'ONBOARDED BUSINESS') {
    lead.status = 'Contacted'
    lead.subStatus = 'Student Enrolled (Completed)'
    lead.isDropped = false
    lead.isCompleted = true
    lead.isCycleEnded = true
    lead.cycleEndReason = 'ONBOARDED'
    lead.canRecycle = false
    if (!lead.milestoneHistory.convertedAt) lead.milestoneHistory.convertedAt = now
    if (!lead.milestoneHistory.onboardedAt) lead.milestoneHistory.onboardedAt = now
  } else {
    // HOT, WARM, COLD, QUALIFIED BUSINESS (active working stages)
    lead.status = 'Contacted'
    lead.subStatus = nextStatus
    lead.isDropped = false
    lead.isCompleted = false
    lead.isCycleEnded = false
    lead.cycleEndReason = null
    lead.canRecycle = false
    if (nextStatus === 'QUALIFIED BUSINESS' && !lead.milestoneHistory.qualifiedAt) {
      lead.milestoneHistory.qualifiedAt = now
    }
  }
  lead.nonConnectEnteredAt = nextStatus === 'NON-CONNECT' ? lead.nonConnectEnteredAt || now : null

  // 3. Apply Routing / Assignment Action
  const prevRepId = lead.assignedTo?.repId || null
  const prevRepName = lead.assignedTo?.repName || 'Unassigned'
  let routingSummary = 'Kept current counselor'

  if (assignmentAction === 'pool') {
    lead.assignmentStatus = 'UNASSIGNED'
    lead.assignedTo = { repId: null, repName: '', repRole: '', assignedAt: null }
    lead.groupId = null
    routingSummary = 'Returned to System Pool (Unassigned)'
    lead.ownershipHistory = lead.ownershipHistory || []
    lead.ownershipHistory.push({
      fromRepId: prevRepId,
      fromRepName: prevRepName,
      toRepId: null,
      toRepName: 'System Pool',
      reason: `Lead Management Status Change (${prevStatus} → ${nextStatus})${reason ? `: ${reason}` : ''}`,
      changedBy: { userId: String(actor.userId || ''), name: actor.name || 'Admin', role: actor.role || 'admin' },
      timestamp: now,
    })
  } else if (assignmentAction === 'specific' && targetRepId) {
    const targetUser = await User.findById(targetRepId).lean()
    if (!targetUser) throw new Error('Selected target counselor not found')
    lead.assignmentStatus = 'ASSIGNED'
    lead.assignedTo = {
      repId: targetUser._id,
      repName: targetUser.name,
      repRole: targetUser.title || targetUser.role || 'Admissions Counselor',
      assignedAt: now,
    }
    lead.groupId = targetUser.groupId || null
    routingSummary = `Assigned to ${targetUser.name}`
    lead.ownershipHistory = lead.ownershipHistory || []
    lead.ownershipHistory.push({
      fromRepId: prevRepId,
      fromRepName: prevRepName,
      toRepId: targetUser._id,
      toRepName: targetUser.name,
      reason: `Lead Management Status Change (${prevStatus} → ${nextStatus})${reason ? `: ${reason}` : ''}`,
      changedBy: { userId: String(actor.userId || ''), name: actor.name || 'Admin', role: actor.role || 'admin' },
      timestamp: now,
    })
  } else if (assignmentAction === 'round-robin') {
    const alloc = await allocateLead(null, { bypassMetaFormGate: true })
    if (alloc?.assignedTo?.repId) {
      lead.assignmentStatus = 'ASSIGNED'
      lead.assignedTo = alloc.assignedTo
      lead.groupId = alloc.groupId || null
      routingSummary = `Assigned via Round-Robin to ${alloc.assignedTo.repName}`
      lead.ownershipHistory = lead.ownershipHistory || []
      lead.ownershipHistory.push({
        fromRepId: prevRepId,
        fromRepName: prevRepName,
        toRepId: alloc.assignedTo.repId,
        toRepName: alloc.assignedTo.repName,
        reason: `Lead Management Round-Robin (${prevStatus} → ${nextStatus})${reason ? `: ${reason}` : ''}`,
        changedBy: { userId: String(actor.userId || ''), name: actor.name || 'Admin', role: actor.role || 'admin' },
        timestamp: now,
      })
    } else {
      lead.assignmentStatus = 'UNASSIGNED'
      lead.assignedTo = { repId: null, repName: '', repRole: '', assignedAt: null }
      lead.groupId = null
      routingSummary = 'No eligible round-robin counselor available → Returned to Pool'
    }
  }

  // 4. Append Audit Step & Note
  const auditParts = [
    `Force Status Change: ${prevStatus} → ${nextStatus}`,
    `Routing: ${routingSummary}`,
    financialNote || null,
    reason ? `Reason: ${reason}` : null,
  ].filter(Boolean)
  const auditText = auditParts.join(' • ')

  lead.steps = lead.steps || []
  lead.steps.push({
    stepNumber: lead.steps.length + 1,
    cycleNumber: lead.cycleNumber || 1,
    previousStatus: prevStatus,
    newStatus: nextStatus,
    selectedCategory: lead.selectedCategory,
    selectedCategoryLabel: lead.selectedCategoryLabel,
    heatTier: lead.heatTier,
    note: auditText,
    updatedBy: {
      userId: String(actor.userId || ''),
      name: actor.name || 'Admin',
      role: actor.role || 'admin',
    },
    timestamp: now,
  })

  lead.notes = lead.notes || []
  lead.notes.unshift({
    text: auditText,
    author: actor.name || 'Admin',
    status: lead.status,
    subStatus: lead.subStatus,
    timestamp: now,
  })

  await lead.save()
  return { lead, routingSummary, financialNote }
}

// -------------------------------------------------------------
// GET /api/lead-management/duplicates?mode=phone|name&search=...
// -------------------------------------------------------------
export const getDuplicateLeads = async (req, res) => {
  try {
    const { mode = 'phone', search = '' } = req.query || {}
    const allowedRepIds = await getManagerAllowedRepIds(req.user)

    const allLeads = await Lead.find({})
      .select(
        'fullName phone normalizedPhone email metaLeadId courseProgram businessProgramName district preferredLocation source leadSource assignmentStatus assignedTo leadStatus status subStatus courseFees agreedAmount paidAmount refundedAmount financialHistory isCompleted isDropped isCycleEnded cycleNumber createdTime createdAt'
      )
      .sort({ createdTime: -1, createdAt: -1 })
      .lean()

    const q = String(search || '').trim().toLowerCase()
    let groups = []

    if (mode === 'name') {
      const enriched = allLeads
        .map(l => ({ lead: l, normName: normalizeNameKey(l.fullName) }))
        .filter(x => x.normName.length >= 3)

      // Union-find / clustering by exact or similar normalized names
      const visited = new Set()
      for (let i = 0; i < enriched.length; i++) {
        if (visited.has(i)) continue
        const cluster = [enriched[i]]
        visited.add(i)
        for (let j = i + 1; j < enriched.length; j++) {
          if (visited.has(j)) continue
          if (namesAreSimilar(enriched[i].normName, enriched[j].normName)) {
            cluster.push(enriched[j])
            visited.add(j)
          }
        }
        if (cluster.length >= 2) {
          const leadsInGroup = cluster.map(c => c.lead)
          if (allowedRepIds && !leadsInGroup.some(l => leadInManagerScope(l, allowedRepIds))) continue
          groups.push({
            key: enriched[i].normName,
            label: leadsInGroup[0].fullName,
            count: leadsInGroup.length,
            leads: leadsInGroup.map(formatLeadSummary),
          })
        }
      }
    } else {
      // Default: Same Phone Number (last 10 digits)
      const phoneMap = new Map()
      for (const l of allLeads) {
        const key = l.normalizedPhone || normalizePhone(l.phone || '')
        if (!key || key.length < 7) continue
        if (!phoneMap.has(key)) phoneMap.set(key, [])
        phoneMap.get(key).push(l)
      }
      for (const [key, list] of phoneMap.entries()) {
        if (list.length < 2) continue
        if (allowedRepIds && !list.some(l => leadInManagerScope(l, allowedRepIds))) continue
        groups.push({
          key,
          label: list[0].phone || key,
          count: list.length,
          leads: list.map(formatLeadSummary),
        })
      }
    }

    if (q) {
      groups = groups.filter(
        g =>
          g.label.toLowerCase().includes(q) ||
          g.key.toLowerCase().includes(q) ||
          g.leads.some(
            l =>
              l.fullName.toLowerCase().includes(q) ||
              l.phone.toLowerCase().includes(q) ||
              l.shortId.toLowerCase().includes(q) ||
              (l.assignedTo?.repName || '').toLowerCase().includes(q)
          )
      )
    }

    groups.sort((a, b) => b.count - a.count)

    res.status(200).json({
      success: true,
      mode,
      totalGroups: groups.length,
      totalDuplicateLeads: groups.reduce((s, g) => s + g.count, 0),
      groups: groups.slice(0, 100),
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/lead-management/search?q=...
// Search by Lead ID (_id, short 6-char ID, metaLeadId), Name, or Phone
// -------------------------------------------------------------
export const searchLeadsForManagement = async (req, res) => {
  try {
    const q = String(req.query?.q || '').trim()
    if (!q) {
      return res.status(200).json({ success: true, total: 0, leads: [] })
    }
    const limit = Math.min(60, Math.max(5, Number(req.query?.limit) || 30))
    const allowedRepIds = await getManagerAllowedRepIds(req.user)

    const andConds = []
    if (allowedRepIds) {
      const objIds = allowedRepIds
        .filter(id => mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id))
      andConds.push({
        $or: [{ 'assignedTo.repId': { $in: objIds } }, { 'assignedTo.repId': { $in: allowedRepIds } }],
      })
    }

    if (q) {
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const rx = new RegExp(escaped, 'i')
      const digits = q.replace(/\D/g, '')
      const searchOr = [
        { fullName: rx },
        { phone: rx },
        { email: rx },
        { metaLeadId: rx },
      ]
      if (digits.length >= 4) {
        searchOr.push({ normalizedPhone: new RegExp(digits.slice(-10), 'i') })
      }
      if (mongoose.Types.ObjectId.isValid(q)) {
        searchOr.push({ _id: new mongoose.Types.ObjectId(q) })
      }
      // Support short 6-char hex ID suffix (e.g. #5C00F0 or 5c00f0)
      const hexClean = q.replace(/^#/, '')
      if (/^[0-9a-fA-F]{4,24}$/.test(hexClean)) {
        searchOr.push({
          $expr: {
            $regexMatch: {
              input: { $toString: '$_id' },
              regex: `${hexClean}$`,
              options: 'i',
            },
          },
        })
      }
      andConds.push({ $or: searchOr })
    }

    const filter = andConds.length === 0 ? {} : andConds.length === 1 ? andConds[0] : { $and: andConds }
    const leads = await Lead.find(filter)
      .select(
        'fullName phone normalizedPhone email metaLeadId courseProgram businessProgramName district preferredLocation source leadSource assignmentStatus assignedTo leadStatus status subStatus courseFees agreedAmount paidAmount refundedAmount financialHistory isCompleted isDropped isCycleEnded cycleNumber createdTime createdAt'
      )
      .sort({ updatedAt: -1, createdTime: -1 })
      .limit(limit)
      .lean()

    res.status(200).json({
      success: true,
      total: leads.length,
      leads: leads.map(formatLeadSummary),
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/lead-management/duplicate-action
// Admin: executes update/delete immediately
// Manager: creates PENDING LeadManagementRequest for Admin approval
// -------------------------------------------------------------
export const handleDuplicateAction = async (req, res) => {
  try {
    const { action, leadId, updates = {}, reason = '' } = req.body || {}
    if (!['update', 'delete'].includes(action)) {
      return res.status(400).json({ success: false, message: 'Invalid action (must be update or delete)' })
    }
    if (!leadId || !mongoose.Types.ObjectId.isValid(leadId)) {
      return res.status(400).json({ success: false, message: 'Valid leadId is required' })
    }

    const lead = await Lead.findById(leadId)
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' })

    const allowedRepIds = await getManagerAllowedRepIds(req.user)
    if (!leadInManagerScope(lead, allowedRepIds)) {
      return res.status(403).json({ success: false, message: 'You can only request actions on leads in your team scope' })
    }

    const actor = {
      userId: String(req.user?._id || req.user?.id || ''),
      name: req.user?.name || 'Admin',
      role: req.user?.role || 'admin',
    }

    if (isAdminUser(req.user)) {
      if (action === 'delete') {
        await executeDuplicateDelete(lead)
        return res.status(200).json({
          success: true,
          executed: true,
          message: `Duplicate lead "${lead.fullName}" removed successfully.`,
        })
      }
      const updated = await executeDuplicateUpdate(lead, updates, actor, reason)
      return res.status(200).json({
        success: true,
        executed: true,
        message: `Lead "${updated.fullName}" updated successfully.`,
        lead: formatLeadSummary(updated),
      })
    }

    // Manager -> Create Admin Approval Request
    if (!String(reason || '').trim()) {
      return res.status(400).json({ success: false, message: 'Please provide a reason for Admin approval.' })
    }

    const reqDoc = await LeadManagementRequest.create({
      requestType: action === 'delete' ? 'DUPLICATE_DELETE' : 'DUPLICATE_UPDATE',
      leadId: lead._id,
      leadName: lead.fullName,
      leadPhone: lead.phone,
      currentStatus: lead.leadStatus || 'NEW LEAD',
      currentAssignee: lead.assignedTo?.repName || 'Unassigned',
      proposedUpdates: action === 'update' ? updates : null,
      reason: String(reason).trim(),
      requestedBy: { userId: actor.userId, name: actor.name, role: 'manager' },
      status: 'PENDING',
    })

    notifyAppPushEvent(
      'leadMgmtRequested',
      { leadName: lead.fullName },
      {
        notifyAdmins: true,
        title: `Duplicate ${action === 'delete' ? 'Removal' : 'Edit'} Request`,
        body: `${actor.name} requested ${action} on ${lead.fullName} (${lead.phone}).`,
        route: '/lead-management',
      }
    ).catch(() => {})

    return res.status(201).json({
      success: true,
      executed: false,
      request: reqDoc,
      message: `${action === 'delete' ? 'Duplicate removal' : 'Duplicate edit'} request submitted for Admin approval.`,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/lead-management/status-change
// Admin: executes force status change + routing + payment handling immediately
// Manager: creates PENDING LeadManagementRequest for Admin approval
// -------------------------------------------------------------
export const handleForceStatusChange = async (req, res) => {
  try {
    const {
      leadId,
      requestedStatus,
      assignmentAction = 'keep',
      targetRepId = '',
      paymentHandling = 'none',
      refundAmount = 0,
      reason = '',
    } = req.body || {}

    if (!leadId || !mongoose.Types.ObjectId.isValid(leadId)) {
      return res.status(400).json({ success: false, message: 'Valid leadId is required' })
    }
    const cleanStatus = String(requestedStatus || '').toUpperCase().trim()
    if (!VALID_LEAD_STATUSES.includes(cleanStatus)) {
      return res.status(400).json({ success: false, message: 'Please select a valid target status.' })
    }
    if (!['keep', 'pool', 'specific', 'round-robin'].includes(assignmentAction)) {
      return res.status(400).json({ success: false, message: 'Please choose a valid assignment / routing action.' })
    }
    if (assignmentAction === 'specific' && (!targetRepId || !mongoose.Types.ObjectId.isValid(targetRepId))) {
      return res.status(400).json({ success: false, message: 'Please select a target sales advisor.' })
    }
    if (!String(reason || '').trim()) {
      return res.status(400).json({ success: false, message: 'Please provide a reason for this status change.' })
    }

    const lead = await Lead.findById(leadId)
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' })

    const allowedRepIds = await getManagerAllowedRepIds(req.user)
    if (!leadInManagerScope(lead, allowedRepIds)) {
      return res.status(403).json({ success: false, message: 'You can only request status changes for leads in your team scope.' })
    }

    const paid = Number(lead.paidAmount) || 0
    const requiresPaymentDecision = paid > 0 && !['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'].includes(cleanStatus)
    if (requiresPaymentDecision && !['kept', 'refunded'].includes(paymentHandling)) {
      return res.status(400).json({
        success: false,
        message: 'This lead has a recorded payment. Please specify whether the paid amount is Kept or Refunded/Returned.',
      })
    }

    const effectiveAssignmentAction = ['LOST', 'NON PROSPECT'].includes(cleanStatus) ? 'keep' : assignmentAction

    let targetRepName = ''
    if (effectiveAssignmentAction === 'specific' && targetRepId) {
      const targetUser = await User.findById(targetRepId).select('name').lean()
      if (!targetUser) return res.status(404).json({ success: false, message: 'Selected sales advisor not found.' })
      targetRepName = targetUser.name
    }

    const actor = {
      userId: String(req.user?._id || req.user?.id || ''),
      name: req.user?.name || 'Admin',
      role: req.user?.role || 'admin',
    }

    if (isAdminUser(req.user)) {
      const result = await executeForceStatusChange(
        lead,
        {
          requestedStatus: cleanStatus,
          assignmentAction: effectiveAssignmentAction,
          targetRepId: effectiveAssignmentAction === 'specific' ? targetRepId : '',
          paymentHandling: requiresPaymentDecision ? paymentHandling : 'none',
          refundAmount: requiresPaymentDecision && paymentHandling === 'refunded' ? Number(refundAmount) || paid : 0,
          reason: String(reason).trim(),
        },
        actor
      )
      return res.status(200).json({
        success: true,
        executed: true,
        message: `Lead "${lead.fullName}" updated to ${cleanStatus} (${result.routingSummary}).`,
        lead: formatLeadSummary(result.lead),
      })
    }

    // Manager -> Create PENDING Approval Request
    const reqDoc = await LeadManagementRequest.create({
      requestType: 'STATUS_CHANGE',
      leadId: lead._id,
      leadName: lead.fullName,
      leadPhone: lead.phone,
      currentStatus: lead.leadStatus || 'NEW LEAD',
      currentAssignee: lead.assignedTo?.repName || 'Unassigned',
      requestedStatus: cleanStatus,
      assignmentAction: effectiveAssignmentAction,
      targetRepId: effectiveAssignmentAction === 'specific' ? String(targetRepId) : '',
      targetRepName,
      originalPaidAmount: paid,
      paymentHandling: requiresPaymentDecision ? paymentHandling : 'none',
      refundAmount: requiresPaymentDecision && paymentHandling === 'refunded' ? Math.min(paid, Math.max(0, Number(refundAmount) || paid)) : 0,
      reason: String(reason).trim(),
      requestedBy: { userId: actor.userId, name: actor.name, role: 'manager' },
      status: 'PENDING',
    })

    notifyAppPushEvent(
      'leadMgmtRequested',
      { leadName: lead.fullName },
      {
        notifyAdmins: true,
        title: 'Status Change Approval Request',
        body: `${actor.name} requested ${lead.fullName}: ${lead.leadStatus} → ${cleanStatus}.`,
        route: '/lead-management',
      }
    ).catch(() => {})

    return res.status(201).json({
      success: true,
      executed: false,
      request: reqDoc,
      message: `Status change request (${lead.leadStatus} → ${cleanStatus}) submitted for Admin approval.`,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/lead-management/requests
// -------------------------------------------------------------
export const getLeadManagementRequests = async (req, res) => {
  try {
    const { status = 'All', requestType = 'All' } = req.query || {}
    const filter = {}
    if (status && status !== 'All') filter.status = status
    if (requestType && requestType !== 'All') filter.requestType = requestType

    if (isManagerUser(req.user)) {
      filter['requestedBy.userId'] = String(req.user?._id || req.user?.id || '')
    }

    const [requests, pendingCount] = await Promise.all([
      LeadManagementRequest.find(filter).sort({ createdAt: -1 }).limit(150).lean(),
      LeadManagementRequest.countDocuments({
        ...(isManagerUser(req.user) ? { 'requestedBy.userId': String(req.user?._id || req.user?.id || '') } : {}),
        status: 'PENDING',
      }),
    ])

    res.status(200).json({
      success: true,
      pendingCount,
      requests,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/lead-management/requests/pending-count
// -------------------------------------------------------------
export const getPendingLeadManagementCount = async (req, res) => {
  try {
    const filter = { status: 'PENDING' }
    if (isManagerUser(req.user)) {
      filter['requestedBy.userId'] = String(req.user?._id || req.user?.id || '')
    }
    const pendingCount = await LeadManagementRequest.countDocuments(filter)
    res.status(200).json({ success: true, pendingCount })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/lead-management/requests/:id/review (Admin Only)
// -------------------------------------------------------------
export const reviewLeadManagementRequest = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: 'Admin privileges required to review requests.' })
    }
    const { id } = req.params
    const { decision, reviewNote = '' } = req.body || {}
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ success: false, message: 'Decision must be approve or reject.' })
    }

    const reqDoc = await LeadManagementRequest.findById(id)
    if (!reqDoc) return res.status(404).json({ success: false, message: 'Request not found.' })
    if (reqDoc.status !== 'PENDING') {
      return res.status(400).json({ success: false, message: `Request is already ${reqDoc.status}.` })
    }

    const actor = {
      userId: String(req.user?._id || req.user?.id || ''),
      name: req.user?.name || 'Admin',
      role: 'admin',
    }

    if (decision === 'reject') {
      reqDoc.status = 'REJECTED'
      reqDoc.reviewNote = String(reviewNote || '').trim()
      reqDoc.reviewedBy = { userId: actor.userId, name: actor.name, reviewedAt: new Date() }
      await reqDoc.save()
      if (reqDoc.requestedBy?.userId) {
        notifyAppPushEvent(
          'leadMgmtReviewed',
          { leadName: reqDoc.leadName },
          {
            targetUserIds: [reqDoc.requestedBy.userId],
            title: 'Lead Management Request Rejected',
            body: `Your request for ${reqDoc.leadName} was rejected by ${actor.name}.`,
            route: '/lead-management',
          }
        ).catch(() => {})
      }
      return res.status(200).json({ success: true, message: 'Request rejected.', request: reqDoc })
    }

    // Approve -> Execute the requested action
    if (reqDoc.requestType === 'USER_PAUSE' || reqDoc.requestType === 'USER_RESUME') {
      const targetUser = await User.findById(reqDoc.targetUserId)
      if (!targetUser) {
        reqDoc.status = 'REJECTED'
        reqDoc.reviewNote = 'Counselor account no longer exists.'
        reqDoc.reviewedBy = { userId: actor.userId, name: actor.name, reviewedAt: new Date() }
        await reqDoc.save()
        return res.status(404).json({ success: false, message: 'Counselor account no longer exists.' })
      }
      if (reqDoc.requestType === 'USER_PAUSE') {
        targetUser.isPaused = !reqDoc.pauseStartDate || new Date(reqDoc.pauseStartDate) <= new Date()
        targetUser.pauseStartDate = reqDoc.pauseStartDate || null
        targetUser.pauseEndDate = reqDoc.pauseEndDate || null
        targetUser.pauseReason = reqDoc.reason || `Paused by Admin (requested by ${reqDoc.requestedBy?.name || 'Manager'})`
      } else {
        targetUser.isPaused = false
        targetUser.pauseStartDate = null
        targetUser.pauseEndDate = null
        targetUser.pauseReason = ''
      }
      await targetUser.save()

      reqDoc.status = 'APPROVED'
      reqDoc.reviewNote = String(reviewNote || '').trim()
      reqDoc.reviewedBy = { userId: actor.userId, name: actor.name, reviewedAt: new Date() }
      await reqDoc.save()

      if (reqDoc.requestedBy?.userId) {
        notifyAppPushEvent(
          'leadMgmtReviewed',
          { leadName: reqDoc.targetUserName },
          {
            targetUserIds: [reqDoc.requestedBy.userId],
            title: `Counselor ${reqDoc.requestType === 'USER_PAUSE' ? 'Pause' : 'Resume'} Approved`,
            body: `${actor.name} approved your request to ${reqDoc.requestType === 'USER_PAUSE' ? 'pause' : 'resume'} ${reqDoc.targetUserName}.`,
            route: '/team-management',
          }
        ).catch(() => {})
      }

      return res.status(200).json({
        success: true,
        message: `${reqDoc.targetUserName} ${reqDoc.requestType === 'USER_PAUSE' ? 'paused' : 'resumed'} successfully.`,
        request: reqDoc,
      })
    }

    const lead = await Lead.findById(reqDoc.leadId)
    if (!lead) {
      reqDoc.status = 'REJECTED'
      reqDoc.reviewNote = 'Lead no longer exists in database.'
      reqDoc.reviewedBy = { userId: actor.userId, name: actor.name, reviewedAt: new Date() }
      await reqDoc.save()
      return res.status(404).json({ success: false, message: 'Lead no longer exists; request marked rejected.' })
    }

    const combinedReason = `Approved request by ${reqDoc.requestedBy?.name || 'Manager'}: ${reqDoc.reason}${reviewNote ? ` • Admin note: ${reviewNote}` : ''}`

    if (reqDoc.requestType === 'DUPLICATE_DELETE') {
      await executeDuplicateDelete(lead)
    } else if (reqDoc.requestType === 'DUPLICATE_UPDATE') {
      await executeDuplicateUpdate(lead, reqDoc.proposedUpdates || {}, actor, combinedReason)
    } else if (reqDoc.requestType === 'STATUS_CHANGE') {
      await executeForceStatusChange(
        lead,
        {
          requestedStatus: reqDoc.requestedStatus,
          assignmentAction: reqDoc.assignmentAction || 'keep',
          targetRepId: reqDoc.targetRepId || '',
          paymentHandling: reqDoc.paymentHandling || 'none',
          refundAmount: reqDoc.refundAmount || 0,
          reason: combinedReason,
        },
        actor
      )
    }

    reqDoc.status = 'APPROVED'
    reqDoc.reviewNote = String(reviewNote || '').trim()
    reqDoc.reviewedBy = { userId: actor.userId, name: actor.name, reviewedAt: new Date() }
    await reqDoc.save()

    if (reqDoc.requestedBy?.userId) {
      notifyAppPushEvent(
        'leadMgmtReviewed',
        { leadName: reqDoc.leadName },
        {
          targetUserIds: [reqDoc.requestedBy.userId],
          title: 'Lead Management Request Approved',
          body: `Your request for ${reqDoc.leadName} was approved and applied by ${actor.name}.`,
          route: '/lead-management',
        }
      ).catch(() => {})
    }

    return res.status(200).json({
      success: true,
      message: 'Request approved and applied successfully.',
      request: reqDoc,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/lead-management/user-pause-request
// Manager requests Admin approval to Pause or Resume a team counselor
// -------------------------------------------------------------
export const handleUserPauseRequest = async (req, res) => {
  try {
    const { targetUserId, action = 'pause', pauseStartDate = null, pauseEndDate = null, reason = '' } = req.body || {}
    if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
      return res.status(400).json({ success: false, message: 'Valid counselor ID is required.' })
    }
    if (!['pause', 'resume'].includes(action)) {
      return res.status(400).json({ success: false, message: 'Action must be pause or resume.' })
    }
    if (!String(reason || '').trim()) {
      return res.status(400).json({ success: false, message: 'Please provide a reason for Admin approval.' })
    }

    const targetUser = await User.findById(targetUserId)
    if (!targetUser) {
      return res.status(404).json({ success: false, message: 'Counselor not found.' })
    }

    const allowedRepIds = await getManagerAllowedRepIds(req.user)
    if (allowedRepIds && !allowedRepIds.includes(String(targetUser._id))) {
      return res.status(403).json({ success: false, message: 'You can only request pause/resume for your own team members.' })
    }

    const actor = {
      userId: String(req.user?._id || req.user?.id || ''),
      name: req.user?.name || 'Manager',
      role: req.user?.role || 'manager',
    }

    const parsedStart = pauseStartDate ? new Date(pauseStartDate) : null
    const parsedEnd = pauseEndDate ? new Date(pauseEndDate) : null

    const reqDoc = await LeadManagementRequest.create({
      requestType: action === 'pause' ? 'USER_PAUSE' : 'USER_RESUME',
      leadId: null,
      leadName: targetUser.name,
      leadPhone: targetUser.email,
      targetUserId: targetUser._id,
      targetUserName: targetUser.name,
      targetUserEmail: targetUser.email,
      pauseStartDate: parsedStart && !Number.isNaN(parsedStart.getTime()) ? parsedStart : null,
      pauseEndDate: parsedEnd && !Number.isNaN(parsedEnd.getTime()) ? parsedEnd : null,
      reason: String(reason).trim(),
      requestedBy: { userId: actor.userId, name: actor.name, role: 'manager' },
      status: 'PENDING',
    })

    notifyAppPushEvent(
      'leadMgmtRequested',
      { leadName: targetUser.name },
      {
        notifyAdmins: true,
        title: `Counselor ${action === 'pause' ? 'Pause' : 'Resume'} Request`,
        body: `${actor.name} requested to ${action} ${targetUser.name} • ${String(reason).trim()}`,
        route: '/lead-management',
      }
    ).catch(() => {})

    return res.status(201).json({
      success: true,
      request: reqDoc,
      message: `${action === 'pause' ? 'Pause' : 'Resume'} request for ${targetUser.name} sent to Admin for approval.`,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// =====================================================================
// NON-CONNECT LEAD RECYCLE (Admin Only)
// =====================================================================

function resolveNonConnectDateRange(datePreset = 'this_month', customFrom = '', customTo = '') {
  const istOffsetMs = 5.5 * 60 * 60 * 1000
  const nowIst = new Date(Date.now() + istOffsetMs)
  const y = nowIst.getUTCFullYear()
  const m = nowIst.getUTCMonth()
  const d = nowIst.getUTCDate()

  if (datePreset === 'all') return null
  if (datePreset === 'today') {
    const start = new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - istOffsetMs)
    const end = new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - istOffsetMs)
    return { start, end }
  }
  if (datePreset === 'last_7') {
    const start = new Date(Date.UTC(y, m, d - 6, 0, 0, 0, 0) - istOffsetMs)
    const end = new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - istOffsetMs)
    return { start, end }
  }
  if (datePreset === 'last_30') {
    const start = new Date(Date.UTC(y, m, d - 29, 0, 0, 0, 0) - istOffsetMs)
    const end = new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - istOffsetMs)
    return { start, end }
  }
  if (datePreset === 'custom' && customFrom && customTo) {
    const start = new Date(`${customFrom}T00:00:00+05:30`)
    const end = new Date(`${customTo}T23:59:59.999+05:30`)
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
      return { start, end }
    }
    return null
  }
  // Default: current month (IST)
  const start = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0) - istOffsetMs)
  const end = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999) - istOffsetMs)
  return { start, end }
}

/**
 * GET /api/lead-management/non-connect/leads
 * Lists current NON-CONNECT pool OR leads recycled from NON-CONNECT (Admin view)
 * Defaults to current month (IST) with All-Leads-style filters.
 */
export const getNonConnectLeads = async (req, res) => {
  try {
    const {
      view = 'pool', // 'pool' | 'recycled'
      datePreset = 'this_month',
      from = '',
      to = '',
      search = '',
      repId = 'All',
      qualification = 'All',
      source = 'All',
      campaignName = 'All',
      page = 1,
      limit = 20,
    } = req.query

    const settings = await getOrCreateCrmSettings()
    const cfg = settings.nonConnectRecycleConfig || {}
    const staleDays = Math.max(1, Number(cfg.staleDays ?? 7) || 7)
    const maxCycles = Math.max(0, Number(cfg.maxCycles ?? 3))
    const afterLimitAction = ['stay_non_connect', 'move_to_lost', 'remove_lead'].includes(cfg.afterLimitAction)
      ? cfg.afterLimitAction
      : 'stay_non_connect'
    const staleCutoff = new Date(Date.now() - staleDays * 24 * 60 * 60 * 1000)

    const conditions = []
    if (view === 'recycled') {
      conditions.push({ recycledFromNonConnect: true })
    } else {
      conditions.push({
        leadStatus: 'NON-CONNECT',
        isCompleted: { $ne: true },
        isDropped: { $ne: true },
      })
    }

    const range = resolveNonConnectDateRange(datePreset, from, to)
    if (range) {
      if (view === 'recycled') {
        conditions.push({ lastNonConnectRecycledAt: { $gte: range.start, $lte: range.end } })
      } else {
        conditions.push({
          $or: [
            { nonConnectEnteredAt: { $gte: range.start, $lte: range.end } },
            { nonConnectEnteredAt: null, updatedAt: { $gte: range.start, $lte: range.end } },
          ],
        })
      }
    }

    if (repId && repId !== 'All') {
      if (repId === 'UNASSIGNED') {
        conditions.push({ assignmentStatus: 'UNASSIGNED' })
      } else {
        const repOr = [{ 'assignedTo.repId': repId }]
        if (mongoose.Types.ObjectId.isValid(repId)) {
          repOr.push({ 'assignedTo.repId': new mongoose.Types.ObjectId(repId) })
        }
        conditions.push({ $or: repOr })
      }
    }

    if (qualification && qualification !== 'All') {
      conditions.push({ qualification })
    }

    if (source && source !== 'All') {
      conditions.push({ $or: [{ leadSource: source }, { platform: source }] })
    }

    if (campaignName && campaignName !== 'All') {
      conditions.push({ campaignName })
    }

    if (search && String(search).trim()) {
      const q = String(search).trim()
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const rx = new RegExp(escaped, 'i')
      const digits = q.replace(/\D/g, '')
      const searchOr = [
        { fullName: rx },
        { phone: rx },
        { email: rx },
        { courseProgram: rx },
        { district: rx },
        { preferredLocation: rx },
        { 'assignedTo.repName': rx },
        { 'lastNonConnectAdvisor.repName': rx },
      ]
      if (digits.length >= 4) {
        searchOr.push({ normalizedPhone: new RegExp(digits.slice(-10), 'i') })
      }
      if (q.length >= 4 && /^[a-f0-9]+$/i.test(q)) {
        searchOr.push({
          $expr: {
            $regexMatch: { input: { $toString: '$_id' }, regex: escaped, options: 'i' },
          },
        })
      }
      conditions.push({ $or: searchOr })
    }

    const finalFilter = conditions.length === 1 ? conditions[0] : { $and: conditions }
    const pageNum = Math.max(1, parseInt(page, 10) || 1)
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20))
    const sortField = view === 'recycled' ? { lastNonConnectRecycledAt: -1 } : { nonConnectEnteredAt: -1, updatedAt: -1 }

    const [
      totalFiltered,
      rows,
      totalNonConnectAll,
      eligibleAutoCount,
      totalRecycledAll,
      distinctQualifications,
      distinctSources,
      distinctCampaigns,
    ] = await Promise.all([
      Lead.countDocuments(finalFilter),
      Lead.find(finalFilter)
        .sort(sortField)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      Lead.countDocuments({ leadStatus: 'NON-CONNECT', isCompleted: { $ne: true }, isDropped: { $ne: true } }),
      Lead.countDocuments({
        leadStatus: 'NON-CONNECT',
        isCompleted: { $ne: true },
        isDropped: { $ne: true },
        ...(maxCycles > 0 ? { nonConnectRecycleCount: { $lt: maxCycles } } : {}),
        $or: [
          { nonConnectEnteredAt: { $ne: null, $lte: staleCutoff } },
          { nonConnectEnteredAt: null, updatedAt: { $lte: staleCutoff } },
        ],
      }),
      Lead.countDocuments({ recycledFromNonConnect: true }),
      Lead.distinct('qualification', {
        $or: [{ leadStatus: 'NON-CONNECT' }, { recycledFromNonConnect: true }],
      }),
      Lead.distinct('leadSource', {
        $or: [{ leadStatus: 'NON-CONNECT' }, { recycledFromNonConnect: true }],
      }),
      Lead.distinct('campaignName', {
        $or: [{ leadStatus: 'NON-CONNECT' }, { recycledFromNonConnect: true }],
      }),
    ])

    const nowMs = Date.now()
    const formatted = rows.map(l => {
      const base = formatLeadSummary(l)
      const enteredAt = l.nonConnectEnteredAt || l.updatedAt || l.createdAt
      const daysInNonConnect = enteredAt
        ? Math.max(0, Math.floor((nowMs - new Date(enteredAt).getTime()) / (24 * 60 * 60 * 1000)))
        : 0
      const recycleCnt = l.nonConnectRecycleCount || 0
      const isLimitReached = maxCycles > 0 && recycleCnt >= maxCycles
      return {
        ...base,
        qualification: l.qualification || '',
        leadSource: l.leadSource || l.platform || '',
        campaignName: l.campaignName || '',
        nonConnectEnteredAt: enteredAt,
        daysInNonConnect,
        isLimitReached,
        isStaleEligible:
          l.leadStatus === 'NON-CONNECT' &&
          !isLimitReached &&
          enteredAt &&
          new Date(enteredAt) <= staleCutoff,
        nonConnectRecycleCount: recycleCnt,
        recycledFromNonConnect: Boolean(l.recycledFromNonConnect),
        lastNonConnectRecycledAt: l.lastNonConnectRecycledAt || null,
        lastNonConnectAdvisor: l.lastNonConnectAdvisor || null,
      }
    })

    res.status(200).json({
      success: true,
      leads: formatted,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: totalFiltered,
        totalPages: Math.max(1, Math.ceil(totalFiltered / limitNum)),
      },
      summary: {
        totalNonConnectAll,
        eligibleAutoCount,
        totalRecycledAll,
        staleDays,
        maxCycles,
        afterLimitAction,
      },
      filterOptions: {
        qualifications: distinctQualifications.filter(Boolean).sort(),
        sources: distinctSources.filter(Boolean).sort(),
        campaigns: distinctCampaigns.filter(Boolean).sort(),
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

/**
 * GET /api/lead-management/non-connect/config
 */
export const getNonConnectRecycleConfig = async (req, res) => {
  try {
    const [settings, activeAdvisors] = await Promise.all([
      getOrCreateCrmSettings(),
      User.find({
        active: { $ne: false },
        role: { $in: ['sales', 'manager'] },
        receiveLeads: { $ne: false },
      })
        .select('_id name email title role paused pauseSchedule')
        .sort({ name: 1 })
        .lean(),
    ])

    const cfg = settings.nonConnectRecycleConfig || {}
    const cronTimeIst = parseIstTime(cfg.cronTimeIst || '09:00').hhmm
    res.status(200).json({
      success: true,
      config: {
        enabled: Boolean(cfg.enabled),
        cronTimeIst,
        cronScheduleLabel: `Daily at ${formatIstTime12h(cronTimeIst)} (Asia/Kolkata)`,
        staleDays: Number(cfg.staleDays) || 7,
        maxCycles: cfg.maxCycles !== undefined ? Number(cfg.maxCycles) : 3,
        afterLimitAction: ['stay_non_connect', 'move_to_lost', 'remove_lead'].includes(cfg.afterLimitAction)
          ? cfg.afterLimitAction
          : 'stay_non_connect',
        advisorIds: (cfg.advisorIds || []).map(id => String(id)),
        excludePreviousAdvisor: cfg.excludePreviousAdvisor !== false,
        lastRunAt: cfg.lastRunAt || null,
        lastRunRecycledCount: cfg.lastRunRecycledCount || 0,
        lastRunMode: cfg.lastRunMode || '',
        lastRunMessage: cfg.lastRunMessage || '',
      },
      activeAdvisors: activeAdvisors.map(u => ({
        id: u._id.toString(),
        name: u.name,
        email: u.email,
        title: u.title || 'Admissions Counselor',
        role: u.role,
        paused: Boolean(u.paused),
      })),
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

/**
 * PUT /api/lead-management/non-connect/config
 */
export const saveNonConnectRecycleConfig = async (req, res) => {
  try {
    const { enabled, cronTimeIst, staleDays, maxCycles, afterLimitAction, advisorIds, excludePreviousAdvisor } = req.body || {}
    const parsedTime = parseIstTime(cronTimeIst || '09:00').hhmm
    const parsedDays = Math.min(180, Math.max(1, parseInt(staleDays, 10) || 7))
    const rawMax = parseInt(maxCycles, 10)
    const parsedMaxCycles = Number.isNaN(rawMax) ? 3 : Math.min(50, Math.max(0, rawMax))
    const parsedAction = ['stay_non_connect', 'move_to_lost', 'remove_lead'].includes(afterLimitAction)
      ? afterLimitAction
      : 'stay_non_connect'

    const cleanAdvisorIds = Array.isArray(advisorIds)
      ? advisorIds
          .map(id => String(id || '').trim())
          .filter(id => mongoose.Types.ObjectId.isValid(id))
          .map(id => new mongoose.Types.ObjectId(id))
      : []

    const settings = await getOrCreateCrmSettings()
    const prev = settings.nonConnectRecycleConfig || {}

    settings.nonConnectRecycleConfig = {
      enabled: Boolean(enabled),
      cronTimeIst: parsedTime,
      staleDays: parsedDays,
      maxCycles: parsedMaxCycles,
      afterLimitAction: parsedAction,
      advisorIds: cleanAdvisorIds,
      excludePreviousAdvisor: excludePreviousAdvisor !== false,
      lastRunAt: prev.lastRunAt || null,
      lastRunRecycledCount: prev.lastRunRecycledCount || 0,
      lastRunMode: prev.lastRunMode || '',
      lastRunMessage: prev.lastRunMessage || '',
    }

    await settings.save()
    scheduleNonConnectRecycleCron(parsedTime)

    const timeLabel = formatIstTime12h(parsedTime)
    res.status(200).json({
      success: true,
      message: `Non-Connect Recycle settings saved (${settings.nonConnectRecycleConfig.enabled ? `Auto-Cron ON • ${parsedDays}d @ ${timeLabel}` : 'Auto-Cron OFF'}).`,
      config: {
        ...settings.nonConnectRecycleConfig.toObject?.() ?? settings.nonConnectRecycleConfig,
        cronTimeIst: parsedTime,
        advisorIds: cleanAdvisorIds.map(id => id.toString()),
        cronScheduleLabel: `Daily at ${timeLabel} (Asia/Kolkata)`,
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

/**
 * POST /api/lead-management/non-connect/recycle
 */
export const triggerNonConnectRecycle = async (req, res) => {
  try {
    const { leadIds = null, runAutoRule = true, staleDaysOverride = null, advisorIdsOverride = null } =
      req.body || {}

    const actor = {
      userId: String(req.user?._id || req.user?.id || ''),
      name: req.user?.name || 'Admin',
      role: req.user?.role || 'admin',
    }

    const result = await recycleNonConnectLeads({
      leadIds,
      runAutoRule,
      staleDaysOverride,
      advisorIdsOverride,
      actor,
      mode: 'manual',
    })

    if (!result.success) {
      return res.status(400).json(result)
    }

    res.status(200).json(result)
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

