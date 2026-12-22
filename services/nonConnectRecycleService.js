import mongoose from 'mongoose'
import Lead from '../models/Lead.js'
import User from '../models/User.js'
import { getOrCreateCrmSettings } from '../models/CrmSettings.js'
import { isCounselorPaused } from '../utils/counselorUtils.js'
import { notifyAppPushEvent } from './pushNotificationService.js'

/**
 * Fetch active, unpaused sales/manager advisors eligible for Non-Connect lead recycling.
 * When `configuredAdvisorIds` is empty, defaults to ALL active advisors.
 */
export async function getEligibleRecycleAdvisors(configuredAdvisorIds = []) {
  const filter = {
    active: { $ne: false },
    role: { $in: ['sales', 'manager'] },
    receiveLeads: { $ne: false },
  }

  const cleanIds = Array.isArray(configuredAdvisorIds)
    ? configuredAdvisorIds
        .map(id => String(id || '').trim())
        .filter(id => mongoose.Types.ObjectId.isValid(id))
    : []

  if (cleanIds.length > 0) {
    filter._id = { $in: cleanIds.map(id => new mongoose.Types.ObjectId(id)) }
  }

  const users = await User.find(filter).select('_id name title role groupId active paused pauseSchedule').lean()
  return users.filter(u => !isCounselorPaused(u))
}

/**
 * Build initial lastAssignedAt map for circular turn-by-turn round-robin
 */
async function buildAdvisorTurnMap(advisors) {
  const entries = await Promise.all(
    advisors.map(async rep => {
      const lastLead = await Lead.findOne({
        $or: [{ 'assignedTo.repId': rep._id }, { 'assignedTo.repId': String(rep._id) }],
      })
        .sort({ 'assignedTo.assignedAt': -1, createdAt: -1 })
        .select('assignedTo.assignedAt createdAt')
        .lean()
      const ts = lastLead?.assignedTo?.assignedAt || lastLead?.createdAt || null
      return [String(rep._id), ts ? new Date(ts).getTime() : 0]
    })
  )
  return new Map(entries)
}

function pickNextAdvisor(advisors, turnMap, excludeRepId = null, excludePrevious = true) {
  if (!advisors.length) return null
  const exId = excludeRepId ? String(excludeRepId) : ''
  const filtered =
    excludePrevious && exId ? advisors.filter(a => String(a._id) !== exId) : advisors
  const pool = filtered.length > 0 ? filtered : advisors

  const sorted = [...pool].sort((a, b) => {
    const ta = turnMap.get(String(a._id)) || 0
    const tb = turnMap.get(String(b._id)) || 0
    if (ta !== tb) return ta - tb
    return String(a._id).localeCompare(String(b._id))
  })
  return sorted[0] || null
}

/**
 * Recycle NON-CONNECT leads by re-allocating them to different active Sales Advisors
 * and resetting them to NEW LEAD for the receiving advisor.
 *
 * @param {Object} options
 * @param {string[]} [options.leadIds] - Specific lead IDs to recycle (manual selection)
 * @param {boolean} [options.runAutoRule] - If true and no leadIds provided, recycle all stale NON-CONNECT leads matching staleDays
 * @param {number} [options.staleDaysOverride] - Optional staleDays override
 * @param {string[]} [options.advisorIdsOverride] - Optional advisor IDs override
 * @param {Object} [options.actor] - { userId, name, role }
 * @param {'cron'|'manual'} [options.mode]
 */
