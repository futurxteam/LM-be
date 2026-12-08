import MetaIntegration from '../models/MetaIntegration.js'
import User from '../models/User.js'
import Lead from '../models/Lead.js'
import CounselorGroup from '../models/CounselorGroup.js'
import { isCounselorPaused } from '../utils/counselorUtils.js'
import { getIstClock, findActiveTimeSetForUser } from '../utils/leadUtils.js'

/**
 * Capacity-Aware & Shift-Aware Round-Robin Lead Allocation Engine
 * - Supports both Meta Form routing (formId) and Direct/Public/Bulk routing ({ bypassMetaFormGate: true }).
 * - Per-Advisor Shift & Active Time Sets Logic (IST):
 *   - Advisors with shiftSchedule.shiftEnabled === false (default) are ALWAYS eligible (24/7) in round-robin.
 *   - Advisors with shiftSchedule.shiftEnabled === true are eligible ONLY during their enabled Time Sets.
 *   - If ZERO advisors are eligible right now (all eligible reps have shiftEnabled=true and none match),
 *     places lead in System Pool (poolReason: 'no_overtime_rep') so callers alert Admin via Telegram.
 * - Capacity Rule: Prioritizes lowest active open lead backlog (ties broken by highest resolved count).
 */
export async function allocateLead(formId, options = {}) {
  try {
    const { bypassMetaFormGate = false, groupId: explicitGroupId = null } = options || {}
    let config = null
    let form = null
    let assignedGroupId = explicitGroupId || null

    if (formId) {
      config = await MetaIntegration.findOne()
      form = config?.selectedForms?.find(f => f.formId === String(formId))

      // Meta form MUST be explicitly enabled (active: true) unless bypassed
      if (!bypassMetaFormGate && (!form || !form.active)) {
        console.log(
          `ℹ️ [Allocation Engine] Form "${form?.formName || formId}" is NOT enabled (active: false). Auto-assignment skipped -> Lead placed as UNASSIGNED in Pool.`
        )
        return {
          assignmentStatus: 'UNASSIGNED',
          assignedTo: null,
          groupId: null,
          shiftType: 'Pool',
          poolReason: 'form_inactive',
        }
      }
      if (!bypassMetaFormGate && form?.routeToPool) {
        console.log(
          `ℹ️ [Allocation Engine] Form "${form.formName || formId}" has no counselors assigned (routeToPool: true). Lead placed as UNASSIGNED in System Pool.`
        )
        return {
          assignmentStatus: 'UNASSIGNED',
          assignedTo: null,
          groupId: null,
          shiftType: 'Pool',
          poolReason: 'form_route_to_pool',
        }
      }
      if (!assignedGroupId && form?.assignedGroupId) {
        assignedGroupId = form.assignedGroupId
      }
    } else if (!bypassMetaFormGate) {
      // Called without formId (e.g. Manual Add Lead auto round-robin) -> allow all active reps
    }

    let candidates = []

    const eligibleBaseFilter = {
      active: { $ne: false },
      role: { $in: ['sales', 'manager'] },
      receiveLeads: { $ne: false },
    }

    // 1. Check if assigned to a specific Group
    if (assignedGroupId) {
      const group = await CounselorGroup.findById(assignedGroupId)
      if (group && group.memberIds && group.memberIds.length > 0) {
        candidates = await User.find({
          _id: { $in: group.memberIds },
          ...eligibleBaseFilter,
        })
      }
    }

    // 2. Check if assigned to specific Counselors on the form
    if (candidates.length === 0 && form?.assignedCounselorIds && form.assignedCounselorIds.length > 0) {
      candidates = await User.find({
        _id: { $in: form.assignedCounselorIds },
        ...eligibleBaseFilter,
      })
    }

    // 3. Default: Fallback to all active eligible Admissions Counselors (excludes Manage-Only Group Managers)
    if (candidates.length === 0) {
      candidates = await User.find(eligibleBaseFilter)
    }

    // Exclude paused counselors (scheduled pause or manually paused)
    const availableCandidates = candidates.filter(c => !isCounselorPaused(c))
    if (availableCandidates.length < candidates.length) {
      const pausedNames = candidates.filter(c => isCounselorPaused(c)).map(c => c.name).join(', ')
      console.log(`⏸️ [Allocation Engine] Skipping paused counselor(s): ${pausedNames}`)
    }
    candidates = availableCandidates

    if (candidates.length === 0) {
      console.warn('⚠️ [Allocation Engine] No eligible active counselors found in database. Lead placed as UNASSIGNED in System Pool.')
      return {
        assignmentStatus: 'UNASSIGNED',
        assignedTo: null,
        groupId: null,
        shiftType: 'Pool',
        poolReason: 'no_active_counselors',
      }
    }

    // 4. Per-Advisor Shift & Active Time Sets Filtering (IST)
    // - Advisors with shiftSchedule.shiftEnabled === false (default) are ALWAYS eligible (24/7) alongside active shift advisors.
    // - Advisors with shiftSchedule.shiftEnabled === true are eligible ONLY during their enabled Time Sets.
    // - Only if ZERO advisors are eligible right now -> System Pool + Admin Telegram alert.
    const now = new Date()
    const nowClock = getIstClock(now)
    const eligibleNow = []
    const matchedTimeSetByRepId = new Map()

    for (const c of candidates) {
      const isAdvisorShiftEnabled = Boolean(c.shiftSchedule?.shiftEnabled)
      if (!isAdvisorShiftEnabled) {
        eligibleNow.push(c)
        matchedTimeSetByRepId.set(String(c._id), 'Anytime')
        continue
      }

      const matchedTs = findActiveTimeSetForUser(now, c.shiftSchedule)
      if (matchedTs) {
        eligibleNow.push(c)
        matchedTimeSetByRepId.set(String(c._id), matchedTs.label || 'Timeset 1')
      }
    }

    if (eligibleNow.length === 0) {
      console.log(
        `[Allocation Engine] No counselor is available (no 24/7 advisor and no active Time Set) at ${nowClock.formatted}. Routing to System Pool & flagging Admin Telegram alert.`
      )
      return {
        assignmentStatus: 'UNASSIGNED',
        assignedTo: null,
        groupId: null,
        shiftType: 'Pool',
        poolReason: 'no_overtime_rep',
      }
    }

    const shiftTierCandidates = eligibleNow

    // 5. Single eligible counselor -> direct assignment
    if (shiftTierCandidates.length === 1) {
      const single = shiftTierCandidates[0]
      const singleShiftType = matchedTimeSetByRepId.get(String(single._id)) || 'Anytime'
      console.log(`⚖️ [Allocation Engine] Direct Assignment (${singleShiftType}): Routed to "${single.name}"`)
      return {
        assignmentStatus: 'ASSIGNED',
        assignedTo: {
          repId: single._id,
          repName: single.name,
          repRole: single.title || 'Admissions Counselor',
          assignedAt: new Date(),
        },
        groupId: single.groupId || assignedGroupId || null,
        shiftType: singleShiftType,
      }
    }

    // 6. Multiple Counselors -> True Circular Turn-by-Turn Round-Robin (Oldest lastAssignedAt first)
    // Ensures equal distribution across all active counselors on the day regardless of old active backlog
    // (e.g. a fresh rep with 2 active leads and senior reps with 30+ active leads rotate 1-by-1: A -> B -> C -> D -> A).
    const istOffsetMs = 5.5 * 60 * 60 * 1000
    const istNow = new Date(now.getTime() + istOffsetMs)
    const startOfIstToday = new Date(
      Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 0, 0, 0, 0) - istOffsetMs
    )

    const counselorStats = await Promise.all(
      shiftTierCandidates.map(async counselor => {
        const repMatch = {
          $or: [
            { 'assignedTo.repId': counselor._id },
            { 'assignedTo.repId': String(counselor._id) },
          ],
        }
        const [lastLead, assignedTodayCount] = await Promise.all([
          Lead.findOne(repMatch)
            .sort({ 'assignedTo.assignedAt': -1, createdAt: -1 })
            .select('assignedTo.assignedAt createdAt')
            .lean(),
          Lead.countDocuments({
            ...repMatch,
            'assignedTo.assignedAt': { $gte: startOfIstToday },
          }),
        ])

        const lastTs = lastLead?.assignedTo?.assignedAt || lastLead?.createdAt || null
        const lastAssignedMs = lastTs ? new Date(lastTs).getTime() : 0

        return {
          counselor,
          lastAssignedMs,
          assignedTodayCount,
        }
      })
    )

    counselorStats.sort((a, b) => {
      if (a.lastAssignedMs !== b.lastAssignedMs) {
        return a.lastAssignedMs - b.lastAssignedMs
      }
      if (a.assignedTodayCount !== b.assignedTodayCount) {
        return a.assignedTodayCount - b.assignedTodayCount
      }
      return String(a.counselor._id).localeCompare(String(b.counselor._id))
    })

    const chosen = counselorStats[0].counselor
    const chosenShiftType = matchedTimeSetByRepId.get(String(chosen._id)) || 'Anytime'
    console.log(
      `⚖️ [Allocation Engine] Circular Round-Robin (${chosenShiftType}, ${shiftTierCandidates.length} counselors): Selected "${chosen.name}" (Assigned Today: ${counselorStats[0].assignedTodayCount})`
    )

    if (form && config) {
      form.roundRobinIndex = ((form.roundRobinIndex || 0) + 1) % shiftTierCandidates.length
      await config.save()
    }

    return {
      assignmentStatus: 'ASSIGNED',
      assignedTo: {
        repId: chosen._id,
        repName: chosen.name,
        repRole: chosen.title || 'Admissions Counselor',
        assignedAt: new Date(),
      },
      groupId: chosen.groupId || assignedGroupId || null,
      shiftType: chosenShiftType,
    }
  } catch (err) {
    console.error('Error in lead allocation engine:', err)
    return {
      assignmentStatus: 'UNASSIGNED',
      assignedTo: null,
      groupId: null,
      shiftType: 'Pool',
      poolReason: 'error',
    }
  }
}
