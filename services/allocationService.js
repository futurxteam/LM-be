import MetaIntegration from '../models/MetaIntegration.js'
import User from '../models/User.js'
import Lead from '../models/Lead.js'
import CounselorGroup from '../models/CounselorGroup.js'
import { getOrCreateCrmSettings } from '../models/CrmSettings.js'
import { isCounselorPaused } from '../utils/counselorUtils.js'
import { getIstClock, findActiveTimeSetForUser } from '../utils/leadUtils.js'

/**
 * Capacity-Aware & Shift-Aware Round-Robin Lead Allocation Engine
 * - Supports both Meta Form routing (formId) and Direct/Public/Bulk routing ({ bypassMetaFormGate: true }).
 * - Master Shift Routing Toggle (CrmSettings.shiftRoutingEnabled, default FALSE):
 *   - When OFF (default): Routes 24/7 to all active, non-paused eligible counselors via capacity round-robin.
 *   - When ON: Routes ONLY to eligible counselors who have an enabled Time Set covering the current IST time.
 *     If zero counselors have an active Time Set right now, places lead in System Pool (poolReason: 'no_overtime_rep')
 *     so callers alert Admin via Telegram.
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
    // - Master toggle (CrmSettings.shiftRoutingEnabled, default FALSE): when OFF, everyone runs 24/7.
    // - When Master toggle is ON:
    //   * Advisors with shiftSchedule.shiftEnabled === false (default) are ALWAYS eligible (24/7) alongside active shift advisors.
    //   * Advisors with shiftSchedule.shiftEnabled === true are eligible ONLY during their enabled Time Sets.
    //   * Only if ZERO advisors are eligible right now (all eligible reps have shiftEnabled=true and none match) -> System Pool + Telegram alert.
    const crmSettings = await getOrCreateCrmSettings()
    const shiftRoutingEnabled = Boolean(crmSettings?.shiftRoutingEnabled)

    let shiftTierCandidates = candidates
    const matchedTimeSetByRepId = new Map()

    if (shiftRoutingEnabled) {
      const now = new Date()
      const nowClock = getIstClock(now)
      const eligibleNow = []

      for (const c of candidates) {
        const isAdvisorShiftEnabled = Boolean(c.shiftSchedule?.shiftEnabled)
        if (!isAdvisorShiftEnabled) {
          // Shift logic disabled for this advisor -> always eligible 24/7 alongside active shift advisors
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

      if (eligibleNow.length > 0) {
        shiftTierCandidates = eligibleNow
      } else {
        console.log(
          `[Allocation Engine] Shift Routing is ON and no counselor is available (no 24/7 advisor and no active Time Set) at ${nowClock.formatted}. Routing to System Pool & flagging Admin Telegram alert.`
        )
        return {
          assignmentStatus: 'UNASSIGNED',
          assignedTo: null,
          groupId: null,
          shiftType: 'Pool',
          poolReason: 'no_overtime_rep',
        }
      }
    }

    // 5. Single eligible counselor -> direct assignment
    if (shiftTierCandidates.length === 1) {
      const single = shiftTierCandidates[0]
      const singleShiftType = shiftRoutingEnabled
        ? (matchedTimeSetByRepId.get(String(single._id)) || 'Timeset 1')
        : 'Anytime'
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

    // 6. Multiple Counselors -> Capacity-Aware Round-Robin (Active Open Leads Only)
    const counselorStats = await Promise.all(
      shiftTierCandidates.map(async counselor => {
        const activeCount = await Lead.countDocuments({
          $or: [
            { 'assignedTo.repId': counselor._id },
            { 'assignedTo.repId': String(counselor._id) },
          ],
          leadStatus: { $nin: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS', 'LOST', 'NON PROSPECT'] },
          isDropped: { $ne: true },
          isCompleted: { $ne: true },
          isCycleEnded: { $ne: true },
        })

        const resolvedCount = await Lead.countDocuments({
          $and: [
            {
              $or: [
                { 'assignedTo.repId': counselor._id },
                { 'assignedTo.repId': String(counselor._id) },
              ],
            },
            {
              $or: [{ isDropped: true }, { isCompleted: true }, { isCycleEnded: true }],
            },
          ],
        })

        return {
          counselor,
          activeCount,
          resolvedCount,
        }
      })
    )

    counselorStats.sort((a, b) => {
      if (a.activeCount !== b.activeCount) {
        return a.activeCount - b.activeCount
      }
      return b.resolvedCount - a.resolvedCount
    })

    const chosen = counselorStats[0].counselor
    const chosenShiftType = shiftRoutingEnabled
      ? (matchedTimeSetByRepId.get(String(chosen._id)) || 'Timeset 1')
      : 'Anytime'
    console.log(
      `⚖️ [Allocation Engine] Capacity Round-Robin (${chosenShiftType}, ${shiftTierCandidates.length} counselors): Selected "${chosen.name}" (Active Backlog: ${counselorStats[0].activeCount})`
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