export async function recycleNonConnectLeads({
  leadIds = null,
  runAutoRule = true,
  staleDaysOverride = null,
  advisorIdsOverride = null,
  actor = { userId: 'system', name: 'Non-Connect Auto-Recycle', role: 'system' },
  mode = 'manual',
} = {}) {
  const settings = await getOrCreateCrmSettings()
  const cfg = settings.nonConnectRecycleConfig || {}
  const staleDays = Math.max(1, Number(staleDaysOverride ?? cfg.staleDays ?? 7) || 7)
  const maxCycles = Math.max(0, Number(cfg.maxCycles ?? 3))
  const afterLimitAction = ['stay_non_connect', 'move_to_lost', 'remove_lead'].includes(cfg.afterLimitAction)
    ? cfg.afterLimitAction
    : 'stay_non_connect'
  const excludePrevious = cfg.excludePreviousAdvisor !== false

  const targetAdvisorIds = Array.isArray(advisorIdsOverride)
    ? advisorIdsOverride
    : cfg.advisorIds || []

  const advisors = await getEligibleRecycleAdvisors(targetAdvisorIds)
  if (advisors.length === 0) {
    const msg = 'No active, unpaused sales advisors available for Non-Connect recycle assignment.'
    settings.nonConnectRecycleConfig = {
      ...cfg,
      lastRunAt: new Date(),
      lastRunRecycledCount: 0,
      lastRunMode: mode,
      lastRunMessage: msg,
    }
    await settings.save()
    return { success: false, recycledCount: 0, message: msg, leads: [] }
  }

  let query = {
    leadStatus: 'NON-CONNECT',
    isCompleted: { $ne: true },
    isDropped: { $ne: true },
  }

  const cleanLeadIds = Array.isArray(leadIds)
    ? leadIds.map(id => String(id || '').trim()).filter(id => mongoose.Types.ObjectId.isValid(id))
    : []

  if (cleanLeadIds.length > 0) {
    query._id = { $in: cleanLeadIds.map(id => new mongoose.Types.ObjectId(id)) }
  } else if (runAutoRule) {
    const cutoffDate = new Date(Date.now() - staleDays * 24 * 60 * 60 * 1000)
    query.$or = [
      { nonConnectEnteredAt: { $ne: null, $lte: cutoffDate } },
      { nonConnectEnteredAt: null, updatedAt: { $lte: cutoffDate } },
    ]
  } else {
    return { success: true, recycledCount: 0, message: 'No leads selected for recycling.', leads: [] }
  }

  const candidates = await Lead.find(query).sort({ nonConnectEnteredAt: 1, updatedAt: 1 })
  if (candidates.length === 0) {
    const msg =
      cleanLeadIds.length > 0
        ? 'No eligible NON-CONNECT leads matched the selection.'
        : `No NON-CONNECT leads older than ${staleDays} day(s) found.`
    settings.nonConnectRecycleConfig = {
      ...cfg,
      lastRunAt: new Date(),
      lastRunRecycledCount: 0,
      lastRunMode: mode,
      lastRunMessage: msg,
    }
    await settings.save()
    return { success: true, recycledCount: 0, message: msg, leads: [] }
  }

  const turnMap = await buildAdvisorTurnMap(advisors)
  const recycledResults = []
  const assignedPerAdvisor = new Map()
  let monotonicTurnOffset = 0
  let skippedLimitCount = 0
  let movedToLostCount = 0
  let removedCount = 0

  for (const lead of candidates) {
    const now = new Date()
    const currentRecycleCount = Number(lead.nonConnectRecycleCount) || 0

    // Enforce cycle limit: after maxCycles is reached, do NOT recycle
    if (maxCycles > 0 && currentRecycleCount >= maxCycles) {
      if (afterLimitAction === 'move_to_lost') {
        lead.leadStatus = 'LOST'
        lead.status = 'Contacted'
        lead.subStatus = 'Max Non-Connect Cycles Reached (Lost)'
        lead.lostReason = `Max Non-Connect recycle cycles (${maxCycles}) reached`
        lead.isCycleEnded = true
        lead.cycleEndReason = 'MAX_LOST_REACHED'
        lead.canRecycle = false
        lead.nonConnectEnteredAt = null
        lead.steps = lead.steps || []
        lead.steps.push({
          stepNumber: lead.steps.length + 1,
          cycleNumber: lead.cycleNumber || 1,
          previousStatus: 'NON-CONNECT',
          newStatus: 'LOST',
          selectedCategory: 'non_connect_limit_lost',
          selectedCategoryLabel: `Moved to Lost (Max Non-Connect Limit ${maxCycles} Reached)`,
          heatTier: 'COLD',
          note: `Reached max Non-Connect recycle limit (${currentRecycleCount}/${maxCycles}); moved to LOST.`,
          lostReason: lead.lostReason,
          callbackAt: null,
          updatedBy: {
            userId: actor.userId || 'system',
            name: actor.name || 'System',
            role: actor.role || 'system',
          },
          timestamp: now,
        })
        lead.notes = lead.notes || []
        lead.notes.unshift({
          text: `Non-Connect Cycle Limit (${maxCycles}) Reached → Moved to LOST`,
          author: actor.name || 'Non-Connect Recycle',
          status: 'Contacted',
          subStatus: 'LOST',
          timestamp: now,
        })
        await lead.save()
        movedToLostCount += 1
      } else if (afterLimitAction === 'remove_lead') {
        await Lead.deleteOne({ _id: lead._id })
        removedCount += 1
      } else {
        skippedLimitCount += 1
      }
      continue
    }

    const prevRepId = lead.assignedTo?.repId ? String(lead.assignedTo.repId) : null
    const prevRepName = lead.assignedTo?.repName || 'Unassigned'

    const picked = pickNextAdvisor(advisors, turnMap, prevRepId, excludePrevious)
    if (!picked) continue

    monotonicTurnOffset += 1
    turnMap.set(String(picked._id), now.getTime() + monotonicTurnOffset)

    const nextCycle = (lead.cycleNumber || 1) + 1
    const nextRecycleCount = (lead.nonConnectRecycleCount || 0) + 1

    // Audit who held it in NON-CONNECT before resetting
    lead.lastNonConnectAdvisor = {
      repId: lead.assignedTo?.repId || null,
      repName: prevRepName,
    }
    lead.recycledFromNonConnect = true
    lead.nonConnectRecycleCount = nextRecycleCount
    lead.lastNonConnectRecycledAt = now
    lead.nonConnectEnteredAt = null

    // Reset lead to clean NEW LEAD state for the receiving advisor
    lead.cycleNumber = nextCycle
    lead.leadStatus = 'NEW LEAD'
    lead.selectedCategory = ''
    lead.selectedCategoryLabel = ''
    lead.inquiryIntent = ''
    lead.heatTier = null
    lead.status = 'Not Contacted'
    lead.subStatus = 'New Lead In Pool'
    lead.callAttempts = 0
    lead.callbackAt = null
    lead.lostReason = ''
    lead.isCycleEnded = false
    lead.cycleEndReason = null
    lead.isDropped = false
    lead.canRecycle = false

    lead.assignmentStatus = 'ASSIGNED'
    lead.assignedTo = {
      repId: picked._id,
      repName: picked.name,
      repRole: picked.title || 'Admissions Counselor',
      assignedAt: now,
    }
    if (!lead.initialAdvisor?.repId) {
      lead.initialAdvisor = { ...lead.assignedTo }
    }
    lead.groupId = picked.groupId || lead.groupId || null

    lead.ownershipHistory = lead.ownershipHistory || []
    lead.ownershipHistory.push({
      fromRepId: lead.lastNonConnectAdvisor.repId,
      fromRepName: prevRepName,
      toRepId: picked._id,
      toRepName: picked.name,
      reason:
        mode === 'cron'
          ? `Non-Connect Auto-Recycle (${staleDays}d stale, Cycle #${nextRecycleCount})`
          : `Non-Connect Manual Recycle (Cycle #${nextRecycleCount})`,
      changedBy: {
        userId: actor.userId || 'system',
        name: actor.name || 'System',
        role: actor.role || 'system',
      },
      timestamp: now,
    })

    lead.steps = lead.steps || []
    lead.steps.push({
      stepNumber: lead.steps.length + 1,
      cycleNumber: nextCycle,
      previousStatus: 'NON-CONNECT',
      newStatus: 'NEW LEAD',
      selectedCategory: 'non_connect_recycled',
      selectedCategoryLabel: `Recycled from Non-Connect (#${nextRecycleCount})`,
      heatTier: null,
      note: `Recycled from ${prevRepName}'s Non-Connect pool and assigned to ${picked.name}.`,
      lostReason: '',
      callbackAt: null,
      updatedBy: {
        userId: actor.userId || 'system',
        name: actor.name || 'System',
        role: actor.role || 'system',
      },
      timestamp: now,
    })

    lead.notes = lead.notes || []
    lead.notes.unshift({
      text: `Non-Connect Recycled (#${nextRecycleCount}): ${prevRepName} → ${picked.name} (${mode === 'cron' ? '2:00 AM IST Cron' : 'Admin Manual'})`,
      author: actor.name || 'Non-Connect Recycle',
      status: 'Not Contacted',
      subStatus: 'New Lead In Pool',
      timestamp: now,
    })

    await lead.save()
    recycledResults.push({
      id: lead._id.toString(),
      fullName: lead.fullName,
      fromRepName: prevRepName,
      toRepName: picked.name,
      recycleCount: nextRecycleCount,
    })

    const bucket = assignedPerAdvisor.get(String(picked._id)) || { rep: picked, count: 0, sampleLead: lead }
    bucket.count += 1
    assignedPerAdvisor.set(String(picked._id), bucket)
  }

  // Send push notifications to receiving advisors (grouped per advisor)
  for (const [repId, info] of assignedPerAdvisor.entries()) {
    notifyAppPushEvent(
      'leadAssigned',
      {
        leadName: info.count === 1 ? info.sampleLead.fullName : `${info.count} New Leads`,
        phone: info.count === 1 ? info.sampleLead.phone || 'N/A' : '',
        course: info.count === 1 ? info.sampleLead.courseProgram || '' : '',
        assignedBy: 'Lead Allocation',
        count: String(info.count),
      },
      { targetUserIds: [repId] }
    ).catch(() => {})
  }

  const extraParts = []
  if (movedToLostCount > 0) extraParts.push(`${movedToLostCount} moved to Lost`)
  if (removedCount > 0) extraParts.push(`${removedCount} removed`)
  if (skippedLimitCount > 0) extraParts.push(`${skippedLimitCount} stayed in Non-Connect (cycle limit reached)`)

  const summaryMsg =
    `Recycled ${recycledResults.length} Non-Connect lead(s) across ${assignedPerAdvisor.size} active advisor(s)` +
    (extraParts.length > 0 ? ` • ${extraParts.join(', ')}` : '') +
    '.'
  settings.nonConnectRecycleConfig = {
    ...cfg,
    lastRunAt: new Date(),
    lastRunRecycledCount: recycledResults.length,
    lastRunMode: mode,
    lastRunMessage: summaryMsg,
  }
  await settings.save()

  return {
    success: true,
    recycledCount: recycledResults.length,
    movedToLostCount,
    removedCount,
    skippedLimitCount,
    advisorsUsed: assignedPerAdvisor.size,
    message: summaryMsg,
    leads: recycledResults,
  }
}
