import mongoose from 'mongoose'
import Lead from '../models/Lead.js'
import User from '../models/User.js'
import CounselorGroup from '../models/CounselorGroup.js'
import { wasCounselorPausedAt } from '../utils/counselorUtils.js'
import { resolveLeadSource, resolveLeadSources, classifyShiftForUser, normalizeUserTimeSets } from '../utils/leadUtils.js'
import {
  resolveIncentiveDateWindow,
  getEffectiveIncentiveConfig,
  evaluateLeadIncentive,
} from '../utils/incentiveUtils.js'
import {
  getOrCreateCrmSettings,
  LEAD_STATUSES,
  BUSINESS_STATUSES,
  FOLLOWUP_EXEMPT_STATUSES,
  DEFAULT_LEAD_SOURCES,
  deriveHeatTierFromStatus,
} from '../models/CrmSettings.js'

export const getStats = async (req, res) => {
  try {
    const { period = 'current_month', month = '', fromDate = '', toDate = '' } = req.query || {}
    const dateWindow = resolveIncentiveDateWindow({ period, month, fromDate, toDate })
    const dateFilter = {}
    if (dateWindow.start || dateWindow.end) {
      dateFilter.createdTime = {}
      if (dateWindow.start) dateFilter.createdTime.$gte = dateWindow.start
      if (dateWindow.end) dateFilter.createdTime.$lte = dateWindow.end
    }

    // Keep poolCount only for the Assign Pool badge; all report figures & demographics use ASSIGNED leads only
    const assignedMatch = { assignmentStatus: 'ASSIGNED', ...dateFilter }
    const [poolCount, assignedCount, crmSettings] = await Promise.all([
      Lead.countDocuments({ assignmentStatus: 'UNASSIGNED' }),
      Lead.countDocuments(assignedMatch),
      getOrCreateCrmSettings(),
    ])
    const incentiveConfig = getEffectiveIncentiveConfig(crmSettings)
    const totalLeads = assignedCount
    const [
      newLeadCount,
      contactedCount,
      notContactedCount,
      nonConnectCount,
      nonProspectCount,
      hotCount,
      warmCount,
      coldCount,
      lostCount,
      enrolledCount,
    ] = await Promise.all([
      Lead.countDocuments({
        ...assignedMatch,
        $or: [{ leadStatus: 'NEW LEAD' }, { leadStatus: { $exists: false } }, { leadStatus: null }],
      }),
      Lead.countDocuments({ ...assignedMatch, status: 'Contacted' }),
      Lead.countDocuments({ ...assignedMatch, status: 'Not Contacted' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'NON-CONNECT' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'NON PROSPECT' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'HOT' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'WARM' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'COLD' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'LOST' }),
      Lead.countDocuments({
        ...assignedMatch,
        $or: [
          { leadStatus: { $in: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'] } },
          { subStatus: { $regex: /enrolled/i } },
        ],
      }),
    ])

    const contactRate = assignedCount > 0 ? Math.round((contactedCount / assignedCount) * 100) : 0
    const conversionRate = assignedCount > 0 ? Math.round((enrolledCount / assignedCount) * 100) : 0

    // 1. Success Status Report (Assigned leads only — System Pool excluded from reports)
    const successStatusReport = [
      {
        status: 'Contacted (Engaged)',
        count: contactedCount,
        percentage: totalLeads > 0 ? Math.round((contactedCount / totalLeads) * 100) : 0,
        color: '#10b981',
        type: 'success',
      },
      {
        status: 'Enrolled / Won',
        count: enrolledCount,
        percentage: totalLeads > 0 ? Math.round((enrolledCount / totalLeads) * 100) : 0,
        color: '#059669',
        type: 'conversion',
      },
      {
        status: 'Not Contacted (Pending Outreach)',
        count: notContactedCount,
        percentage: totalLeads > 0 ? Math.round((notContactedCount / totalLeads) * 100) : 0,
        color: '#f59e0b',
        type: 'pending',
      },
    ]

    // 2. Current Stage Report (Assigned leads only)
    const stageAgg = await Lead.aggregate([
      { $match: assignedMatch },
      {
        $group: {
          _id: '$subStatus',
          count: { $sum: 1 },
          parentStatus: { $first: '$status' },
          assignmentStatus: { $first: '$assignmentStatus' },
          totalAttempts: { $sum: '$callAttempts' },
        },
      },
      { $sort: { count: -1 } },
    ])

    const stageReport = stageAgg.map(s => {
      const stageName = s._id || 'Unassigned / New'
      let stageCategory = 'In Progress'
      let stageColor = '#0284c7'

      if (stageName.includes('Enrolled') || stageName.includes('Won')) {
        stageCategory = 'Converted / Won'
        stageColor = '#059669'
      } else if (stageName.includes('Interested') || stageName.includes('Counseling') || stageName.includes('Brochure')) {
        stageCategory = 'High Intent Contacted'
        stageColor = '#10b981'
      } else if (stageName.includes('Ringing') || stageName.includes('Busy') || stageName.includes('Switched Off')) {
        stageCategory = 'Unreachable / Retry'
        stageColor = '#f59e0b'
      } else if (stageName.includes('Callback')) {
        stageCategory = 'Scheduled Follow-up'
        stageColor = '#ea580c'
      } else if (stageName.includes('Not Interested') || stageName.includes('Lost')) {
        stageCategory = 'Disqualified'
        stageColor = '#ef4444'
      } else if (stageName.includes('Pool')) {
        stageCategory = 'Ingested Pool'
        stageColor = '#8b5cf6'
      }

      return {
        stage: stageName,
        category: stageCategory,
        count: s.count,
        percentage: totalLeads > 0 ? Math.round((s.count / totalLeads) * 100) : 0,
        avgAttempts: s.count > 0 ? (s.totalAttempts / s.count).toFixed(1) : 0,
        color: stageColor,
      }
    })

    // 3. Reps Leaderboard & Quick Snapshot (includes Manage-Only Managers as Team-Based Snapshots + Monthly Incentives)
    const [allStaffReps, allGroups, paidLeadsForIncentives] = await Promise.all([
      User.find({
        role: { $in: ['sales', 'manager'] },
        active: { $ne: false },
      }).lean(),
      CounselorGroup.find({}).lean(),
      Lead.find({
        assignmentStatus: 'ASSIGNED',
        $or: [
          { paidAmount: { $gt: 0 } },
          { 'paymentReceipts.0': { $exists: true } },
          { leadStatus: { $in: BUSINESS_STATUSES } },
        ],
      })
        .select('fullName phone businessProgramName courseProgram leadStatus assignedTo groupId courseFees agreedAmount discountAmount paidAmount paymentReceipts milestoneHistory updatedAt createdAt')
        .lean(),
    ])

    // Evaluate every lead's strict monthly/period paid & incentive eligibility
    const evaluatedLeads = paidLeadsForIncentives.map(l =>
      evaluateLeadIncentive(l, {
        start: dateWindow.start,
        end: dateWindow.end,
        ...incentiveConfig,
      })
    )

    const groupByManagerId = new Map()
    allGroups.forEach(g => {
      if (g.managerId) groupByManagerId.set(String(g.managerId), g)
    })

    const repsReport = await Promise.all(
      allStaffReps.map(async rep => {
        const repId = rep._id
        const repIdStr = repId.toString()
        const isManageOnly = Boolean(rep.isGroupManager || rep.role === 'manager') && rep.receiveLeads === false
        const managedGroup = groupByManagerId.get(repIdStr) || null
        const teamMemberIdStrs = managedGroup
          ? Array.from(new Set((managedGroup.memberIds || []).map(String)))
          : []
        const teamMemberObjIds = teamMemberIdStrs
          .filter(id => mongoose.Types.ObjectId.isValid(id))
          .map(id => new mongoose.Types.ObjectId(id))

        // For Manage-Only managers, scope their snapshot to their managed team!
        const repMatch = isManageOnly && teamMemberIdStrs.length > 0
          ? {
              $or: [
                { 'assignedTo.repId': { $in: teamMemberObjIds } },
                { 'assignedTo.repId': { $in: teamMemberIdStrs } },
              ],
              ...dateFilter,
            }
          : {
              $or: [{ 'assignedTo.repId': repId }, { 'assignedTo.repId': repIdStr }],
              ...dateFilter,
            }

        const [repAssigned, repActive, repContacted, repNotContacted, repEnrolled, attemptsAgg, admissionAgg] =
          await Promise.all([
            Lead.countDocuments(repMatch),
            Lead.countDocuments({
              ...repMatch,
              leadStatus: { $nin: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS', 'LOST', 'NON PROSPECT'] },
              isDropped: { $ne: true },
              isCompleted: { $ne: true },
              isCycleEnded: { $ne: true },
            }),
            Lead.countDocuments({ ...repMatch, status: 'Contacted' }),
            Lead.countDocuments({ ...repMatch, status: 'Not Contacted' }),
            Lead.countDocuments({ ...repMatch, subStatus: { $regex: /enrolled/i } }),
            Lead.aggregate([
              { $match: repMatch },
              { $group: { _id: null, totalAttempts: { $sum: '$callAttempts' } } },
            ]),
            Lead.aggregate([
              {
                $match: {
                  ...repMatch,
                  leadStatus: { $in: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'] },
                },
              },
              {
                $group: {
                  _id: null,
                  admissionCount: { $sum: 1 },
                  admissionTurnover: { $sum: { $ifNull: ['$courseFees', 0] } },
                  admissionRevenue: { $sum: { $ifNull: ['$paidAmount', 0] } },
                },
              },
            ]),
          ])

        const totalAttempts = attemptsAgg[0]?.totalAttempts || 0
        const avgAttempts = repAssigned > 0 ? (totalAttempts / repAssigned).toFixed(1) : 0
        const adm = admissionAgg[0] || { admissionCount: 0, admissionTurnover: 0, admissionRevenue: 0 }

        // Compute incentive metrics:
        // Strictly separate Own 10% vs Team 5% for ALL managers (Manage-Only AND Sales + Manager):
        // - Own 10% = manager's own eligible leads (including manual self-assigned leads for Manage-Only)
        // - Team 5% = team members' eligible leads ONLY (excluding manager's own leads)
        const teamOnlyIdSet = new Set(teamMemberIdStrs.filter(id => id !== repIdStr))

        const ownEvalAll = evaluatedLeads.filter(e => e.assignedRepId === repIdStr)
        const teamOnlyEvalAll = managedGroup
          ? evaluatedLeads.filter(e => teamOnlyIdSet.has(e.assignedRepId))
          : []

        const ownEligibleLeads = ownEvalAll.filter(e => e.isEligible)
        const teamOnlyEligibleLeads = teamOnlyEvalAll.filter(e => e.isEligible)
        const eligibleLeads = managedGroup ? [...ownEligibleLeads, ...teamOnlyEligibleLeads] : ownEligibleLeads

        const targetScopeAll = managedGroup ? [...ownEvalAll, ...teamOnlyEvalAll] : ownEvalAll
        const inProgressLeads = targetScopeAll.filter(
          e => !e.isEligible && !e.alreadyUnlockedEarlier && e.cumulativeAtEnd > 0
        )

        const ownEligibleAmount = ownEligibleLeads.reduce((s, e) => s + e.eligibleAmount, 0)
        const teamEligibleAmount = teamOnlyEligibleLeads.reduce((s, e) => s + e.eligibleAmount, 0)

        const eligibleAmount = managedGroup ? ownEligibleAmount + teamEligibleAmount : ownEligibleAmount
        const inProgressPaid = inProgressLeads.reduce((s, e) => s + e.cumulativeAtEnd, 0)

        const commissionEarned = Math.round((ownEligibleAmount * incentiveConfig.salesCommissionPct) / 100)
        const managerCommissionEarned = managedGroup
          ? Math.round((teamEligibleAmount * incentiveConfig.managerCommissionPct) / 100)
          : 0

        const eligibleLeadsList = eligibleLeads.map(e => ({
          leadId: e.leadId,
          fullName: e.fullName,
          phone: e.phone,
          courseProgram: e.courseProgram,
          leadStatus: e.leadStatus,
          assignedRepName: e.assignedRepName,
          isOwnLead: e.assignedRepId === repIdStr,
          courseFees: e.courseFees,
          agreedAmount: e.agreedAmount,
          discountAmount: e.discountAmount,
          balanceDue: e.balanceDue,
          lifetimePaid: e.lifetimePaid,
          periodPaid: e.eligibleAmount,
          lastPaidDate: e.lastPaidDate,
          transactions: e.transactions || [],
        }))

        const completableLeadsList = targetScopeAll
          .filter(
            e =>
              !e.isEligible &&
              !e.alreadyUnlockedEarlier &&
              (e.cumulativeAtEnd > 0 || BUSINESS_STATUSES.includes(e.leadStatus))
          )
          .sort((a, b) => (b.progressPct - a.progressPct) || (b.cumulativeAtEnd - a.cumulativeAtEnd))
          .map(e => {
            const isOwn = e.assignedRepId === repIdStr
            const pct = isOwn ? incentiveConfig.salesCommissionPct : incentiveConfig.managerCommissionPct
            return {
              leadId: e.leadId,
              fullName: e.fullName,
              phone: e.phone,
              courseProgram: e.courseProgram,
              leadStatus: e.leadStatus,
              assignedRepName: e.assignedRepName,
              courseFees: e.courseFees,
              agreedAmount: e.agreedAmount,
              balanceDue: e.balanceDue,
              lifetimePaid: e.lifetimePaid,
              periodPaid: e.cumulativeAtEnd,
              progressPct: e.progressPct,
              remainingToUnlock: e.remainingToUnlock,
              potentialUnlockIncentive: Math.round((incentiveConfig.thresholdAmount * pct) / 100),
            }
          })

        // Progress % toward unlocking incentive
        let progressPct = 0
        let remainingToNextUnlock = incentiveConfig.thresholdAmount
        if (inProgressLeads.length > 0) {
          const closest = [...inProgressLeads].sort((a, b) => b.progressPct - a.progressPct)[0]
          progressPct = closest.progressPct
          remainingToNextUnlock = closest.remainingToUnlock
        } else if (eligibleLeads.length > 0) {
          progressPct = 100
          remainingToNextUnlock = 0
        }

        return {
          id: repIdStr,
          name: rep.name,
          role: rep.title || rep.role,
          avatar: rep.avatar,
          specialty: isManageOnly && managedGroup ? `Team Manager • ${managedGroup.name}` : rep.specialty,
          isGroupManager: Boolean(rep.isGroupManager || rep.role === 'manager'),
          receiveLeads: rep.receiveLeads !== false,
          isTeamSnapshot: isManageOnly,
          teamName: managedGroup?.name || '',
          assignedCount: repAssigned,
          activeCount: repActive,
          contactedCount: repContacted,
          notContactedCount: repNotContacted,
          enrolledCount: repEnrolled,
          contactRate: repAssigned > 0 ? Math.round((repContacted / repAssigned) * 100) : 0,
          avgCallAttempts: Number(avgAttempts),
          admissionCount: adm.admissionCount || 0,
          admissionTurnover: adm.admissionTurnover || 0,
          admissionRevenue: adm.admissionRevenue || 0,
          eligibleAmount,
          eligibleLeadsCount: eligibleLeads.length,
          eligibleLeadsList,
          completableLeadsList,
          inProgressLeadsCount: inProgressLeads.length,
          inProgressPaid,
          commissionEarned,
          ownEligibleAmount,
          teamEligibleAmount,
          managerCommissionEarned,
          totalCommissionEarned: commissionEarned + managerCommissionEarned,
          progressPct,
          remainingToNextUnlock,
        }
      })
    )

    // 4. Campaign Attribution Aggregation (Assigned leads only)
    const campaignAgg = await Lead.aggregate([
      { $match: assignedMatch },
      {
        $group: {
          _id: '$campaignName',
          total: { $sum: 1 },
          contacted: {
            $sum: { $cond: [{ $eq: ['$status', 'Contacted'] }, 1, 0] },
          },
          enrolled: {
            $sum: { $cond: [{ $regexMatch: { input: '$subStatus', regex: /enrolled/i } }, 1, 0] },
          },
        },
      },
      { $sort: { total: -1 } },
    ])

    const campaignReport = campaignAgg.map(c => ({
      name: c._id || 'General Meta Campaign',
      total: c.total,
      contacted: c.contacted,
      enrolled: c.enrolled,
      contactRate: c.total > 0 ? Math.round((c.contacted / c.total) * 100) : 0,
    }))

    // 5. Platform Split (Instagram vs Facebook - Assigned leads only)
    const platformAgg = await Lead.aggregate([
      { $match: assignedMatch },
      { $group: { _id: '$platform', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ])
    const platformReport = platformAgg.map(p => ({
      name: p._id || 'Meta Ads',
      count: p.count,
      percentage: totalLeads > 0 ? Math.round((p.count / totalLeads) * 100) : 0,
    }))

    // 6. Qualification Breakdown (Assigned leads only)
    const qualAgg = await Lead.aggregate([
      { $match: assignedMatch },
      { $group: { _id: '$qualification', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ])
    const qualificationReport = qualAgg.map(q => ({
      name: q._id || 'Other',
      count: q.count,
      percentage: totalLeads > 0 ? Math.round((q.count / totalLeads) * 100) : 0,
    }))

    // 7. Preferred Location / Saved District & State Demography Breakdown (Assigned leads only)
    const locationAgg = await Lead.aggregate([
      { $match: assignedMatch },
      {
        $addFields: {
          effectiveLocation: {
            $let: {
              vars: {
                d: { $trim: { input: { $ifNull: ['$district', ''] } } },
                os: { $trim: { input: { $ifNull: ['$otherState', ''] } } },
                pl: { $trim: { input: { $ifNull: ['$preferredLocation', ''] } } },
                st: { $trim: { input: { $ifNull: ['$state', ''] } } },
              },
              in: {
                $cond: [
                  { $and: [{ $ne: ['$$d', ''] }, { $ne: ['$$d', 'Other'] }] },
                  '$$d',
                  {
                    $cond: [
                      { $ne: ['$$os', ''] },
                      '$$os',
                      {
                        $cond: [
                          { $and: [{ $ne: ['$$pl', ''] }, { $ne: ['$$pl', 'Not Specified'] }] },
                          '$$pl',
                          {
                            $cond: [
                              { $and: [{ $ne: ['$$st', ''] }, { $ne: ['$$st', 'Other'] }] },
                              '$$st',
                              'Not Specified',
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
      {
        $group: {
          _id: {
            $cond: [
              {
                $regexMatch: {
                  input: '$effectiveLocation',
                  regex: /uae|dubai|abu dhabi|gcc|saudi/i,
                },
              },
              'UAE / GCC',
              {
                $cond: [
                  {
                    $regexMatch: {
                      input: '$effectiveLocation',
                      regex: /kochi|ernakulam|ekm/i,
                    },
                  },
                  'Kochi / Ernakulam',
                  '$effectiveLocation',
                ],
              },
            ],
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 15 },
    ])

    const locationReport = locationAgg.map(l => ({
      name: l._id || 'Not Specified',
      count: l.count,
      percentage: totalLeads > 0 ? Math.round((l.count / totalLeads) * 100) : 0,
    }))

    const businessAgg = await Lead.aggregate([
      { $match: { ...assignedMatch, leadStatus: { $in: BUSINESS_STATUSES } } },
      {
        $group: {
          _id: null,
          qualifiedCount: { $sum: { $cond: [{ $eq: ['$leadStatus', 'QUALIFIED BUSINESS'] }, 1, 0] } },
          convertedCount: { $sum: { $cond: [{ $eq: ['$leadStatus', 'CONVERTED BUSINESS'] }, 1, 0] } },
          onboardedCount: { $sum: { $cond: [{ $eq: ['$leadStatus', 'ONBOARDED BUSINESS'] }, 1, 0] } },
          businessTurnover: { $sum: { $ifNull: ['$courseFees', 0] } },
          salesRevenue: { $sum: { $ifNull: ['$paidAmount', 0] } },
          admissionCount: {
            $sum: {
              $cond: [{ $in: ['$leadStatus', ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']] }, 1, 0],
            },
          },
          admissionTurnover: {
            $sum: {
              $cond: [
                { $in: ['$leadStatus', ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']] },
                { $ifNull: ['$courseFees', 0] },
                0,
              ],
            },
          },
          admissionRevenue: {
            $sum: {
              $cond: [
                { $in: ['$leadStatus', ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']] },
                { $ifNull: ['$paidAmount', 0] },
                0,
              ],
            },
          },
        },
      },
    ])
    const bizSummary = businessAgg[0] || {
      qualifiedCount: 0,
      convertedCount: 0,
      onboardedCount: 0,
      businessTurnover: 0,
      salesRevenue: 0,
      admissionCount: 0,
      admissionTurnover: 0,
      admissionRevenue: 0,
    }

    const aggregateBusinessCount =
      (bizSummary.qualifiedCount || 0) +
      (bizSummary.convertedCount || 0) +
      (bizSummary.onboardedCount || 0)
    const leadConversionRate =
      assignedCount > 0 ? Number(((aggregateBusinessCount / assignedCount) * 100).toFixed(1)) : 0
    const businessConversionRate =
      aggregateBusinessCount > 0
        ? Number((((bizSummary.onboardedCount || 0) / aggregateBusinessCount) * 100).toFixed(1))
        : 0

    res.status(200).json({
      success: true,
      periodMeta: {
        period: dateWindow.period,
        label: dateWindow.label,
        monthKey: dateWindow.monthKey,
        daysLeftInMonth: dateWindow.daysLeftInMonth,
      },
      incentiveConfig,
      totalLeads,
      poolCount,
      newLeadCount,
      assignedCount,
      contactedCount,
      notContactedCount,
      nonConnectCount,
      nonProspectCount,
      hotCount,
      warmCount,
      coldCount,
      lostCount,
      enrolledCount,
      contactRate,
      conversionRate,
      aggregateBusinessCount,
      leadConversionRate,
      businessConversionRate,
      qualifiedCount: bizSummary.qualifiedCount,
      convertedCount: bizSummary.convertedCount,
      onboardedCount: bizSummary.onboardedCount,
      businessTurnover: bizSummary.businessTurnover,
      salesRevenueCount: aggregateBusinessCount,
      salesRevenue: bizSummary.salesRevenue,
      admissionCount: bizSummary.admissionCount || 0,
      admissionTurnover: bizSummary.admissionTurnover || 0,
      admissionRevenue: bizSummary.admissionRevenue || 0,
      successStatusReport,
      stageReport,
      repsReport,
      campaignReport,
      platformReport,
      qualificationReport,
      locationReport,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/advanced (ADMIN-ONLY)
/**
 * Resolves report scope for Admin vs Group Manager.
 * - Admin: full org visibility (allowedRepIds: null, allowedGroupIds: null)
 * - Group Manager: scoped strictly to their managed group(s) and team members
 */
async function resolveManagerReportScope(reqUser) {
  const isAdmin = reqUser?.role === 'admin' || reqUser?.role === 'marketing'
  const isManager = !isAdmin && (reqUser?.role === 'manager' || Boolean(reqUser?.isGroupManager))
  const callerId = String(reqUser?.id || reqUser?._id || '')

  if (isAdmin) {
    return { isAdmin: true, isManager: false, callerId, allowedRepIds: null, allowedGroupIds: null, managedGroups: [] }
  }

  if (isManager) {
    const allGroups = await CounselorGroup.find().populate('managerId', 'name email title').lean()
    const managedGroups = allGroups.filter(
      g =>
        (g.managerId && String(g.managerId._id || g.managerId) === callerId) ||
        (reqUser?.groupId && String(g._id) === String(reqUser.groupId))
    )
    const repSet = new Set([callerId])
    const groupIds = []
    for (const g of managedGroups) {
      groupIds.push(g._id.toString())
      if (g.managerId) repSet.add(String(g.managerId._id || g.managerId))
      for (const m of g.memberIds || []) {
        repSet.add(String(m._id || m))
      }
    }
    return {
      isAdmin: false,
      isManager: true,
      callerId,
      allowedRepIds: Array.from(repSet),
      allowedGroupIds: groupIds,
      managedGroups,
    }
  }

  return { isAdmin: false, isManager: false, callerId, allowedRepIds: [callerId], allowedGroupIds: [], managedGroups: [] }
}

function buildRepIdVariants(repIds = []) {
  const variants = []
  for (const rid of repIds) {
    variants.push(String(rid))
    if (mongoose.Types.ObjectId.isValid(rid)) variants.push(new mongoose.Types.ObjectId(rid))
  }
  return variants
}

// -------------------------------------------------------------
// GET /api/stats/advanced
// Hot / Warm / Cold Visual & Table Reports, 10-Status Lifecycle Funnel,
// Recyclable Lost Cycles, Business Value vs Paid Collection & Counselor Matrix
// -------------------------------------------------------------
export const getAdvancedReports = async (req, res) => {
  try {
    const scope = await resolveManagerReportScope(req.user)
    const {
      heatTier,
      leadStatus,
      repId,
      groupId,
      programName,
      period = 'current_month',
      fromDate,
      toDate,
      search,
      lostSearch,
      page,
      limit,
      recyclePage,
      recycleLimit,
      maxLostPage,
      maxLostLimit,
    } = req.query
    const settings = await getOrCreateCrmSettings()
    const maxLostCycles = settings.maxLostCycles || 3

    const heatPageNum = Math.max(1, parseInt(page) || 1)
    const heatPageSize = Math.max(1, parseInt(limit) || 30)
    const recPageNum = Math.max(1, parseInt(recyclePage) || 1)
    const recPageSize = Math.max(1, parseInt(recycleLimit) || 30)
    const maxLostPageNum = Math.max(1, parseInt(maxLostPage) || 1)
    const maxLostPageSize = Math.max(1, parseInt(maxLostLimit) || 30)

    // Exclude System Pool (UNASSIGNED) leads from all reports — System Pool appears only in Assign Pool tab
    const andConditions = [{ assignmentStatus: 'ASSIGNED' }]
    if (scope.allowedRepIds && scope.allowedRepIds.length > 0) {
      andConditions.push({ 'assignedTo.repId': { $in: buildRepIdVariants(scope.allowedRepIds) } })
    }
    const dateWindow = resolveIncentiveDateWindow({
      period: fromDate || toDate ? 'custom' : period,
      fromDate,
      toDate,
    })
    if (dateWindow.start || dateWindow.end) {
      const dateFilter = {}
      if (dateWindow.start) dateFilter.$gte = dateWindow.start
      if (dateWindow.end) dateFilter.$lte = dateWindow.end
      andConditions.push({ createdTime: dateFilter })
    }
    if (repId && repId !== 'All') {
      if (mongoose.Types.ObjectId.isValid(repId)) {
        andConditions.push({
          $or: [
            { 'assignedTo.repId': new mongoose.Types.ObjectId(repId) },
            { 'assignedTo.repId': repId },
          ],
        })
      } else {
        andConditions.push({ 'assignedTo.repId': repId })
      }
    }
    if (programName && programName !== 'All') {
      andConditions.push({
        $or: [
          { businessProgramName: programName },
          { courseProgram: programName },
        ],
      })
    }

    const baseFilter = andConditions.length > 0 ? { $and: andConditions } : {}
    const allLeads = await Lead.find(baseFilter).sort({ updatedAt: -1 }).lean()
    const total = allLeads.length

    // Normalize legacy leads on the fly so every lead has a valid leadStatus & heatTier
    const normalizedLeads = allLeads.map(l => {
      const statusVal = l.leadStatus || 'NEW LEAD'
      const heat = statusVal === 'NON PROSPECT' ? null : (l.heatTier || deriveHeatTierFromStatus(statusVal))
      return {
        ...l,
        id: l._id.toString(),
        leadStatus: statusVal,
        heatTier: heat,
        cycleNumber: l.cycleNumber || 1,
        lostCycleCount: l.lostCycleCount || 0,
        stepsCount: Array.isArray(l.steps) ? l.steps.length : 0,
      }
    })

    // 1. Hot / Warm / Cold Summary & Category Breakdown (ADMIN-ONLY)
    const heatBuckets = {
      HOT: { tier: 'HOT', label: 'Hot Leads (Positive / Business)', count: 0, color: '#ef4444', bg: '#fef2f2', categories: {} },
      WARM: { tier: 'WARM', label: 'Warm Leads (Moderate / Follow-up)', count: 0, color: '#f59e0b', bg: '#fffbeb', categories: {} },
      COLD: { tier: 'COLD', label: 'Cold Leads (Low / Non-Connect / Lost)', count: 0, color: '#3b82f6', bg: '#eff6ff', categories: {} },
      UNCLASSIFIED: { tier: 'UNCLASSIFIED', label: 'Unclassified (New Leads / Non-Prospect)', count: 0, color: '#64748b', bg: '#f8fafc', categories: {} },
    }

    // 2. 10-Status Lifecycle Funnel
    const statusCounts = {}
    for (const s of LEAD_STATUSES) {
      statusCounts[s] = { status: s, count: 0, heatTier: deriveHeatTierFromStatus(s) }
    }

    // 3. Lost & Recycle Analytics
    let recyclableLostCount = 0
    let permanentlyLostCount = 0
    let recoveredFromLostCount = 0
    const lostReasonMap = {}
    const lostCycleDist = {}
    const recyclableLostLeads = []
    const maxLostLeads = []

    // 4. Financial Report (Business Value = courseFees vs Actual Collected = paidAmount)
    let totalBusinessValue = 0
    let totalPaidAmount = 0
    const milestoneFinance = {
      'QUALIFIED BUSINESS': { status: 'QUALIFIED BUSINESS', count: 0, businessValue: 0, paidAmount: 0 },
      'CONVERTED BUSINESS': { status: 'CONVERTED BUSINESS', count: 0, businessValue: 0, paidAmount: 0 },
      'ONBOARDED BUSINESS': { status: 'ONBOARDED BUSINESS', count: 0, businessValue: 0, paidAmount: 0 },
    }
    const programFinanceMap = {}
    const campaignFinanceMap = {}

    for (const lead of normalizedLeads) {
      const bucketKey = lead.heatTier && heatBuckets[lead.heatTier] ? lead.heatTier : 'UNCLASSIFIED'
      heatBuckets[bucketKey].count++
      const catLabel = lead.selectedCategoryLabel || lead.leadStatus || 'New Lead'
      heatBuckets[bucketKey].categories[catLabel] = (heatBuckets[bucketKey].categories[catLabel] || 0) + 1

      if (statusCounts[lead.leadStatus]) {
        statusCounts[lead.leadStatus].count++
      }

      // Lost cycle stats
      if (lead.lostCycleCount > 0) {
        const cycleKey = `Cycle ${lead.lostCycleCount}`
        lostCycleDist[cycleKey] = (lostCycleDist[cycleKey] || 0) + 1
        if (lead.leadStatus !== 'LOST') {
          recoveredFromLostCount++
        }
      }
      if (lead.leadStatus === 'LOST') {
        const reason = lead.lostReason || lead.droppedReason || 'Unspecified'
        lostReasonMap[reason] = (lostReasonMap[reason] || 0) + 1
        const lostRow = {
          id: lead.id,
          metaLeadId: lead.metaLeadId || '',
          fullName: lead.fullName,
          phone: lead.phone,
          email: lead.email,
          courseProgram: lead.courseProgram || lead.businessProgramName || '',
          courseVariant: lead.courseVariant || lead.businessProgramVariant || '',
          lostReason: reason,
          lostCycleCount: lead.lostCycleCount,
          maxLostCycles,
          cycleNumber: lead.cycleNumber,
          assignedTo: lead.assignedTo,
          lastLostBy: lead.lastLostBy || (lead.assignedTo?.repName ? { repId: lead.assignedTo.repId, repName: lead.assignedTo.repName, lostAt: lead.updatedAt } : null),
          updatedAt: lead.updatedAt,
          stepsCount: lead.stepsCount,
        }
        if (lead.lostCycleCount < maxLostCycles && !lead.isCycleEnded) {
          recyclableLostCount++
          recyclableLostLeads.push(lostRow)
        } else {
          permanentlyLostCount++
          maxLostLeads.push(lostRow)
        }
      }

      // Financial aggregation (for business statuses, or any lead with recorded financial value)
      const isBusiness = BUSINESS_STATUSES.includes(lead.leadStatus)
      const fees = Number(lead.courseFees) || 0
      const paid = Number(lead.paidAmount) || 0
      if (isBusiness) {
        totalBusinessValue += fees
        totalPaidAmount += paid
        milestoneFinance[lead.leadStatus].count++
        milestoneFinance[lead.leadStatus].businessValue += fees
        milestoneFinance[lead.leadStatus].paidAmount += paid

        const prog = lead.businessProgramName || lead.courseProgram || 'Unassigned Program'
        if (!programFinanceMap[prog]) {
          programFinanceMap[prog] = { program: prog, count: 0, businessValue: 0, paidAmount: 0 }
        }
        programFinanceMap[prog].count++
        programFinanceMap[prog].businessValue += fees
        programFinanceMap[prog].paidAmount += paid

        const camp = lead.campaignName || 'Direct / Manual'
        if (!campaignFinanceMap[camp]) {
          campaignFinanceMap[camp] = { campaign: camp, totalLeads: 0, businessCount: 0, businessValue: 0, paidAmount: 0 }
        }
        campaignFinanceMap[camp].businessCount++
        campaignFinanceMap[camp].businessValue += fees
        campaignFinanceMap[camp].paidAmount += paid
      }

      // Track total leads per campaign too
      const campName = lead.campaignName || 'Direct / Manual'
      if (!campaignFinanceMap[campName]) {
        campaignFinanceMap[campName] = { campaign: campName, totalLeads: 0, businessCount: 0, businessValue: 0, paidAmount: 0 }
      }
      campaignFinanceMap[campName].totalLeads++
    }

    const classifiedTotal = heatBuckets.HOT.count + heatBuckets.WARM.count + heatBuckets.COLD.count
    const heatSummary = ['HOT', 'WARM', 'COLD', 'UNCLASSIFIED'].map(k => {
      const b = heatBuckets[k]
      return {
        tier: b.tier,
        label: b.label,
        count: b.count,
        percentageOfAll: total > 0 ? Math.round((b.count / total) * 100) : 0,
        percentageOfClassified:
          k !== 'UNCLASSIFIED' && classifiedTotal > 0 ? Math.round((b.count / classifiedTotal) * 100) : 0,
        color: b.color,
        bg: b.bg,
        categoryBreakdown: Object.entries(b.categories)
          .map(([category, count]) => ({ category, count }))
          .sort((a, b2) => b2.count - a.count),
      }
    })

    const matchesLeadQuery = (row, rawQuery) => {
      const q = String(rawQuery || '').trim().toLowerCase()
      if (!q) return true
      const cleanId = q.startsWith('#') ? q.slice(1).trim() : q
      const idStr = String(row.id || row._id || '').toLowerCase()
      const metaIdStr = String(row.metaLeadId || '').toLowerCase()
      return (
        (row.fullName || '').toLowerCase().includes(q) ||
        (row.phone || '').toLowerCase().includes(q) ||
        (row.email || '').toLowerCase().includes(q) ||
        (cleanId && (idStr.includes(cleanId) || metaIdStr.includes(cleanId))) ||
        (row.courseProgram || '').toLowerCase().includes(q) ||
        (row.courseVariant || '').toLowerCase().includes(q) ||
        (row.selectedCategoryLabel || '').toLowerCase().includes(q) ||
        (row.assignedTo?.repName || '').toLowerCase().includes(q) ||
        (row.lastLostBy?.repName || '').toLowerCase().includes(q) ||
        (row.lostReason || '').toLowerCase().includes(q) ||
        (row.businessProgramName || '').toLowerCase().includes(q)
      )
    }

    // 5. Filterable Hot / Warm / Cold Table Rows
    let tableLeads = normalizedLeads
    if (heatTier && heatTier !== 'All') {
      tableLeads = tableLeads.filter(l => (l.heatTier || 'UNCLASSIFIED') === heatTier)
    }
    if (leadStatus && leadStatus !== 'All') {
      tableLeads = tableLeads.filter(l => l.leadStatus === leadStatus)
    }
    if (search && search.trim()) {
      tableLeads = tableLeads.filter(l => matchesLeadQuery(l, search))
    }

    const heatTableTotal = tableLeads.length
    const heatTableTotalPages = Math.max(1, Math.ceil(heatTableTotal / heatPageSize))
    const heatPagedLeads = tableLeads.slice(
      (heatPageNum - 1) * heatPageSize,
      heatPageNum * heatPageSize
    )

    const heatTableRows = heatPagedLeads.map(l => ({
      id: l.id,
      metaLeadId: l.metaLeadId || '',
      fullName: l.fullName,
      phone: l.phone,
      email: l.email,
      courseProgram: l.courseProgram || l.businessProgramName || '',
      courseVariant: l.courseVariant || l.businessProgramVariant || '',
      heatTier: l.heatTier || 'UNCLASSIFIED',
      leadStatus: l.leadStatus,
      selectedCategoryLabel: l.selectedCategoryLabel || l.subStatus || l.leadStatus,
      assignedRepName: l.assignedTo?.repName || 'Unassigned (Pool)',
      assignmentStatus: l.assignmentStatus,
      cycleNumber: l.cycleNumber,
      lostCycleCount: l.lostCycleCount,
      lostReason: l.lostReason || '',
      isCycleEnded: Boolean(l.isCycleEnded),
      canRecycle: Boolean(l.canRecycle),
      businessProgramName: l.businessProgramName || '',
      courseFees: l.courseFees ?? null,
      paidAmount: l.paidAmount ?? null,
      stepsCount: l.stepsCount,
      lastStepAt: l.steps?.length ? l.steps[l.steps.length - 1].timestamp : l.updatedAt,
      createdAt: l.createdAt,
    }))

    // Backend pagination + optional search for Recyclable Lost Leads & Max-Limit Lost Leads tables
    const filteredRecyclableLost =
      lostSearch && lostSearch.trim()
        ? recyclableLostLeads.filter(l => matchesLeadQuery(l, lostSearch))
        : recyclableLostLeads
    const recycleTotal = filteredRecyclableLost.length
    const recycleTotalPages = Math.max(1, Math.ceil(recycleTotal / recPageSize))
    const pagedRecyclableLeads = filteredRecyclableLost.slice(
      (recPageNum - 1) * recPageSize,
      recPageNum * recPageSize
    )

    const filteredMaxLost =
      lostSearch && lostSearch.trim()
        ? maxLostLeads.filter(l => matchesLeadQuery(l, lostSearch))
        : maxLostLeads
    const maxLostTotal = filteredMaxLost.length
    const maxLostTotalPages = Math.max(1, Math.ceil(maxLostTotal / maxLostPageSize))
    const pagedMaxLostLeads = filteredMaxLost.slice(
      (maxLostPageNum - 1) * maxLostPageSize,
      maxLostPageNum * maxLostPageSize
    )

    // 6. Counselor Performance Matrix (excludes Manage-Only Group Managers with receiveLeads: false)
    const [allSalesRepsRaw, allCounselorGroupsRaw] = await Promise.all([
      User.find({ role: { $in: ['sales', 'manager'] }, receiveLeads: { $ne: false } }).lean(),
      CounselorGroup.find().populate('managerId', 'name email title').lean(),
    ])
    const salesReps = scope.allowedRepIds
      ? allSalesRepsRaw.filter(r => scope.allowedRepIds.includes(r._id.toString()))
      : allSalesRepsRaw
    const counselorGroups = scope.allowedGroupIds
      ? allCounselorGroupsRaw.filter(g => scope.allowedGroupIds.includes(g._id.toString()))
      : allCounselorGroupsRaw
    const counselorMatrix = salesReps.map(rep => {
      const repIdStr = rep._id.toString()
      const repLeads = normalizedLeads.filter(
        l => l.assignedTo?.repId && String(l.assignedTo.repId) === repIdStr
      )
      const hot = repLeads.filter(l => l.heatTier === 'HOT').length
      const warm = repLeads.filter(l => l.heatTier === 'WARM').length
      const cold = repLeads.filter(l => l.heatTier === 'COLD').length
      const qualified = repLeads.filter(l => l.leadStatus === 'QUALIFIED BUSINESS').length
      const converted = repLeads.filter(l => l.leadStatus === 'CONVERTED BUSINESS').length
      const onboarded = repLeads.filter(l => l.leadStatus === 'ONBOARDED BUSINESS').length
      const nonProspect = repLeads.filter(l => l.leadStatus === 'NON PROSPECT').length
      const nonConnect = repLeads.filter(l => l.leadStatus === 'NON-CONNECT').length
      const lost = repLeads.filter(l => l.leadStatus === 'LOST').length
      const totalSteps = repLeads.reduce((sum, l) => sum + (l.stepsCount || 0), 0)
      const businessValue = repLeads
        .filter(l => BUSINESS_STATUSES.includes(l.leadStatus))
        .reduce((sum, l) => sum + (Number(l.courseFees) || 0), 0)
      const paidCollection = repLeads
        .filter(l => BUSINESS_STATUSES.includes(l.leadStatus))
        .reduce((sum, l) => sum + (Number(l.paidAmount) || 0), 0)
      const admissionLeads = repLeads.filter(l =>
        ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'].includes(l.leadStatus)
      )
      const admissionCount = admissionLeads.length
      const admissionTurnover = admissionLeads.reduce((sum, l) => sum + (Number(l.courseFees) || 0), 0)
      const admissionRevenue = admissionLeads.reduce((sum, l) => sum + (Number(l.paidAmount) || 0), 0)

      return {
        id: repIdStr,
        name: rep.name,
        title: rep.title || 'Admissions Counselor',
        active: rep.active !== false,
        disabledAt: rep.disabledAt || null,
        totalAssigned: repLeads.length,
        hot,
        warm,
        cold,
        nonConnect,
        nonProspect,
        lost,
        qualified,
        converted,
        onboarded,
        totalSteps,
        businessValue,
        paidCollection,
        pendingBalance: Math.max(0, businessValue - paidCollection),
        admissionCount,
        admissionTurnover,
        admissionRevenue,
        admissionPending: Math.max(0, admissionTurnover - admissionRevenue),
        conversionRate:
          repLeads.length > 0 ? Math.round(((converted + onboarded) / repLeads.length) * 100) : 0,
      }
    })

    // 7. Group-Wise Report (All CounselorGroups + Ungrouped Direct Counselors + System Pool)
    const groupedLeadIds = new Set()
    const buildGroupStats = (id, name, managerName, memberCount, groupLeads, isSystemBucket = false) => {
      const hot = groupLeads.filter(l => l.heatTier === 'HOT').length
      const warm = groupLeads.filter(l => l.heatTier === 'WARM').length
      const cold = groupLeads.filter(l => l.heatTier === 'COLD').length
      const newLeads = groupLeads.filter(l => l.leadStatus === 'NEW LEAD').length
      const nonConnect = groupLeads.filter(l => l.leadStatus === 'NON-CONNECT').length
      const nonProspect = groupLeads.filter(l => l.leadStatus === 'NON PROSPECT').length
      const lost = groupLeads.filter(l => l.leadStatus === 'LOST').length
      const qualified = groupLeads.filter(l => l.leadStatus === 'QUALIFIED BUSINESS').length
      const converted = groupLeads.filter(l => l.leadStatus === 'CONVERTED BUSINESS').length
      const onboarded = groupLeads.filter(l => l.leadStatus === 'ONBOARDED BUSINESS').length
      const totalSteps = groupLeads.reduce((sum, l) => sum + (l.stepsCount || 0), 0)
      const businessValue = groupLeads
        .filter(l => BUSINESS_STATUSES.includes(l.leadStatus))
        .reduce((sum, l) => sum + (Number(l.courseFees) || 0), 0)
      const paidCollection = groupLeads
        .filter(l => BUSINESS_STATUSES.includes(l.leadStatus))
        .reduce((sum, l) => sum + (Number(l.paidAmount) || 0), 0)

      return {
        id,
        groupName: name,
        managerName: managerName || '—',
        memberCount,
        isSystemBucket,
        totalLeads: groupLeads.length,
        newLeads,
        hot,
        warm,
        cold,
        nonConnect,
        nonProspect,
        lost,
        qualified,
        converted,
        onboarded,
        totalSteps,
        businessValue,
        paidCollection,
        pendingBalance: Math.max(0, businessValue - paidCollection),
        conversionRate:
          groupLeads.length > 0
            ? Math.round(((converted + onboarded) / groupLeads.length) * 100)
            : 0,
      }
    }

    const groupReport = counselorGroups.map(grp => {
      const grpIdStr = grp._id.toString()
      const memberSet = new Set((grp.memberIds || []).map(m => String(m)))
      if (grp.managerId?._id) memberSet.add(String(grp.managerId._id))

      const matched = normalizedLeads.filter(l => {
        const directGroupMatch = l.groupId && String(l.groupId) === grpIdStr
        const memberMatch = l.assignedTo?.repId && memberSet.has(String(l.assignedTo.repId))
        return directGroupMatch || memberMatch
      })
      matched.forEach(l => groupedLeadIds.add(l.id))

      return buildGroupStats(
        grpIdStr,
        grp.name,
        grp.managerId?.name || 'Unassigned',
        (grp.memberIds || []).length,
        matched,
        false
      )
    })

    const ungroupedAssigned = normalizedLeads.filter(
      l => l.assignmentStatus === 'ASSIGNED' && !groupedLeadIds.has(l.id)
    )
    if (ungroupedAssigned.length > 0) {
      groupReport.push(
        buildGroupStats('ungrouped', 'Ungrouped / Direct Counselors', '—', 0, ungroupedAssigned, true)
      )
    }

    res.status(200).json({
      success: true,
      policy: {
        maxLostCycles,
        lostRecycleMode: settings.lostRecycleMode,
        requireBusinessFields: settings.requireBusinessFields,
      },
      totals: {
        totalLeads: total,
        classifiedTotal,
        hotCount: heatBuckets.HOT.count,
        warmCount: heatBuckets.WARM.count,
        coldCount: heatBuckets.COLD.count,
        unclassifiedCount: heatBuckets.UNCLASSIFIED.count,
        cycleEndedCount: normalizedLeads.filter(l => l.isCycleEnded).length,
        activeCycleCount: normalizedLeads.filter(l => !l.isCycleEnded).length,
      },
      heatSummary,
      heatTableRows,
      heatPagination: {
        page: heatPageNum,
        limit: heatPageSize,
        total: heatTableTotal,
        totalPages: heatTableTotalPages,
      },
      lifecycleFunnel: LEAD_STATUSES.map(s => ({
        status: s,
        count: statusCounts[s].count,
        percentage: total > 0 ? Math.round((statusCounts[s].count / total) * 100) : 0,
        heatTier: statusCounts[s].heatTier,
      })),
      lostCycleReport: {
        maxLostCycles,
        recyclableCount: recyclableLostCount,
        permanentlyLostCount,
        recoveredFromLostCount,
        lostReasons: Object.entries(lostReasonMap)
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count),
        cycleDistribution: Object.entries(lostCycleDist).map(([cycle, count]) => ({ cycle, count })),
        recyclableLeads: pagedRecyclableLeads,
        pagination: {
          page: recPageNum,
          limit: recPageSize,
          total: recycleTotal,
          totalPages: recycleTotalPages,
        },
        maxLostLeads: pagedMaxLostLeads,
        maxLostPagination: {
          page: maxLostPageNum,
          limit: maxLostPageSize,
          total: maxLostTotal,
          totalPages: maxLostTotalPages,
        },
      },
      financialReport: {
        totalBusinessValue,
        totalPaidAmount,
        totalPendingBalance: Math.max(0, totalBusinessValue - totalPaidAmount),
        collectionRate:
          totalBusinessValue > 0 ? Math.round((totalPaidAmount / totalBusinessValue) * 100) : 0,
        admissionCount:
          (milestoneFinance['CONVERTED BUSINESS']?.count || 0) +
          (milestoneFinance['ONBOARDED BUSINESS']?.count || 0),
        admissionTurnover:
          (milestoneFinance['CONVERTED BUSINESS']?.businessValue || 0) +
          (milestoneFinance['ONBOARDED BUSINESS']?.businessValue || 0),
        admissionRevenue:
          (milestoneFinance['CONVERTED BUSINESS']?.paidAmount || 0) +
          (milestoneFinance['ONBOARDED BUSINESS']?.paidAmount || 0),
        admissionPending: Math.max(
          0,
          (milestoneFinance['CONVERTED BUSINESS']?.businessValue || 0) +
            (milestoneFinance['ONBOARDED BUSINESS']?.businessValue || 0) -
            ((milestoneFinance['CONVERTED BUSINESS']?.paidAmount || 0) +
              (milestoneFinance['ONBOARDED BUSINESS']?.paidAmount || 0))
        ),
        byMilestone: Object.values(milestoneFinance).map(m => ({
          ...m,
          pendingBalance: Math.max(0, m.businessValue - m.paidAmount),
        })),
        byProgram: Object.values(programFinanceMap)
          .map(p => ({ ...p, pendingBalance: Math.max(0, p.businessValue - p.paidAmount) }))
          .sort((a, b) => b.businessValue - a.businessValue),
        byCampaign: Object.values(campaignFinanceMap)
          .map(c => ({ ...c, pendingBalance: Math.max(0, c.businessValue - c.paidAmount) }))
          .sort((a, b) => b.businessValue - a.businessValue),
      },
      counselorMatrix,
      groupReport,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/frd-reports (FRD Section 7: Business, Lead Conversion & Lead Status Reports)
// - Admin sees all counselors, teams, and Lead Status Report (HOT/WARM/COLD — Admin-Only)
// - Sales sees only their own (or managed team) Business Report (7.1) & Lead Conversion Report (7.2)
// -------------------------------------------------------------
export const getFrdReports = async (req, res) => {
  try {
    const scope = await resolveManagerReportScope(req.user)
    const isAdmin = scope.isAdmin
    const isManager = scope.isManager
    const hasFullReportTabs = isAdmin || isManager
    const callerId = scope.callerId
    const {
      period = 'till_date', // 'current_month' | 'till_date' | 'custom'
      fromDate = '',
      toDate = '',
      dateBasis = 'assignedAt', // 'assignedAt' | 'createdAt' | 'updatedAt'
      milestoneMode = 'current', // 'current' | 'ever_reached'
      repId = 'All',
      groupId = 'All',
      programName = 'All',
      source = 'All',
    } = req.query

    // Resolve date window
    let startDateObj = null
    let endDateObj = null
    if (period === 'current_month') {
      const now = new Date()
      startDateObj = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)
      endDateObj = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999)
    } else if (period === 'custom' && (fromDate || toDate)) {
      if (fromDate) startDateObj = new Date(`${fromDate}T00:00:00.000`)
      if (toDate) endDateObj = new Date(`${toDate}T23:59:59.999`)
    }

    const [allSalesRepsRaw, allCounselorGroupsRaw] = await Promise.all([
      User.find({ role: { $in: ['sales', 'manager'] }, receiveLeads: { $ne: false } }).sort({ active: -1, name: 1 }).lean(),
      CounselorGroup.find().populate('managerId', 'name email').lean(),
    ])

    const allSalesReps = scope.allowedRepIds
      ? allSalesRepsRaw.filter(r => scope.allowedRepIds.includes(r._id.toString()))
      : allSalesRepsRaw
    const counselorGroups = scope.allowedGroupIds
      ? allCounselorGroupsRaw.filter(g => scope.allowedGroupIds.includes(g._id.toString()))
      : allCounselorGroupsRaw

    // Determine visible reps based on role
    let scopedRepIds = null
    if (isManager) {
      scopedRepIds = scope.allowedRepIds
      if (groupId && groupId !== 'All') {
        const grp = counselorGroups.find(g => String(g._id) === String(groupId))
        if (grp) {
          const set = new Set((grp.memberIds || []).map(m => String(m)))
          if (grp.managerId?._id) set.add(String(grp.managerId._id))
          scopedRepIds = Array.from(set)
        }
      }
    } else if (!isAdmin) {
      scopedRepIds = [callerId]
    } else if (groupId && groupId !== 'All') {
      const grp = counselorGroups.find(g => String(g._id) === String(groupId))
      if (grp) {
        const set = new Set((grp.memberIds || []).map(m => String(m)))
        if (grp.managerId?._id) set.add(String(grp.managerId._id))
        scopedRepIds = Array.from(set)
      }
    }

    // Never include System Pool (UNASSIGNED) leads outside Assign Pool tab
    const andConditions = [{ assignmentStatus: 'ASSIGNED' }]

    if (scopedRepIds && scopedRepIds.length > 0) {
      andConditions.push({ 'assignedTo.repId': { $in: buildRepIdVariants(scopedRepIds) } })
    }

    if (hasFullReportTabs && repId && repId !== 'All') {
      if (mongoose.Types.ObjectId.isValid(repId)) {
        andConditions.push({
          $or: [
            { 'assignedTo.repId': new mongoose.Types.ObjectId(repId) },
            { 'assignedTo.repId': repId },
          ],
        })
      } else {
        andConditions.push({ 'assignedTo.repId': repId })
      }
    }

    if (programName && programName !== 'All') {
      andConditions.push({
        $or: [{ businessProgramName: programName }, { courseProgram: programName }],
      })
    }

    if (source && source !== 'All') {
      andConditions.push({
        $or: [{ platform: source }, { campaignName: source }],
      })
    }

    const rawAssignedLeads = await Lead.find(
      andConditions.length === 1 ? andConditions[0] : { $and: andConditions }
    )
      .select(
        'assignedTo initialAdvisor leadStatus heatTier courseProgram businessProgramName platform campaignName courseFees paidAmount overpaidFlag milestoneHistory steps createdAt updatedAt'
      )
      .lean()

    // Apply Date Basis filter cleanly (supports assignedTo.assignedAt with fallback to createdAt)
    const cohortLeads = rawAssignedLeads.filter(l => {
      if (!startDateObj && !endDateObj) return true
      let basisDate = l.createdAt
      if (dateBasis === 'assignedAt') {
        basisDate = l.assignedTo?.assignedAt || l.createdAt
      } else if (dateBasis === 'updatedAt') {
        basisDate = l.updatedAt || l.createdAt
      }
      const d = basisDate ? new Date(basisDate) : null
      if (!d || Number.isNaN(d.getTime())) return false
      if (startDateObj && d < startDateObj) return false
      if (endDateObj && d > endDateObj) return false
      return true
    })

    // Helper: check if lead reached a milestone (either current status or ever_reached)
    const hasReachedMilestone = (lead, targetStatus) => {
      const cur = lead.leadStatus || 'NEW LEAD'
      if (milestoneMode !== 'ever_reached') {
        return cur === targetStatus
      }
      if (cur === targetStatus) return true
      if (targetStatus === 'QUALIFIED BUSINESS' && lead.milestoneHistory?.qualifiedAt) return true
      if (targetStatus === 'CONVERTED BUSINESS' && lead.milestoneHistory?.convertedAt) return true
      if (targetStatus === 'ONBOARDED BUSINESS' && lead.milestoneHistory?.onboardedAt) return true
      if (Array.isArray(lead.steps) && lead.steps.some(s => s.newStatus === targetStatus)) return true
      return false
    }

    const roundPct = (num, den) => (den > 0 ? Number(((num / den) * 100).toFixed(1)) : 0)

    // Determine rows of users to report on
    const visibleReps = allSalesReps.filter(rep => {
      const idStr = rep._id.toString()
      if (scopedRepIds && !scopedRepIds.includes(idStr)) return false
      if (hasFullReportTabs && repId && repId !== 'All' && String(repId) !== idStr) return false
      return true
    })

    const businessReport = []
    const conversionReport = []
    const statusReport = []

    const kpiTotals = {
      leadsAllocated: cohortLeads.length,
      aggregateBusinessCount: 0,
      aggregateTurnover: 0,
      aggregateSalesRevenue: 0,
      qualifiedCount: 0,
      qualifiedTurnover: 0,
      qualifiedRevenue: 0,
      convertedCount: 0,
      convertedTurnover: 0,
      convertedRevenue: 0,
      onboardedCount: 0,
      onboardedTurnover: 0,
      onboardedRevenue: 0,
      admissionCount: 0,
      admissionTurnover: 0,
      admissionRevenue: 0,
      overpaidCount: 0,
    }

    for (const rep of visibleReps) {
      const repIdStr = rep._id.toString()
      const userLeads = cohortLeads.filter(
        l => l.assignedTo?.repId && String(l.assignedTo.repId) === repIdStr
      )
      const allocated = userLeads.length

      // Unique leads reaching ANY business milestone (counted ONCE per FRD 7.1 & 8)
      const aggBizLeads = userLeads.filter(
        l =>
          hasReachedMilestone(l, 'QUALIFIED BUSINESS') ||
          hasReachedMilestone(l, 'CONVERTED BUSINESS') ||
          hasReachedMilestone(l, 'ONBOARDED BUSINESS')
      )
      const aggCount = aggBizLeads.length
      const aggTurnover = aggBizLeads.reduce((s, l) => s + (Number(l.courseFees) || 0), 0)
      const aggRevenue = aggBizLeads.reduce((s, l) => s + (Number(l.paidAmount) || 0), 0)

      const qLeads = userLeads.filter(l => hasReachedMilestone(l, 'QUALIFIED BUSINESS'))
      const cLeads = userLeads.filter(l => hasReachedMilestone(l, 'CONVERTED BUSINESS'))
      const oLeads = userLeads.filter(l => hasReachedMilestone(l, 'ONBOARDED BUSINESS'))
      const admLeads = userLeads.filter(
        l =>
          hasReachedMilestone(l, 'CONVERTED BUSINESS') ||
          hasReachedMilestone(l, 'ONBOARDED BUSINESS')
      )

      const sumFees = arr => arr.reduce((s, l) => s + (Number(l.courseFees) || 0), 0)
      const sumPaid = arr => arr.reduce((s, l) => s + (Number(l.paidAmount) || 0), 0)

      const qTurnover = sumFees(qLeads)
      const qRevenue = sumPaid(qLeads)
      const cTurnover = sumFees(cLeads)
      const cRevenue = sumPaid(cLeads)
      const oTurnover = sumFees(oLeads)
      const oRevenue = sumPaid(oLeads)
      const admTurnover = sumFees(admLeads)
      const admRevenue = sumPaid(admLeads)

      kpiTotals.aggregateBusinessCount += aggCount
      kpiTotals.aggregateTurnover += aggTurnover
      kpiTotals.aggregateSalesRevenue += aggRevenue
      kpiTotals.qualifiedCount += qLeads.length
      kpiTotals.qualifiedTurnover += qTurnover
      kpiTotals.qualifiedRevenue += qRevenue
      kpiTotals.convertedCount += cLeads.length
      kpiTotals.convertedTurnover += cTurnover
      kpiTotals.convertedRevenue += cRevenue
      kpiTotals.onboardedCount += oLeads.length
      kpiTotals.onboardedTurnover += oTurnover
      kpiTotals.onboardedRevenue += oRevenue
      kpiTotals.admissionCount += admLeads.length
      kpiTotals.admissionTurnover += admTurnover
      kpiTotals.admissionRevenue += admRevenue
      kpiTotals.overpaidCount += userLeads.filter(l => l.overpaidFlag).length

      businessReport.push({
        userId: repIdStr,
        userName: rep.name,
        title: rep.title || 'Admissions Counselor',
        active: rep.active !== false,
        leadsAllocated: allocated,
        conversionRatio: roundPct(aggCount, allocated),
        businessConversionRatio: roundPct(oLeads.length, aggCount),
        aggregateCount: aggCount,
        aggregateTurnover: aggTurnover,
        aggregateSalesRevenue: aggRevenue,
        qualifiedCount: qLeads.length,
        qualifiedTurnover: qTurnover,
        qualifiedSalesRevenue: qRevenue,
        convertedCount: cLeads.length,
        convertedTurnover: cTurnover,
        convertedSalesRevenue: cRevenue,
        onboardedCount: oLeads.length,
        onboardedTurnover: oTurnover,
        onboardedSalesRevenue: oRevenue,
        admissionCount: admLeads.length,
        admissionTurnover: admTurnover,
        admissionSalesRevenue: admRevenue,
        admissionPending: Math.max(0, admTurnover - admRevenue),
      })

      conversionReport.push({
        userId: repIdStr,
        userName: rep.name,
        title: rep.title || 'Admissions Counselor',
        active: rep.active !== false,
        leadsAllocated: allocated,
        aggregateCount: aggCount,
        aggregateRatio: roundPct(aggCount, allocated),
        businessConversionRatio: roundPct(oLeads.length, aggCount),
        qualifiedCount: qLeads.length,
        qualifiedRatio: roundPct(qLeads.length, allocated),
        convertedCount: cLeads.length,
        convertedRatio: roundPct(cLeads.length, allocated),
        onboardedCount: oLeads.length,
        onboardedRatio: roundPct(oLeads.length, allocated),
      })

      // FRD 7.3 Lead Status Report — Admin & Group Manager (group-scoped for Managers)
      if (hasFullReportTabs) {
        const countByStatus = st => userLeads.filter(l => (l.leadStatus || 'NEW LEAD') === st).length
        const hotCount = countByStatus('HOT')
        const warmCount = countByStatus('WARM')
        const coldCount = countByStatus('COLD')
        const lostCount = countByStatus('LOST')
        const nonConnectCount = countByStatus('NON-CONNECT')
        const nonProspectCount = countByStatus('NON PROSPECT')
        const otherCount = Math.max(
          0,
          allocated - (hotCount + warmCount + coldCount + lostCount + nonConnectCount + nonProspectCount)
        )

        statusReport.push({
          userId: repIdStr,
          userName: rep.name,
          title: rep.title || 'Admissions Counselor',
          active: rep.active !== false,
          leadsAllocated: allocated,
          hotCount,
          hotPct: roundPct(hotCount, allocated),
          warmCount,
          warmPct: roundPct(warmCount, allocated),
          coldCount,
          coldPct: roundPct(coldCount, allocated),
          lostCount,
          lostPct: roundPct(lostCount, allocated),
          nonConnectCount,
          nonConnectPct: roundPct(nonConnectCount, allocated),
          nonProspectCount,
          nonProspectPct: roundPct(nonProspectCount, allocated),
          otherCount,
          otherPct: roundPct(otherCount, allocated),
        })
      }
    }

    // Distinct filter dropdown values from live leads/programs
    const programSet = new Set()
    const sourceSet = new Set()
    rawAssignedLeads.forEach(l => {
      if (l.businessProgramName) programSet.add(l.businessProgramName)
      if (l.courseProgram) programSet.add(l.courseProgram)
      if (l.platform) sourceSet.add(l.platform)
    })

    res.status(200).json({
      success: true,
      meta: {
        period,
        dateBasis,
        milestoneMode,
        fromDate: startDateObj ? startDateObj.toISOString().slice(0, 10) : '',
        toDate: endDateObj ? endDateObj.toISOString().slice(0, 10) : '',
        isAdmin,
        isManager,
        hasFullReportTabs,
      },
      kpiTotals: {
        ...kpiTotals,
        pendingBalance: Math.max(0, kpiTotals.aggregateTurnover - kpiTotals.aggregateSalesRevenue),
        aggregateConversionRatio: roundPct(kpiTotals.aggregateBusinessCount, kpiTotals.leadsAllocated),
        businessConversionRatio: roundPct(kpiTotals.onboardedCount, kpiTotals.aggregateBusinessCount),
      },
      businessReport,
      conversionReport,
      statusReport: hasFullReportTabs ? statusReport : undefined,
      filterOptions: {
        counselors: allSalesReps.map(r => ({
          id: r._id.toString(),
          name: r.name,
          active: r.active !== false,
        })),
        teams: counselorGroups.map(g => ({
          id: g._id.toString(),
          name: g.name,
        })),
        programs: Array.from(programSet).sort(),
        sources: Array.from(sourceSet).sort(),
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/discounts
// Discount Analytics Report (Admin: org-wide; Group Manager: group-scoped)
// Tracks discounts per month, by Sales Rep, by Group & Group Manager,
// by Who Set the Discount, and across Qualified / Converted / Onboarded statuses.
// -------------------------------------------------------------
export const getDiscountReport = async (req, res) => {
  try {
    const scope = await resolveManagerReportScope(req.user)
    const {
      period = 'till_date', // 'current_month' | 'last_month' | 'till_date' | 'custom'
      fromDate = '',
      toDate = '',
      status = 'All', // 'All' | 'QUALIFIED BUSINESS' | 'CONVERTED BUSINESS' | 'ONBOARDED BUSINESS'
      repId = 'All',
      groupId = 'All',
      programName = 'All',
    } = req.query

    // Resolve date window
    let startDateObj = null
    let endDateObj = null
    const now = new Date()
    if (period === 'current_month') {
      startDateObj = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)
      endDateObj = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999)
    } else if (period === 'last_month') {
      startDateObj = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0)
      endDateObj = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999)
    } else if (period === 'custom' && (fromDate || toDate)) {
      if (fromDate) startDateObj = new Date(`${fromDate}T00:00:00.000`)
      if (toDate) endDateObj = new Date(`${toDate}T23:59:59.999`)
    }

    const [allRepsRaw, allGroupsRaw] = await Promise.all([
      User.find({ role: { $in: ['sales', 'manager', 'admin'] } }).sort({ name: 1 }).lean(),
      CounselorGroup.find().populate('managerId', 'name email').lean(),
    ])

    const visibleReps = scope.allowedRepIds
      ? allRepsRaw.filter(r => scope.allowedRepIds.includes(r._id.toString()))
      : allRepsRaw.filter(r => r.role === 'sales' || r.role === 'manager')
    const visibleGroups = scope.allowedGroupIds
      ? allGroupsRaw.filter(g => scope.allowedGroupIds.includes(g._id.toString()))
      : allGroupsRaw

    // Map repId -> group info
    const repToGroupMap = new Map()
    for (const g of allGroupsRaw) {
      const gInfo = {
        groupId: g._id.toString(),
        groupName: g.name,
        managerId: g.managerId?._id?.toString() || (g.managerId ? String(g.managerId) : ''),
        managerName: g.managerId?.name || 'Unassigned Manager',
      }
      if (gInfo.managerId) repToGroupMap.set(gInfo.managerId, gInfo)
      for (const m of g.memberIds || []) {
        repToGroupMap.set(String(m._id || m), gInfo)
      }
    }

    // Build query for business leads with a discount
    const andConditions = [
      {
        leadStatus:
          status && status !== 'All'
            ? status
            : { $in: ['QUALIFIED BUSINESS', 'CONVERTED BUSINESS', 'ONBOARDED BUSINESS'] },
      },
      { discountAmount: { $gt: 0 } },
      { discountApprovalStatus: { $ne: 'PENDING' } },
    ]

    // Scope for Group Manager
    if (scope.allowedRepIds && scope.allowedRepIds.length > 0) {
      andConditions.push({ 'assignedTo.repId': { $in: buildRepIdVariants(scope.allowedRepIds) } })
    }

    if (groupId && groupId !== 'All') {
      const grp = visibleGroups.find(g => g._id.toString() === String(groupId))
      if (grp) {
        const gRepIds = new Set((grp.memberIds || []).map(m => String(m._id || m)))
        if (grp.managerId) gRepIds.add(String(grp.managerId._id || grp.managerId))
        andConditions.push({ 'assignedTo.repId': { $in: buildRepIdVariants(Array.from(gRepIds)) } })
      }
    }

    if (repId && repId !== 'All') {
      andConditions.push({ 'assignedTo.repId': { $in: buildRepIdVariants([repId]) } })
    }

    if (programName && programName !== 'All') {
      andConditions.push({
        $or: [{ businessProgramName: programName }, { courseProgram: programName }],
      })
    }

    const rawLeads = await Lead.find({ $and: andConditions })
      .select(
        'fullName phone email leadStatus businessProgramName businessProgramVariant courseProgram courseFees agreedAmount discountAmount discountSetBy paidAmount assignedTo milestoneHistory updatedAt createdAt'
      )
      .sort({ updatedAt: -1 })
      .lean()

    // Filter by date window (using discountSetBy.setAt || qualifiedAt || convertedAt || updatedAt)
    const filteredLeads = rawLeads.filter(l => {
      const refDate = new Date(
        l.discountSetBy?.setAt ||
          l.milestoneHistory?.qualifiedAt ||
          l.milestoneHistory?.convertedAt ||
          l.updatedAt ||
          l.createdAt
      )
      if (startDateObj && refDate < startDateObj) return false
      if (endDateObj && refDate > endDateObj) return false
      return true
    })

    const roundPct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0)

    const kpiTotals = {
      totalDiscountedLeads: 0,
      totalStandardFees: 0,
      totalAgreedAmount: 0,
      totalDiscountGiven: 0,
      avgDiscountPercent: 0,
      qualifiedCount: 0,
      convertedCount: 0,
      onboardedCount: 0,
      qualifiedDiscount: 0,
      convertedDiscount: 0,
      onboardedDiscount: 0,
    }

    const monthlyMap = new Map()
    const repMap = new Map()
    const groupMap = new Map()
    const authorMap = new Map()
    const programSet = new Set()
    const leadRows = []

    for (const l of filteredLeads) {
      const stdFee = Number(l.courseFees) || 0
      const agreed = l.agreedAmount !== null && l.agreedAmount !== undefined ? Number(l.agreedAmount) : stdFee
      const discount = Number(l.discountAmount) || Math.max(0, stdFee - agreed)
      if (discount <= 0) continue

      const paid = Number(l.paidAmount) || 0
      const st = l.leadStatus || 'QUALIFIED BUSINESS'
      const prog = l.businessProgramName || l.courseProgram || 'Unspecified'
      programSet.add(prog)

      const repIdStr = l.assignedTo?.repId ? String(l.assignedTo.repId) : 'unassigned'
      const repName = l.assignedTo?.repName || 'Unassigned'
      const grp = repToGroupMap.get(repIdStr) || {
        groupId: 'ungrouped',
        groupName: 'Ungrouped',
        managerId: '',
        managerName: 'No Group Manager',
      }

      const setByName = l.discountSetBy?.name || repName || 'Staff'
      const setByRole = l.discountSetBy?.role || l.assignedTo?.repRole || 'sales'
      const setById = l.discountSetBy?.userId || repIdStr
      const discountDate = new Date(
        l.discountSetBy?.setAt ||
          l.milestoneHistory?.qualifiedAt ||
          l.milestoneHistory?.convertedAt ||
          l.updatedAt ||
          l.createdAt
      )
      const monthKey = `${discountDate.getFullYear()}-${String(discountDate.getMonth() + 1).padStart(2, '0')}`

      // KPI Totals
      kpiTotals.totalDiscountedLeads++
      kpiTotals.totalStandardFees += stdFee
      kpiTotals.totalAgreedAmount += agreed
      kpiTotals.totalDiscountGiven += discount
      if (st === 'QUALIFIED BUSINESS') {
        kpiTotals.qualifiedCount++
        kpiTotals.qualifiedDiscount += discount
      } else if (st === 'CONVERTED BUSINESS') {
        kpiTotals.convertedCount++
        kpiTotals.convertedDiscount += discount
      } else if (st === 'ONBOARDED BUSINESS') {
        kpiTotals.onboardedCount++
        kpiTotals.onboardedDiscount += discount
      }

      // Monthly bucket
      if (!monthlyMap.has(monthKey)) {
        monthlyMap.set(monthKey, {
          month: monthKey,
          leadsCount: 0,
          qualifiedCount: 0,
          convertedCount: 0,
          onboardedCount: 0,
          totalStandardFees: 0,
          totalAgreedAmount: 0,
          totalDiscountGiven: 0,
        })
      }
      const mObj = monthlyMap.get(monthKey)
      mObj.leadsCount++
      if (st === 'QUALIFIED BUSINESS') mObj.qualifiedCount++
      else if (st === 'CONVERTED BUSINESS') mObj.convertedCount++
      else if (st === 'ONBOARDED BUSINESS') mObj.onboardedCount++
      mObj.totalStandardFees += stdFee
      mObj.totalAgreedAmount += agreed
      mObj.totalDiscountGiven += discount

      // By Sales Rep
      if (!repMap.has(repIdStr)) {
        repMap.set(repIdStr, {
          repId: repIdStr,
          repName,
          groupName: grp.groupName,
          managerName: grp.managerName,
          leadsCount: 0,
          qualifiedCount: 0,
          convertedCount: 0,
          onboardedCount: 0,
          totalStandardFees: 0,
          totalAgreedAmount: 0,
          totalDiscountGiven: 0,
        })
      }
      const rObj = repMap.get(repIdStr)
      rObj.leadsCount++
      if (st === 'QUALIFIED BUSINESS') rObj.qualifiedCount++
      else if (st === 'CONVERTED BUSINESS') rObj.convertedCount++
      else if (st === 'ONBOARDED BUSINESS') rObj.onboardedCount++
      rObj.totalStandardFees += stdFee
      rObj.totalAgreedAmount += agreed
      rObj.totalDiscountGiven += discount

      // By Group & Group Manager
      if (!groupMap.has(grp.groupId)) {
        groupMap.set(grp.groupId, {
          groupId: grp.groupId,
          groupName: grp.groupName,
          managerName: grp.managerName,
          leadsCount: 0,
          qualifiedCount: 0,
          convertedCount: 0,
          onboardedCount: 0,
          totalStandardFees: 0,
          totalAgreedAmount: 0,
          totalDiscountGiven: 0,
        })
      }
      const gObj = groupMap.get(grp.groupId)
      gObj.leadsCount++
      if (st === 'QUALIFIED BUSINESS') gObj.qualifiedCount++
      else if (st === 'CONVERTED BUSINESS') gObj.convertedCount++
      else if (st === 'ONBOARDED BUSINESS') gObj.onboardedCount++
      gObj.totalStandardFees += stdFee
      gObj.totalAgreedAmount += agreed
      gObj.totalDiscountGiven += discount

      // By Who Gave the Discount
      const authorKey = `${setById}_${setByName}`
      if (!authorMap.has(authorKey)) {
        authorMap.set(authorKey, {
          userId: setById,
          name: setByName,
          role: setByRole,
          leadsCount: 0,
          totalStandardFees: 0,
          totalAgreedAmount: 0,
          totalDiscountGiven: 0,
        })
      }
      const aObj = authorMap.get(authorKey)
      aObj.leadsCount++
      aObj.totalStandardFees += stdFee
      aObj.totalAgreedAmount += agreed
      aObj.totalDiscountGiven += discount

      leadRows.push({
        id: l._id.toString(),
        fullName: l.fullName,
        phone: l.phone || '',
        programName: prog,
        programVariant: l.businessProgramVariant || '',
        leadStatus: st,
        courseFees: stdFee,
        agreedAmount: agreed,
        discountAmount: discount,
        discountPercent: roundPct(discount, stdFee),
        paidAmount: paid,
        balanceAmount: Math.max(0, agreed - paid),
        assignedRepName: repName,
        groupName: grp.groupName,
        managerName: grp.managerName,
        discountSetBy: {
          userId: setById,
          name: setByName,
          role: setByRole,
          setAt: discountDate,
        },
        date: discountDate,
      })
    }

    kpiTotals.avgDiscountPercent = roundPct(kpiTotals.totalDiscountGiven, kpiTotals.totalStandardFees)

    const monthlyTrend = Array.from(monthlyMap.values())
      .map(m => ({ ...m, avgDiscountPercent: roundPct(m.totalDiscountGiven, m.totalStandardFees) }))
      .sort((a, b) => b.month.localeCompare(a.month))

    const bySalesRep = Array.from(repMap.values())
      .map(r => ({ ...r, avgDiscountPercent: roundPct(r.totalDiscountGiven, r.totalStandardFees) }))
      .sort((a, b) => b.totalDiscountGiven - a.totalDiscountGiven)

    const byGroup = Array.from(groupMap.values())
      .map(g => ({ ...g, avgDiscountPercent: roundPct(g.totalDiscountGiven, g.totalStandardFees) }))
      .sort((a, b) => b.totalDiscountGiven - a.totalDiscountGiven)

    const byDiscountAuthor = Array.from(authorMap.values())
      .map(a => ({ ...a, avgDiscountPercent: roundPct(a.totalDiscountGiven, a.totalStandardFees) }))
      .sort((a, b) => b.totalDiscountGiven - a.totalDiscountGiven)

    res.status(200).json({
      success: true,
      meta: {
        period,
        isAdmin: scope.isAdmin,
        isManager: scope.isManager,
      },
      kpiTotals,
      monthlyTrend,
      bySalesRep,
      byGroup,
      byDiscountAuthor,
      leads: leadRows,
      filterOptions: {
        counselors: visibleReps.map(r => ({ id: r._id.toString(), name: r.name })),
        teams: visibleGroups.map(g => ({ id: g._id.toString(), name: g.name })),
        programs: Array.from(programSet).sort(),
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

/**
 * Classifies an assignment timestamp (IST, UTC+5:30) into SLA priority buckets:
 * 1. PAUSED: assigned during counselor's paused dates
 * 2. SUNDAY_HOLIDAY: Sunday in IST (explicitly relaxed holiday SLA)
 * 3. P1_9_TO_5: Mon-Sat 9:00 AM - 5:00 PM IST (Priority 1)
 * 4. P2_5_TO_8: Mon-Sat 5:00 PM - 8:00 PM IST (Priority 2)
 * 5. OTHER_HOURS: Mon-Sat 8:00 PM - 9:00 AM IST (Off-Hours)
 */
function classifyAssignmentWindowIST(assignedAt, repObj) {
  if (wasCounselorPausedAt(repObj, assignedAt)) {
    return { bucket: 'PAUSED', label: 'Paused Date (Excluded from SLA)', isHoliday: false }
  }
  // Convert to IST (UTC + 5h 30m)
  const istMs = new Date(assignedAt).getTime() + 5.5 * 60 * 60 * 1000
  const istDate = new Date(istMs)
  const dayOfWeek = istDate.getUTCDay() // 0 = Sunday
  const hour = istDate.getUTCHours()

  if (dayOfWeek === 0) {
    return { bucket: 'SUNDAY_HOLIDAY', label: 'Sunday • Holiday (Relaxed SLA)', isHoliday: true }
  }
  if (hour >= 9 && hour < 17) {
    return { bucket: 'P1_9_TO_5', label: 'Priority 1 (9 AM – 5 PM)', isHoliday: false }
  }
  if (hour >= 17 && hour < 20) {
    return { bucket: 'P2_5_TO_8', label: 'Priority 2 (5 PM – 8 PM)', isHoliday: false }
  }
  return { bucket: 'OTHER_HOURS', label: 'Other Hours (8 PM – 9 AM)', isHoliday: false }
}

// -------------------------------------------------------------
// GET /api/stats/response-sla
// Round-Robin Assignment -> First Contact SLA Report (Admin & Group Manager)
// Buckets: P1 (9-5), P2 (5-8), Sunday Holiday (Relaxed), Other Hours, Paused Dates
// -------------------------------------------------------------
export const getResponseSlaReport = async (req, res) => {
  try {
    const scope = await resolveManagerReportScope(req.user)
    const {
      period = 'current_month', // 'today' | 'week' | 'current_month' | 'till_date' | 'custom'
      fromDate = '',
      toDate = '',
      priorityBucket = 'All', // 'All' | 'P1_9_TO_5' | 'P2_5_TO_8' | 'SUNDAY_HOLIDAY' | 'OTHER_HOURS' | 'PAUSED'
      contactStatus = 'All', // 'All' | 'contacted' | 'pending'
      repId = 'All',
      groupId = 'All',
      page = 1,
      limit = 30,
    } = req.query

    const pageNum = Math.max(1, parseInt(page, 10) || 1)
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30))

    // Resolve date window
    let startDateObj = null
    let endDateObj = null
    const now = new Date()
    if (period === 'today') {
      startDateObj = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0)
      endDateObj = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
    } else if (period === 'week') {
      const diff = (now.getDay() + 6) % 7
      startDateObj = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff, 0, 0, 0, 0)
      endDateObj = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
    } else if (period === 'current_month') {
      startDateObj = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)
      endDateObj = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999)
    } else if (period === 'custom' && (fromDate || toDate)) {
      if (fromDate) startDateObj = new Date(`${fromDate}T00:00:00.000`)
      if (toDate) endDateObj = new Date(`${toDate}T23:59:59.999`)
    }

    const [allRepsRaw, allGroupsRaw] = await Promise.all([
      User.find({ role: { $in: ['sales', 'manager'] }, receiveLeads: { $ne: false } })
        .sort({ name: 1 })
        .lean(),
      CounselorGroup.find().populate('managerId', 'name email').lean(),
    ])

    const visibleReps = scope.allowedRepIds
      ? allRepsRaw.filter(r => scope.allowedRepIds.includes(r._id.toString()))
      : allRepsRaw
    const visibleGroups = scope.allowedGroupIds
      ? allGroupsRaw.filter(g => scope.allowedGroupIds.includes(g._id.toString()))
      : allGroupsRaw

    const repObjMap = new Map(allRepsRaw.map(r => [r._id.toString(), r]))
    const repToGroupName = new Map()
    for (const g of allGroupsRaw) {
      if (g.managerId) repToGroupName.set(String(g.managerId._id || g.managerId), g.name)
      for (const m of g.memberIds || []) repToGroupName.set(String(m._id || m), g.name)
    }

    const andConditions = [{ assignmentStatus: 'ASSIGNED' }]
    if (scope.allowedRepIds && scope.allowedRepIds.length > 0) {
      andConditions.push({ 'assignedTo.repId': { $in: buildRepIdVariants(scope.allowedRepIds) } })
    }
    if (groupId && groupId !== 'All') {
      const grp = visibleGroups.find(g => g._id.toString() === String(groupId))
      if (grp) {
        const gRepIds = new Set((grp.memberIds || []).map(m => String(m._id || m)))
        if (grp.managerId) gRepIds.add(String(grp.managerId._id || grp.managerId))
        andConditions.push({ 'assignedTo.repId': { $in: buildRepIdVariants(Array.from(gRepIds)) } })
      }
    }
    if (repId && repId !== 'All') {
      andConditions.push({ 'assignedTo.repId': { $in: buildRepIdVariants([repId]) } })
    }

    const rawLeads = await Lead.find({ $and: andConditions })
      .select('fullName phone platform leadStatus status callAttempts assignedTo initialAdvisor steps createdAt updatedAt')
      .sort({ 'assignedTo.assignedAt': -1, createdAt: -1 })
      .lean()

    const makeBucketStats = () => ({
      total: 0,
      contacted: 0,
      pending: 0,
      totalResponseMins: 0,
      avgResponseMins: null,
      contactRate: 0,
    })

    const bucketTotals = {
      overall: makeBucketStats(),
      P1_9_TO_5: makeBucketStats(),
      P2_5_TO_8: makeBucketStats(),
      SUNDAY_HOLIDAY: makeBucketStats(),
      OTHER_HOURS: makeBucketStats(),
      PAUSED: makeBucketStats(),
    }

    const repStatsMap = new Map()
    for (const r of visibleReps) {
      const rid = r._id.toString()
      repStatsMap.set(rid, {
        repId: rid,
        repName: r.name,
        groupName: repToGroupName.get(rid) || 'Ungrouped',
        overall: makeBucketStats(),
        P1_9_TO_5: makeBucketStats(),
        P2_5_TO_8: makeBucketStats(),
        SUNDAY_HOLIDAY: makeBucketStats(),
        OTHER_HOURS: makeBucketStats(),
        PAUSED: makeBucketStats(),
      })
    }

    const matchedLeadRows = []
    const nowMs = Date.now()

    for (const l of rawLeads) {
      const assignedAtRaw = l.assignedTo?.assignedAt || l.initialAdvisor?.assignedAt || l.createdAt
      const assignedAt = assignedAtRaw ? new Date(assignedAtRaw) : null
      if (!assignedAt || Number.isNaN(assignedAt.getTime())) continue
      if (startDateObj && assignedAt < startDateObj) continue
      if (endDateObj && assignedAt > endDateObj) continue

      const repIdStr = l.assignedTo?.repId ? String(l.assignedTo.repId) : ''
      const repName = l.assignedTo?.repName || 'Unassigned'
      const repObj = repObjMap.get(repIdStr) || null

      // Determine first real counselor interaction timestamp
      const validSteps = (Array.isArray(l.steps) ? l.steps : [])
        .filter(
          s =>
            s &&
            s.selectedCategory !== 'admin_recycled' &&
            s.selectedCategory !== 'auto_recycled' &&
            s.updatedBy?.role !== 'system' &&
            s.timestamp
        )
        .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))

      let firstContactAt = null
      if (validSteps.length > 0) {
        firstContactAt = new Date(validSteps[0].timestamp)
      } else if (l.status === 'Contacted' || (l.callAttempts || 0) > 0) {
        firstContactAt = l.updatedAt ? new Date(l.updatedAt) : null
      }

      const isContacted = Boolean(firstContactAt)
      const responseMinutes = isContacted
        ? Math.max(0, Math.round((firstContactAt.getTime() - assignedAt.getTime()) / 60000))
        : null
      const pendingMinutes = !isContacted
        ? Math.max(0, Math.round((nowMs - assignedAt.getTime()) / 60000))
        : null

      const cls = classifyAssignmentWindowIST(assignedAt, repObj)

      // Update KPI & Rep aggregates BEFORE lead-level bucket/contact filtering
      const addToStats = stObj => {
        stObj.total++
        if (isContacted) {
          stObj.contacted++
          stObj.totalResponseMins += responseMinutes
        } else {
          stObj.pending++
        }
      }

      addToStats(bucketTotals.overall)
      addToStats(bucketTotals[cls.bucket])

      if (repIdStr && repStatsMap.has(repIdStr)) {
        const rStat = repStatsMap.get(repIdStr)
        addToStats(rStat.overall)
        addToStats(rStat[cls.bucket])
      }

      // Apply lead-level table filters
      if (priorityBucket !== 'All' && cls.bucket !== priorityBucket) continue
      if (contactStatus === 'contacted' && !isContacted) continue
      if (contactStatus === 'pending' && isContacted) continue

      matchedLeadRows.push({
        id: l._id.toString(),
        fullName: l.fullName,
        phone: l.phone || '',
        platform: l.platform || '',
        leadStatus: l.leadStatus || 'NEW LEAD',
        assignedRepName: repName,
        groupName: repToGroupName.get(repIdStr) || 'Ungrouped',
        assignedAt,
        firstContactAt,
        isContacted,
        responseMinutes,
        pendingMinutes,
        priorityBucket: cls.bucket,
        priorityLabel: cls.label,
        isHoliday: cls.isHoliday,
      })
    }

    const finalizeBucket = st => {
      st.avgResponseMins = st.contacted > 0 ? Math.round(st.totalResponseMins / st.contacted) : null
      st.contactRate = st.total > 0 ? Math.round((st.contacted / st.total) * 100) : 0
      return st
    }

    Object.values(bucketTotals).forEach(finalizeBucket)

    const bySalesRep = Array.from(repStatsMap.values()).map(r => {
      finalizeBucket(r.overall)
      finalizeBucket(r.P1_9_TO_5)
      finalizeBucket(r.P2_5_TO_8)
      finalizeBucket(r.SUNDAY_HOLIDAY)
      finalizeBucket(r.OTHER_HOURS)
      finalizeBucket(r.PAUSED)
      return r
    })

    const totalFiltered = matchedLeadRows.length
    const pagedLeads = matchedLeadRows.slice((pageNum - 1) * limitNum, pageNum * limitNum)

    res.status(200).json({
      success: true,
      meta: {
        period,
        timezone: 'IST (UTC+5:30)',
        isAdmin: scope.isAdmin,
        isManager: scope.isManager,
      },
      kpiTotals: bucketTotals,
      bySalesRep,
      leads: pagedLeads,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: totalFiltered,
        totalPages: Math.max(1, Math.ceil(totalFiltered / limitNum)),
      },
      filterOptions: {
        counselors: visibleReps.map(r => ({ id: r._id.toString(), name: r.name })),
        teams: visibleGroups.map(g => ({ id: g._id.toString(), name: g.name })),
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

/**
 * Helper to resolve date range window for Demographics & Overtime Reports
 */
function resolveReportDateWindow(period = 'till_date', fromDate = '', toDate = '') {
  const now = new Date()
  let start = null
  let end = null

  if (period === 'today') {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0)
    end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
  } else if (period === 'this_week' || period === 'week') {
    const day = now.getDay()
    const diff = day === 0 ? 6 : day - 1
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff, 0, 0, 0, 0)
    end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
  } else if (period === 'current_month') {
    start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)
    end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999)
  } else if (period === 'last_month') {
    start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0)
    end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999)
  } else if (period === 'custom') {
    if (fromDate) start = new Date(`${fromDate}T00:00:00.000Z`)
    if (toDate) end = new Date(`${toDate}T23:59:59.999Z`)
  }
  return { start, end }
}

// -------------------------------------------------------------
// GET /api/stats/demographics - Time-Based & Source-Filtered Demographics Report
// Shows matching leads, New Leads (NEW LEAD), Source, Campaign, Location, College, Qualification, Age
// -------------------------------------------------------------
export const getDemographicsReport = async (req, res) => {
  try {
    const scope = await resolveManagerReportScope(req.user)
    const {
      period = 'till_date',
      fromDate = '',
      toDate = '',
      source = 'All',
      onlyNewLeads = 'false',
    } = req.query

    const settings = await getOrCreateCrmSettings()
    const mappings = settings?.campaignSourceMappings || []
    const configuredSources = (settings?.leadSources?.length ? settings.leadSources : DEFAULT_LEAD_SOURCES).filter(
      s => s && !/^manual(\s+entry)?$/i.test(String(s).trim())
    )

    const baseQuery = { assignmentStatus: 'ASSIGNED' }
    if (!scope.isAdmin && scope.allowedRepIds) {
      baseQuery['assignedTo.repId'] = { $in: scope.allowedRepIds }
    }

    const { start, end } = resolveReportDateWindow(period, fromDate, toDate)
    if (start || end) {
      const timeCond = {}
      if (start) timeCond.$gte = start
      if (end) timeCond.$lte = end
      baseQuery.createdTime = timeCond
    }

    const rawLeads = await Lead.find(baseQuery)
      .sort({ createdTime: -1, createdAt: -1 })
      .select(
        'fullName phone email age collegeName district state otherState preferredLocation qualification courseProgram platform leadSource sourceDescription campaignName formName formTag leadStatus status assignedTo createdTime createdAt referral'
      )
      .lean()

    const discoveredSources = new Set(configuredSources)
    const enriched = rawLeads.map(l => {
      const resolvedSources = resolveLeadSources(l, mappings)
      const resolvedSource = resolvedSources[0] || 'Other'
      resolvedSources.forEach(s => discoveredSources.add(s))
      const loc =
        (l.district && l.district !== 'Other' ? l.district : '') ||
        l.otherState ||
        (l.preferredLocation && l.preferredLocation !== 'Not Specified' ? l.preferredLocation : '') ||
        (l.state && l.state !== 'Other' ? l.state : '') ||
        'Not Specified'
      return {
        id: l._id.toString(),
        fullName: l.fullName,
        phone: l.phone || '',
        email: l.email || '',
        age: l.age ?? null,
        collegeName: l.collegeName || '',
        location: loc,
        qualification: l.qualification || 'Other',
        courseProgram: l.courseProgram || '',
        resolvedSource,
        resolvedSources,
        sourceDescription: l.sourceDescription || '',
        campaignName: l.campaignName || 'General Campaign',
        formTag: l.formTag || '',
        leadStatus: l.leadStatus || 'NEW LEAD',
        isNewLead: (l.leadStatus || 'NEW LEAD') === 'NEW LEAD',
        isContacted: l.status === 'Contacted',
        isConverted: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'].includes(l.leadStatus),
        assignedRepName: l.assignedTo?.repName || 'Unassigned',
        createdTime: l.createdTime || l.createdAt,
      }
    })

    // Filter by Source & optional New Leads only (matches if ANY of the lead's resolvedSources matches)
    let filtered = enriched
    if (source && source !== 'All') {
      const srcLower = String(source).trim().toLowerCase()
      filtered = filtered.filter(l =>
        (l.resolvedSources || [l.resolvedSource]).some(s => s.toLowerCase() === srcLower)
      )
    }
    if (onlyNewLeads === 'true') {
      filtered = filtered.filter(l => l.isNewLead)
    }

    const totalLeads = filtered.length
    const newLeadsList = filtered.filter(l => l.isNewLead)
    const newLeadsCount = newLeadsList.length
    const contactedCount = filtered.filter(l => l.isContacted).length
    const convertedCount = filtered.filter(l => l.isConverted).length

    const groupCount = (items, keyFn) => {
      const map = new Map()
      for (const item of items) {
        const rawKeys = keyFn(item)
        const keys = Array.isArray(rawKeys) ? rawKeys : [rawKeys || 'Not Specified']
        for (const k of keys) {
          const key = k || 'Not Specified'
          if (!map.has(key)) {
            map.set(key, { name: key, total: 0, newLeads: 0, contacted: 0, converted: 0 })
          }
          const entry = map.get(key)
          entry.total++
          if (item.isNewLead) entry.newLeads++
          if (item.isContacted) entry.contacted++
          if (item.isConverted) entry.converted++
        }
      }
      return Array.from(map.values())
        .map(e => ({
          ...e,
          percentage: totalLeads > 0 ? Math.round((e.total / totalLeads) * 100) : 0,
          contactRate: e.total > 0 ? Math.round((e.contacted / e.total) * 100) : 0,
        }))
        .sort((a, b) => b.total - a.total)
    }

    const sourceBreakdown = groupCount(enriched, l => l.resolvedSources || [l.resolvedSource])
    const campaignBreakdown = groupCount(filtered, l => l.campaignName).map(c => {
      const sample = filtered.find(l => l.campaignName === c.name)
      return { ...c, source: sample?.resolvedSource || 'Other' }
    })
    const locationBreakdown = groupCount(filtered, l => l.location)
    const qualificationBreakdown = groupCount(filtered, l => l.qualification)
    const collegeBreakdown = groupCount(
      filtered.filter(l => l.collegeName),
      l => l.collegeName
    )
    const ageGroupBreakdown = groupCount(filtered, l => {
      if (!l.age) return 'Not Specified'
      if (l.age < 20) return 'Under 20'
      if (l.age <= 25) return '20 – 25'
      if (l.age <= 30) return '26 – 30'
      return '31+'
    })

    res.status(200).json({
      success: true,
      meta: { period, source, isAdmin: scope.isAdmin, isManager: scope.isManager },
      availableSources: Array.from(discoveredSources),
      summary: {
        totalLeads,
        newLeadsCount,
        contactedCount,
        convertedCount,
        contactRate: totalLeads > 0 ? Math.round((contactedCount / totalLeads) * 100) : 0,
        conversionRate: totalLeads > 0 ? Math.round((convertedCount / totalLeads) * 100) : 0,
      },
      sourceBreakdown,
      campaignBreakdown,
      locationBreakdown,
      qualificationBreakdown,
      collegeBreakdown,
      ageGroupBreakdown,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/demographics/leads - Backend-paginated (30/page) drilldown leads
// Called ONLY when user clicks a specific demographic item (Source, Location, Campaign, Qualification, College, Age, or New Leads)
// -------------------------------------------------------------
export const getDemographicsLeads = async (req, res) => {
  try {
    const scope = await resolveManagerReportScope(req.user)
    const {
      period = 'till_date',
      fromDate = '',
      toDate = '',
      source = 'All',
      dimension = 'all', // 'source' | 'location' | 'campaign' | 'qualification' | 'college' | 'age' | 'new_leads' | 'all'
      value = '',
      onlyNewLeads = 'false',
      search = '',
      page = 1,
      limit = 30,
    } = req.query

    const pageNum = Math.max(1, parseInt(page, 10) || 1)
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30))

    const settings = await getOrCreateCrmSettings()
    const mappings = settings?.campaignSourceMappings || []

    const baseQuery = { assignmentStatus: 'ASSIGNED' }
    if (!scope.isAdmin && scope.allowedRepIds) {
      baseQuery['assignedTo.repId'] = { $in: scope.allowedRepIds }
    }

    const { start, end } = resolveReportDateWindow(period, fromDate, toDate)
    if (start || end) {
      const timeCond = {}
      if (start) timeCond.$gte = start
      if (end) timeCond.$lte = end
      baseQuery.createdTime = timeCond
    }

    const rawLeads = await Lead.find(baseQuery)
      .sort({ createdTime: -1, createdAt: -1 })
      .select(
        'fullName phone email age collegeName district state otherState preferredLocation qualification courseProgram courseVariant platform leadSource sourceDescription campaignName formName formTag leadStatus status selectedCategoryLabel subStatus assignedTo createdTime createdAt referral'
      )
      .lean()

    const getAgeBucket = age => {
      if (!age) return 'Not Specified'
      if (age < 20) return 'Under 20'
      if (age <= 25) return '20 – 25'
      if (age <= 30) return '26 – 30'
      return '31+'
    }

    let items = rawLeads.map(l => {
      const resolvedSources = resolveLeadSources(l, mappings)
      const resolvedSource = resolvedSources[0] || 'Other'
      const loc =
        (l.district && l.district !== 'Other' ? l.district : '') ||
        l.otherState ||
        (l.preferredLocation && l.preferredLocation !== 'Not Specified' ? l.preferredLocation : '') ||
        (l.state && l.state !== 'Other' ? l.state : '') ||
        'Not Specified'
      return {
        id: l._id.toString(),
        fullName: l.fullName,
        phone: l.phone || '',
        email: l.email || '',
        age: l.age ?? null,
        ageGroup: getAgeBucket(l.age),
        collegeName: l.collegeName || '',
        location: loc,
        qualification: l.qualification || 'Other',
        courseProgram: l.courseProgram || '',
        courseVariant: l.courseVariant || '',
        resolvedSource,
        resolvedSources,
        sourceDescription: l.sourceDescription || '',
        campaignName: l.campaignName || 'General Campaign',
        formTag: l.formTag || '',
        leadStatus: l.leadStatus || 'NEW LEAD',
        statusDetail: l.selectedCategoryLabel || l.subStatus || '',
        isNewLead: (l.leadStatus || 'NEW LEAD') === 'NEW LEAD',
        assignedRepName: l.assignedTo?.repName || 'Unassigned',
        createdTime: l.createdTime || l.createdAt,
      }
    })

    // Apply top-level source filter unless drilling directly into a specific source
    if (dimension !== 'source' && source && source !== 'All') {
      const srcLower = String(source).trim().toLowerCase()
      items = items.filter(l =>
        (l.resolvedSources || [l.resolvedSource]).some(s => s.toLowerCase() === srcLower)
      )
    }

    // Apply clicked demographic dimension filter
    const valLower = String(value || '').trim().toLowerCase()
    if (dimension === 'source' && valLower) {
      items = items.filter(l =>
        (l.resolvedSources || [l.resolvedSource]).some(s => s.toLowerCase() === valLower)
      )
    } else if (dimension === 'location' && valLower) {
      items = items.filter(l => l.location.toLowerCase() === valLower)
    } else if (dimension === 'campaign' && valLower) {
      items = items.filter(l => l.campaignName.toLowerCase() === valLower)
    } else if (dimension === 'qualification' && valLower) {
      items = items.filter(l => l.qualification.toLowerCase() === valLower)
    } else if (dimension === 'college' && valLower) {
      items = items.filter(l => l.collegeName.toLowerCase() === valLower)
    } else if (dimension === 'age' && valLower) {
      items = items.filter(l => l.ageGroup.toLowerCase() === valLower)
    } else if (dimension === 'new_leads') {
      items = items.filter(l => l.isNewLead)
    }

    if (onlyNewLeads === 'true') {
      items = items.filter(l => l.isNewLead)
    }

    const q = String(search || '').trim().toLowerCase()
    if (q) {
      items = items.filter(
        l =>
          l.fullName.toLowerCase().includes(q) ||
          l.phone.toLowerCase().includes(q) ||
          l.email.toLowerCase().includes(q) ||
          l.collegeName.toLowerCase().includes(q) ||
          l.location.toLowerCase().includes(q) ||
          l.assignedRepName.toLowerCase().includes(q) ||
          l.leadStatus.toLowerCase().includes(q)
      )
    }

    const total = items.length
    const totalPages = Math.max(1, Math.ceil(total / limitNum))
    const safePage = Math.min(pageNum, totalPages)
    const paged = items.slice((safePage - 1) * limitNum, safePage * limitNum)

    res.status(200).json({
      success: true,
      leads: paged,
      pagination: {
        page: safePage,
        limit: limitNum,
        total,
        totalPages,
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/overtime-report - Per-Sales-Rep Active Time Sets Report
// Dynamically classifies leads using each counselor's configured Active Time Sets (IST)
// -------------------------------------------------------------
export const getOvertimeReport = async (req, res) => {
  try {
    const scope = await resolveManagerReportScope(req.user)
    const { period = 'till_date', fromDate = '', toDate = '' } = req.query

    const repFilter = { role: { $in: ['sales', 'manager'] }, active: { $ne: false } }
    if (!scope.isAdmin && scope.allowedRepIds) {
      repFilter._id = { $in: scope.allowedRepIds }
    }
    const reps = await User.find(repFilter)
      .select('name email role title groupId receiveLeads shiftSchedule')
      .lean()
    const shiftRoutingEnabled = reps.some(r => Boolean(r.shiftSchedule?.shiftEnabled))
    const repMap = new Map(reps.map(r => [r._id.toString(), r]))

    const { start, end } = resolveReportDateWindow(period, fromDate, toDate)
    const timeFilter = {}
    if (start || end) {
      timeFilter.createdTime = {}
      if (start) timeFilter.createdTime.$gte = start
      if (end) timeFilter.createdTime.$lte = end
    }

    const assignedFilter = { assignmentStatus: 'ASSIGNED', ...timeFilter }
    if (!scope.isAdmin && scope.allowedRepIds) {
      assignedFilter['assignedTo.repId'] = { $in: scope.allowedRepIds }
    }

    const [assignedLeads, poolAfterHoursLeads] = await Promise.all([
      Lead.find(assignedFilter)
        .select('fullName phone courseProgram leadSource platform leadStatus status assignedTo assignmentShiftType createdTime createdAt')
        .sort({ createdTime: -1 })
        .lean(),
      scope.isAdmin
        ? Lead.find({ assignmentStatus: 'UNASSIGNED', assignmentShiftType: 'Pool', ...timeFilter })
            .select('fullName phone courseProgram leadSource platform createdTime createdAt')
            .sort({ createdTime: -1 })
            .lean()
        : Promise.resolve([]),
    ])

    const repStatsMap = new Map()
    for (const r of reps) {
      const idStr = r._id.toString()
      const timeSets = normalizeUserTimeSets(r.shiftSchedule)
      repStatsMap.set(idStr, {
        repId: idStr,
        name: r.name,
        title: r.title || 'Admissions Counselor',
        receiveLeads: r.receiveLeads !== false,
        shiftEnabled: Boolean(r.shiftSchedule?.shiftEnabled),
        timeSets,
        totalLeads: 0,
        inTimeSetLeads: 0,
        inTimeSetContacted: 0,
        inTimeSetConverted: 0,
        outsideLeads: 0,
        outsideContacted: 0,
        byTimeSet: {},
        leads: [],
      })
    }

    const summary = {
      totalAssigned: 0,
      inTimeSetCount: 0,
      inTimeSetContacted: 0,
      inTimeSetConverted: 0,
      outsideCount: 0,
      outsideContacted: 0,
      poolAfterHoursCount: poolAfterHoursLeads.length,
    }

    const timeSetTotalsMap = new Map()
    const leadLog = []

    for (const l of assignedLeads) {
      const repIdStr = l.assignedTo?.repId ? String(l.assignedTo.repId) : ''
      if (!repIdStr) continue
      const repObj = repMap.get(repIdStr)
      if (!repStatsMap.has(repIdStr)) continue

      const assignedAt = l.assignedTo?.assignedAt || l.createdTime || l.createdAt || new Date()
      const isRepShiftEnabled = Boolean(repObj?.shiftSchedule?.shiftEnabled)
      const detectedShift = !isRepShiftEnabled
        ? 'Anytime (Shift Off)'
        : classifyShiftForUser(assignedAt, repObj?.shiftSchedule)
      const isInTimeSet = detectedShift !== 'Outside Time Sets'

      const isContacted = l.status === 'Contacted'
      const isConverted = ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'].includes(l.leadStatus)
      const stat = repStatsMap.get(repIdStr)

      stat.totalLeads++
      summary.totalAssigned++

      if (isInTimeSet) {
        stat.inTimeSetLeads++
        summary.inTimeSetCount++
        if (isContacted) {
          stat.inTimeSetContacted++
          summary.inTimeSetContacted++
        }
        if (isConverted) {
          stat.inTimeSetConverted++
          summary.inTimeSetConverted++
        }
        stat.byTimeSet[detectedShift] = (stat.byTimeSet[detectedShift] || 0) + 1

        if (!timeSetTotalsMap.has(detectedShift)) {
          timeSetTotalsMap.set(detectedShift, { label: detectedShift, count: 0, contacted: 0, converted: 0 })
        }
        const tsBucket = timeSetTotalsMap.get(detectedShift)
        tsBucket.count++
        if (isContacted) tsBucket.contacted++
        if (isConverted) tsBucket.converted++
      } else {
        stat.outsideLeads++
        summary.outsideCount++
        if (isContacted) {
          stat.outsideContacted++
          summary.outsideContacted++
        }
      }

      const row = {
        id: l._id.toString(),
        fullName: l.fullName,
        phone: l.phone || '',
        courseProgram: l.courseProgram || '',
        source: l.leadSource || l.platform || 'Other',
        leadStatus: l.leadStatus || 'NEW LEAD',
        assignedRepName: repObj?.name || l.assignedTo?.repName || 'Counselor',
        assignedAt,
        shiftBucket: detectedShift,
        isInTimeSet,
        isContacted,
        isConverted,
      }
      stat.leads.push(row)
      leadLog.push(row)
    }

    const bySalesRep = Array.from(repStatsMap.values())
      .map(s => ({
        ...s,
        inTimeSetContactRate: s.inTimeSetLeads > 0 ? Math.round((s.inTimeSetContacted / s.inTimeSetLeads) * 100) : 0,
        outsideContactRate: s.outsideLeads > 0 ? Math.round((s.outsideContacted / s.outsideLeads) * 100) : 0,
        leads: s.leads.slice(0, 100),
      }))
      .sort((a, b) => b.totalLeads - a.totalLeads)

    const timeSetBreakdown = Array.from(timeSetTotalsMap.values()).sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { numeric: true })
    )

    res.status(200).json({
      success: true,
      meta: {
        period,
        timezone: 'IST (UTC+5:30)',
        shiftRoutingEnabled,
        isAdmin: scope.isAdmin,
        isManager: scope.isManager,
      },
      summary: {
        ...summary,
        inTimeSetContactRate: summary.inTimeSetCount > 0 ? Math.round((summary.inTimeSetContacted / summary.inTimeSetCount) * 100) : 0,
        outsideContactRate: summary.outsideCount > 0 ? Math.round((summary.outsideContacted / summary.outsideCount) * 100) : 0,
      },
      timeSetBreakdown,
      bySalesRep,
      leadLog: leadLog.slice(0, 200),
      poolAfterHoursLeads: poolAfterHoursLeads.slice(0, 100).map(l => ({ ...l, id: l._id.toString() })),
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/admission-revenue - Sales Advisor Admission Revenue Report
// Admission Revenue = CONVERTED BUSINESS + ONBOARDED BUSINESS (unique assigned leads)
// Scoped by role: Admin (all), Group Manager (their group), Sales Advisor (self)
// -------------------------------------------------------------
export const getAdmissionRevenueReport = async (req, res) => {
  try {
    const reqUser = req.user || {}
    const isAdmin = reqUser.role === 'admin'
    const isManager = !isAdmin && (reqUser.role === 'manager' || reqUser.isGroupManager)
    const {
      period = 'till_date',
      fromDate = '',
      toDate = '',
      repId = 'All',
      groupId = 'All',
      programName = 'All',
      source = 'All',
    } = req.query

    const [allRepsRaw, allGroupsRaw, crmSettings] = await Promise.all([
      User.find({ role: { $in: ['sales', 'manager'] }, receiveLeads: { $ne: false } })
        .select('name email role title active groupId')
        .sort({ name: 1 })
        .lean(),
      CounselorGroup.find().populate('managerId', 'name email').lean(),
      getOrCreateCrmSettings(),
    ])
    const campaignMappings = crmSettings?.campaignSourceMappings || []

    let allowedRepIds = null
    let allowedGroupIds = null
    if (isManager) {
      const scope = await resolveManagerReportScope(reqUser)
      allowedRepIds = scope.allowedRepIds || [String(reqUser._id)]
      allowedGroupIds = scope.allowedGroupIds || []
    } else if (!isAdmin) {
      allowedRepIds = [String(reqUser._id)]
      allowedGroupIds = []
    }

    const visibleGroups = allowedGroupIds
      ? allGroupsRaw.filter(g => allowedGroupIds.includes(g._id.toString()))
      : allGroupsRaw

    const repToGroupName = new Map()
    const groupRepMap = new Map()
    for (const g of allGroupsRaw) {
      const gId = g._id.toString()
      const ids = new Set((g.memberIds || []).map(m => String(m._id || m)))
      if (g.managerId) ids.add(String(g.managerId._id || g.managerId))
      groupRepMap.set(gId, ids)
      ids.forEach(rid => repToGroupName.set(rid, g.name))
    }

    let scopedReps = allowedRepIds
      ? allRepsRaw.filter(r => allowedRepIds.includes(r._id.toString()))
      : allRepsRaw

    if (groupId && groupId !== 'All' && (isAdmin || isManager)) {
      const gSet = groupRepMap.get(String(groupId)) || new Set()
      scopedReps = scopedReps.filter(r => gSet.has(r._id.toString()))
    }
    if (repId && repId !== 'All' && (isAdmin || isManager)) {
      scopedReps = scopedReps.filter(r => r._id.toString() === String(repId))
    }

    const scopedRepIdList = scopedReps.map(r => r._id.toString())
    const { start, end } = resolveReportDateWindow(period, fromDate, toDate)

    const baseQuery = { assignmentStatus: 'ASSIGNED' }
    if (scopedRepIdList.length > 0) {
      baseQuery['assignedTo.repId'] = { $in: buildRepIdVariants(scopedRepIdList) }
    } else if (!isAdmin || (repId && repId !== 'All') || (groupId && groupId !== 'All')) {
      baseQuery['assignedTo.repId'] = { $in: [] }
    }

    const allAssignedLeads = await Lead.find(baseQuery)
      .select(
        'fullName phone email courseProgram businessProgramName leadSource platform campaignName leadStatus courseFees paidAmount assignedTo milestoneHistory createdTime createdAt updatedAt'
      )
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()

    const programSet = new Set()
    const sourceSet = new Set()

    const filteredLeads = []
    for (const l of allAssignedLeads) {
      const effProgram = l.businessProgramName || l.courseProgram || 'Not Specified'
      const effSource = resolveLeadSource(l, campaignMappings)
      programSet.add(effProgram)
      sourceSet.add(effSource)

      if (programName && programName !== 'All' && effProgram !== programName) continue
      if (source && source !== 'All' && effSource !== source) continue

      // Date filter uses milestone date for admission leads or assignedAt/createdTime
      const refDateRaw =
        l.leadStatus === 'ONBOARDED BUSINESS'
          ? (l.milestoneHistory?.onboardedAt || l.updatedAt || l.assignedTo?.assignedAt || l.createdTime || l.createdAt)
          : l.leadStatus === 'CONVERTED BUSINESS'
            ? (l.milestoneHistory?.convertedAt || l.updatedAt || l.assignedTo?.assignedAt || l.createdTime || l.createdAt)
            : (l.assignedTo?.assignedAt || l.createdTime || l.createdAt)
      const refDate = refDateRaw ? new Date(refDateRaw) : null
      if (start && (!refDate || refDate < start)) continue
      if (end && (!refDate || refDate > end)) continue

      filteredLeads.push({
        ...l,
        _effProgram: effProgram,
        _effSource: effSource,
        _refDate: refDate || new Date(),
      })
    }

    const advisorMap = new Map()
    for (const rep of scopedReps) {
      const idStr = rep._id.toString()
      advisorMap.set(idStr, {
        repId: idStr,
        name: rep.name,
        title: rep.title || 'Admissions Counselor',
        groupName: repToGroupName.get(idStr) || 'Ungrouped',
        active: rep.active !== false,
        totalAssigned: 0,
        convertedCount: 0,
        convertedTurnover: 0,
        convertedRevenue: 0,
        onboardedCount: 0,
        onboardedTurnover: 0,
        onboardedRevenue: 0,
        admissionCount: 0,
        admissionTurnover: 0,
        admissionRevenue: 0,
        leads: [],
      })
    }

    const kpiTotals = {
      totalAssigned: filteredLeads.length,
      convertedCount: 0,
      convertedTurnover: 0,
      convertedRevenue: 0,
      onboardedCount: 0,
      onboardedTurnover: 0,
      onboardedRevenue: 0,
      admissionCount: 0,
      admissionTurnover: 0,
      admissionRevenue: 0,
    }

    const monthlyMap = new Map()

    for (const l of filteredLeads) {
      const rId = l.assignedTo?.repId ? String(l.assignedTo.repId) : ''
      const stat = advisorMap.get(rId)
      if (stat) stat.totalAssigned++

      const st = l.leadStatus
      if (st !== 'CONVERTED BUSINESS' && st !== 'ONBOARDED BUSINESS') continue

      const fees = Number(l.courseFees) || 0
      const paid = Number(l.paidAmount) || 0
      const pending = Math.max(0, fees - paid)

      kpiTotals.admissionCount++
      kpiTotals.admissionTurnover += fees
      kpiTotals.admissionRevenue += paid

      if (st === 'CONVERTED BUSINESS') {
        kpiTotals.convertedCount++
        kpiTotals.convertedTurnover += fees
        kpiTotals.convertedRevenue += paid
      } else {
        kpiTotals.onboardedCount++
        kpiTotals.onboardedTurnover += fees
        kpiTotals.onboardedRevenue += paid
      }

      const monthKey = `${l._refDate.getFullYear()}-${String(l._refDate.getMonth() + 1).padStart(2, '0')}`
      if (!monthlyMap.has(monthKey)) {
        monthlyMap.set(monthKey, {
          month: monthKey,
          convertedCount: 0,
          onboardedCount: 0,
          admissionCount: 0,
          admissionTurnover: 0,
          admissionRevenue: 0,
        })
      }
      const mRow = monthlyMap.get(monthKey)
      mRow.admissionCount++
      mRow.admissionTurnover += fees
      mRow.admissionRevenue += paid
      if (st === 'CONVERTED BUSINESS') mRow.convertedCount++
      else mRow.onboardedCount++

      if (stat) {
        stat.admissionCount++
        stat.admissionTurnover += fees
        stat.admissionRevenue += paid
        if (st === 'CONVERTED BUSINESS') {
          stat.convertedCount++
          stat.convertedTurnover += fees
          stat.convertedRevenue += paid
        } else {
          stat.onboardedCount++
          stat.onboardedTurnover += fees
          stat.onboardedRevenue += paid
        }
        stat.leads.push({
          id: l._id.toString(),
          fullName: l.fullName,
          phone: l.phone || '',
          email: l.email || '',
          program: l._effProgram,
          source: l._effSource,
          leadStatus: st,
          courseFees: fees,
          paidAmount: paid,
          pendingBalance: pending,
          date: l._refDate,
        })
      }
    }

    const byAdvisor = Array.from(advisorMap.values())
      .map(s => ({
        ...s,
        pendingBalance: Math.max(0, s.admissionTurnover - s.admissionRevenue),
        collectionRate: s.admissionTurnover > 0 ? Math.round((s.admissionRevenue / s.admissionTurnover) * 100) : 0,
        admissionRate: s.totalAssigned > 0 ? Number(((s.admissionCount / s.totalAssigned) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.admissionRevenue - a.admissionRevenue || b.admissionTurnover - a.admissionTurnover || b.admissionCount - a.admissionCount)

    const monthlyTrend = Array.from(monthlyMap.values())
      .map(m => ({
        ...m,
        pendingBalance: Math.max(0, m.admissionTurnover - m.admissionRevenue),
      }))
      .sort((a, b) => b.month.localeCompare(a.month))

    const allScopeReps = allowedRepIds
      ? allRepsRaw.filter(r => allowedRepIds.includes(r._id.toString()))
      : allRepsRaw

    res.status(200).json({
      success: true,
      meta: { period, isAdmin, isManager },
      kpiTotals: {
        ...kpiTotals,
        pendingBalance: Math.max(0, kpiTotals.admissionTurnover - kpiTotals.admissionRevenue),
        collectionRate:
          kpiTotals.admissionTurnover > 0
            ? Math.round((kpiTotals.admissionRevenue / kpiTotals.admissionTurnover) * 100)
            : 0,
        admissionRate:
          kpiTotals.totalAssigned > 0
            ? Number(((kpiTotals.admissionCount / kpiTotals.totalAssigned) * 100).toFixed(1))
            : 0,
      },
      byAdvisor,
      monthlyTrend,
      filterOptions: {
        counselors: allScopeReps.map(r => ({ id: r._id.toString(), name: r.name, active: r.active !== false })),
        teams: visibleGroups.map(g => ({ id: g._id.toString(), name: g.name })),
        programs: Array.from(programSet).sort(),
        sources: Array.from(sourceSet).sort(),
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/my-action-summary
// Compact Daily Action Strip KPIs for Sales Advisors (or Team View for Managers)
// Returns live DB totals independent of table pagination/filters
// -------------------------------------------------------------
export const getMyActionSummary = async (req, res) => {
  try {
    const scopeParam = String(req.query.scope || 'self').toLowerCase()
    const callerId = String(req.user?._id || req.user?.id || '')
    const isManager = req.user?.role === 'manager' || Boolean(req.user?.isGroupManager)
    const isAdmin = req.user?.role === 'admin'

    let repFilter = null
    if (scopeParam === 'team' && (isManager || isAdmin)) {
      const scope = await resolveManagerReportScope(req.user)
      if (scope.allowedRepIds && scope.allowedRepIds.length > 0) {
        const objIds = scope.allowedRepIds
          .filter(id => mongoose.Types.ObjectId.isValid(id))
          .map(id => new mongoose.Types.ObjectId(id))
        repFilter = {
          $or: [
            { 'assignedTo.repId': { $in: objIds } },
            { 'assignedTo.repId': { $in: scope.allowedRepIds } },
          ],
        }
      }
    } else if (callerId) {
      const orConds = [{ 'assignedTo.repId': callerId }]
      if (mongoose.Types.ObjectId.isValid(callerId)) {
        orConds.unshift({ 'assignedTo.repId': new mongoose.Types.ObjectId(callerId) })
      }
      repFilter = { $or: orConds }
    }

    const baseMatch = {
      assignmentStatus: 'ASSIGNED',
      leadStatus: { $ne: 'LOST' },
      ...(repFilter || {}),
    }

    // IST day bounds for Today's & Overdue follow-ups
    const now = new Date()
    const istOffsetMs = 5.5 * 60 * 60 * 1000
    const istNow = new Date(now.getTime() + istOffsetMs)
    const istStartOfDay = new Date(
      Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 0, 0, 0, 0) - istOffsetMs
    )
    const istEndOfDay = new Date(istStartOfDay.getTime() + 24 * 60 * 60 * 1000 - 1)
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)

    const [
      totalAssigned,
      pendingCallsCount,
      todayFollowupsCount,
      overdueFollowupsCount,
      nonConnectCount,
      monthlyBizAgg,
    ] = await Promise.all([
      Lead.countDocuments(baseMatch),
      Lead.countDocuments({
        ...baseMatch,
        status: 'Not Contacted',
        leadStatus: { $nin: ['LOST', 'NON PROSPECT', 'ONBOARDED BUSINESS'] },
      }),
      Lead.countDocuments({
        ...baseMatch,
        leadStatus: { $nin: FOLLOWUP_EXEMPT_STATUSES },
        callbackAt: { $gte: istStartOfDay, $lte: istEndOfDay },
      }),
      Lead.countDocuments({
        ...baseMatch,
        leadStatus: { $nin: FOLLOWUP_EXEMPT_STATUSES },
        callbackAt: { $ne: null, $lt: istStartOfDay },
      }),
      Lead.countDocuments({
        ...baseMatch,
        leadStatus: 'NON-CONNECT',
      }),
      Lead.aggregate([
        {
          $match: {
            assignmentStatus: 'ASSIGNED',
            leadStatus: { $in: BUSINESS_STATUSES },
            ...(repFilter || {}),
            $or: [
              { 'assignedTo.assignedAt': { $gte: monthStart } },
              { updatedAt: { $gte: monthStart } },
            ],
          },
        },
        {
          $group: {
            _id: null,
            businessCount: { $sum: 1 },
            salesRevenue: { $sum: { $ifNull: ['$paidAmount', 0] } },
            businessTurnover: { $sum: { $ifNull: ['$courseFees', 0] } },
            admissionCount: {
              $sum: {
                $cond: [{ $in: ['$leadStatus', ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']] }, 1, 0],
              },
            },
            admissionRevenue: {
              $sum: {
                $cond: [
                  { $in: ['$leadStatus', ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']] },
                  { $ifNull: ['$paidAmount', 0] },
                  0,
                ],
              },
            },
          },
        },
      ]),
    ])

    const biz = monthlyBizAgg[0] || {
      businessCount: 0,
      salesRevenue: 0,
      businessTurnover: 0,
      admissionCount: 0,
      admissionRevenue: 0,
    }

    res.status(200).json({
      success: true,
      totalAssigned,
      pendingCallsCount,
      todayFollowupsCount,
      overdueFollowupsCount,
      nonConnectCount,
      monthlyBusinessCount: biz.businessCount || 0,
      monthlySalesRevenue: biz.salesRevenue || 0,
      monthlyBusinessTurnover: biz.businessTurnover || 0,
      monthlyAdmissionCount: biz.admissionCount || 0,
      monthlyAdmissionRevenue: biz.admissionRevenue || 0,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/role-overview
// Full 2-Section Dashboard Overview (My Lead Dashboard + My Business Dashboard)
// for Sales Advisors (own leads) & Group Managers (team leads, plus optional own-leads toggle if manager also receives leads)
// -------------------------------------------------------------
export const getRoleDashboardOverview = async (req, res) => {
  try {
    const requestedScope = String(req.query.scope || '').toLowerCase()
    const { period = 'current_month', month = '', fromDate = '', toDate = '' } = req.query || {}
    const dateWindow = resolveIncentiveDateWindow({ period, month, fromDate, toDate })
    const dateFilter = {}
    if (dateWindow.start || dateWindow.end) {
      dateFilter.createdTime = {}
      if (dateWindow.start) dateFilter.createdTime.$gte = dateWindow.start
      if (dateWindow.end) dateFilter.createdTime.$lte = dateWindow.end
    }
    const crmSettings = await getOrCreateCrmSettings()
    const incentiveConfig = getEffectiveIncentiveConfig(crmSettings)
    const callerId = String(req.user?._id || req.user?.id || '')
    const isAdmin = req.user?.role === 'admin'
    const isManager = !isAdmin && (req.user?.role === 'manager' || Boolean(req.user?.isGroupManager))

    // Load live user record to reliably know whether a manager also receives personal leads
    const callerDoc = mongoose.Types.ObjectId.isValid(callerId)
      ? await User.findById(callerId).select('name role isGroupManager receiveLeads groupId').lean()
      : null
    const managerReceivesLeads = callerDoc ? callerDoc.receiveLeads !== false : req.user?.receiveLeads !== false

    // Determine effective scope:
    // - Regular Sales Rep: strictly 'self'
    // - Any Group Manager (both Manage-Only who may add manual self leads AND Manager + Sales):
    //   'team' by default, toggleable to 'self'
    let effectiveScope = 'self'
    let canToggleScope = false
    if (isManager) {
      canToggleScope = true
      effectiveScope = requestedScope === 'self' ? 'self' : 'team'
    }

    let repFilter = null
    let teamRepIds = []
    let teamName = ''

    if (effectiveScope === 'team' && isManager) {
      const scope = await resolveManagerReportScope(req.user)
      teamRepIds = scope.allowedRepIds || [callerId]
      teamName = (scope.managedGroups || []).map(g => g.name).filter(Boolean).join(', ')
      const objIds = teamRepIds
        .filter(id => mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id))
      repFilter = {
        $or: [
          { 'assignedTo.repId': { $in: objIds } },
          { 'assignedTo.repId': { $in: teamRepIds } },
        ],
      }
    } else {
      const orSelf = [{ 'assignedTo.repId': callerId }]
      if (mongoose.Types.ObjectId.isValid(callerId)) {
        orSelf.unshift({ 'assignedTo.repId': new mongoose.Types.ObjectId(callerId) })
      }
      repFilter = { $or: orSelf }
    }

    const assignedMatch = {
      assignmentStatus: 'ASSIGNED',
      leadStatus: { $ne: 'LOST' },
      ...repFilter,
      ...dateFilter,
    }

    const [
      assignedCount,
      newLeadsCount,
      contactedCount,
      nonConnectCount,
      nonProspectCount,
      hotCount,
      warmCount,
      coldCount,
      lostCount,
      businessAgg,
    ] = await Promise.all([
      Lead.countDocuments(assignedMatch),
      Lead.countDocuments({
        ...assignedMatch,
        $or: [{ leadStatus: 'NEW LEAD' }, { leadStatus: { $exists: false } }, { leadStatus: null }],
      }),
      Lead.countDocuments({ ...assignedMatch, status: 'Contacted' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'NON-CONNECT' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'NON PROSPECT' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'HOT' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'WARM' }),
      Lead.countDocuments({ ...assignedMatch, leadStatus: 'COLD' }),
      Lead.countDocuments({ assignmentStatus: 'ASSIGNED', leadStatus: 'LOST', ...repFilter, ...dateFilter }),
      Lead.aggregate([
        { $match: { assignmentStatus: 'ASSIGNED', leadStatus: { $in: BUSINESS_STATUSES }, ...repFilter, ...dateFilter } },
        {
          $group: {
            _id: null,
            qualifiedCount: { $sum: { $cond: [{ $eq: ['$leadStatus', 'QUALIFIED BUSINESS'] }, 1, 0] } },
            convertedCount: { $sum: { $cond: [{ $eq: ['$leadStatus', 'CONVERTED BUSINESS'] }, 1, 0] } },
            onboardedCount: { $sum: { $cond: [{ $eq: ['$leadStatus', 'ONBOARDED BUSINESS'] }, 1, 0] } },
            businessTurnover: { $sum: { $ifNull: ['$courseFees', 0] } },
            salesRevenue: { $sum: { $ifNull: ['$paidAmount', 0] } },
            admissionCount: {
              $sum: {
                $cond: [{ $in: ['$leadStatus', ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']] }, 1, 0],
              },
            },
            admissionTurnover: {
              $sum: {
                $cond: [
                  { $in: ['$leadStatus', ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']] },
                  { $ifNull: ['$courseFees', 0] },
                  0,
                ],
              },
            },
            admissionRevenue: {
              $sum: {
                $cond: [
                  { $in: ['$leadStatus', ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS']] },
                  { $ifNull: ['$paidAmount', 0] },
                  0,
                ],
              },
            },
          },
        },
      ]),
    ])

    const biz = businessAgg[0] || {
      qualifiedCount: 0,
      convertedCount: 0,
      onboardedCount: 0,
      businessTurnover: 0,
      salesRevenue: 0,
      admissionCount: 0,
      admissionTurnover: 0,
      admissionRevenue: 0,
    }

    const aggregateBusinessCount =
      (biz.qualifiedCount || 0) + (biz.convertedCount || 0) + (biz.onboardedCount || 0)
    const contactRate = assignedCount > 0 ? Math.round((contactedCount / assignedCount) * 100) : 0
    const leadConversionRate =
      assignedCount > 0 ? Number(((aggregateBusinessCount / assignedCount) * 100).toFixed(1)) : 0
    const businessConversionRate =
      aggregateBusinessCount > 0
        ? Number((((biz.onboardedCount || 0) / aggregateBusinessCount) * 100).toFixed(1))
        : 0

    // Team Counselors Quick Snapshot (strictly for Manager Team view)
    let teamRepsReport = []
    if (effectiveScope === 'team' && isManager && teamRepIds.length > 0) {
      const objIds = teamRepIds
        .filter(id => mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id))
      const teamUsers = await User.find({
        _id: { $in: objIds },
        active: { $ne: false },
        receiveLeads: { $ne: false },
      })
        .select('_id name title role avatar specialty')
        .sort({ name: 1 })
        .lean()

      teamRepsReport = await Promise.all(
        teamUsers.map(async rep => {
          const repMatch = {
            assignmentStatus: 'ASSIGNED',
            leadStatus: { $ne: 'LOST' },
            $or: [{ 'assignedTo.repId': rep._id }, { 'assignedTo.repId': rep._id.toString() }],
          }
          const [totalAssigned, activeCount, repContacted, admAgg] = await Promise.all([
            Lead.countDocuments(repMatch),
            Lead.countDocuments({
              ...repMatch,
              isDropped: { $ne: true },
              isCompleted: { $ne: true },
              leadStatus: { $nin: ['NON PROSPECT', 'CONVERTED BUSINESS', 'ONBOARDED BUSINESS'] },
            }),
            Lead.countDocuments({ ...repMatch, status: 'Contacted' }),
            Lead.aggregate([
              {
                $match: {
                  assignmentStatus: 'ASSIGNED',
                  leadStatus: { $in: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'] },
                  $or: [{ 'assignedTo.repId': rep._id }, { 'assignedTo.repId': rep._id.toString() }],
                  ...dateFilter,
                },
              },
              {
                $group: {
                  _id: null,
                  admissionCount: { $sum: 1 },
                  admissionTurnover: { $sum: { $ifNull: ['$courseFees', 0] } },
                  admissionRevenue: { $sum: { $ifNull: ['$paidAmount', 0] } },
                },
              },
            ]),
          ])
          const adm = admAgg[0] || { admissionCount: 0, admissionTurnover: 0, admissionRevenue: 0 }
          return {
            id: rep._id.toString(),
            name: rep.name,
            title: rep.title || 'Admissions Counselor',
            avatar: rep.avatar || (rep.name || 'C').slice(0, 2).toUpperCase(),
            specialty: rep.specialty || 'Admissions',
            totalAssigned,
            activeCount,
            contactedCount: repContacted,
            contactRate: totalAssigned > 0 ? Math.round((repContacted / totalAssigned) * 100) : 0,
            admissionCount: adm.admissionCount || 0,
            admissionTurnover: adm.admissionTurnover || 0,
            admissionRevenue: adm.admissionRevenue || 0,
          }
        })
      )
    }

    // Monthly Receipt-Based Incentive Summary for this Sales Rep / Group Manager
    const incScopeMatch = isManager
      ? (() => {
          const allIds = Array.from(new Set([...(teamRepIds || []), callerId].filter(Boolean)))
          const objIds = allIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id))
          return {
            assignmentStatus: 'ASSIGNED',
            $or: [{ 'assignedTo.repId': { $in: objIds } }, { 'assignedTo.repId': { $in: allIds } }],
          }
        })()
      : { assignmentStatus: 'ASSIGNED', ...repFilter }

    const incCandidateLeads = await Lead.find({
      ...incScopeMatch,
      $or: [
        { paidAmount: { $gt: 0 } },
        { 'paymentReceipts.0': { $exists: true } },
        { leadStatus: { $in: BUSINESS_STATUSES } },
      ],
    })
      .select('fullName phone businessProgramName courseProgram leadStatus assignedTo groupId courseFees agreedAmount discountAmount paidAmount paymentReceipts milestoneHistory updatedAt createdAt')
      .lean()

    const evaluatedInc = incCandidateLeads.map(l =>
      evaluateLeadIncentive(l, { start: dateWindow.start, end: dateWindow.end, ...incentiveConfig })
    )

    const personalEvaluated = evaluatedInc.filter(e => e.assignedRepId === callerId)
    const personalEligible = personalEvaluated.filter(e => e.isEligible)
    const personalInProgress = personalEvaluated
      .filter(e => !e.isEligible && !e.alreadyUnlockedEarlier && (e.cumulativeAtEnd > 0 || BUSINESS_STATUSES.includes(e.leadStatus)))
      .sort((a, b) => b.progressPct - a.progressPct)
    const personalEligibleAmount = personalEligible.reduce((s, e) => s + e.eligibleAmount, 0)
    const personalCommissionEarned = Math.round((personalEligibleAmount * incentiveConfig.salesCommissionPct) / 100)

    // Team members ONLY (strictly excluding manager's own personal leads) for Manager Team 5% Incentive
    const teamOnlyEvaluated = isManager ? evaluatedInc.filter(e => e.assignedRepId !== callerId) : []
    const teamEligible = teamOnlyEvaluated.filter(e => e.isEligible)
    const teamInProgress = teamOnlyEvaluated
      .filter(e => !e.isEligible && !e.alreadyUnlockedEarlier && (e.cumulativeAtEnd > 0 || BUSINESS_STATUSES.includes(e.leadStatus)))
      .sort((a, b) => b.progressPct - a.progressPct)
    const teamEligibleAmount = teamEligible.reduce((s, e) => s + e.eligibleAmount, 0)
    const teamManagerCommissionEarned = Math.round((teamEligibleAmount * incentiveConfig.managerCommissionPct) / 100)

    const incentiveSummary = {
      config: incentiveConfig,
      periodMeta: {
        period: dateWindow.period,
        label: dateWindow.label,
        monthKey: dateWindow.monthKey,
        daysLeftInMonth: dateWindow.daysLeftInMonth,
      },
      isManageOnly: isManager && !managerReceivesLeads,
      personal: {
        eligibleLeadsCount: personalEligible.length,
        eligibleAmount: personalEligibleAmount,
        commissionEarned: personalCommissionEarned,
        eligibleLeads: personalEligible,
        inProgressLeads: personalInProgress,
      },
      team: isManager
        ? {
            teamName,
            eligibleLeadsCount: teamEligible.length,
            eligibleAmount: teamEligibleAmount,
            managerCommissionEarned: teamManagerCommissionEarned,
            eligibleLeads: teamEligible,
            inProgressLeads: teamInProgress,
          }
        : null,
    }

    res.status(200).json({
      success: true,
      meta: {
        scope: effectiveScope,
        isManager,
        managerReceivesLeads,
        canToggleScope,
        teamName,
        teamMemberCount: teamRepsReport.length,
        period: dateWindow.period,
        periodLabel: dateWindow.label,
        daysLeftInMonth: dateWindow.daysLeftInMonth,
      },
      incentiveSummary,
      newLeadsCount,
      assignedCount,
      contactedCount,
      contactRate,
      nonConnectCount,
      nonProspectCount,
      hotCount,
      warmCount,
      coldCount,
      lostCount,
      qualifiedCount: biz.qualifiedCount || 0,
      convertedCount: biz.convertedCount || 0,
      onboardedCount: biz.onboardedCount || 0,
      aggregateBusinessCount,
      businessTurnover: biz.businessTurnover || 0,
      leadConversionRate,
      businessConversionRate,
      salesRevenueCount: aggregateBusinessCount,
      salesRevenue: biz.salesRevenue || 0,
      admissionCount: biz.admissionCount || 0,
      admissionTurnover: biz.admissionTurnover || 0,
      admissionRevenue: biz.admissionRevenue || 0,
      teamRepsReport,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/incentives - Monthly Receipt-Based Incentive & Commission Report
// Role-scoped: Admin (all), Group Manager (team + own), Sales Advisor (own)
// Strict monthly rule: A lead must collect >= thresholdAmount INSIDE the selected period to be eligible.
// -------------------------------------------------------------
export const getIncentiveReport = async (req, res) => {
  try {
    const { period = 'current_month', month = '', fromDate = '', toDate = '' } = req.query || {}
    const dateWindow = resolveIncentiveDateWindow({ period, month, fromDate, toDate })
    const crmSettings = await getOrCreateCrmSettings()
    const config = getEffectiveIncentiveConfig(crmSettings)

    const callerId = String(req.user?._id || req.user?.id || '')
    const isAdmin = req.user?.role === 'admin'
    const isManager = !isAdmin && (req.user?.role === 'manager' || Boolean(req.user?.isGroupManager))

    let allowedRepIdSet = null
    let managedGroups = []

    if (isAdmin) {
      managedGroups = await CounselorGroup.find({}).lean()
    } else if (isManager) {
      const scope = await resolveManagerReportScope(req.user)
      allowedRepIdSet = new Set([...(scope.allowedRepIds || []), callerId].map(String))
      managedGroups = scope.managedGroups || []
    } else {
      allowedRepIdSet = new Set([callerId])
    }

    const repFilter = { role: { $in: ['sales', 'manager'] }, active: { $ne: false } }
    if (allowedRepIdSet) {
      const objIds = Array.from(allowedRepIdSet)
        .filter(id => mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id))
      repFilter._id = { $in: objIds }
    }

    const [reps, candidateLeads] = await Promise.all([
      User.find(repFilter).select('name email role title isGroupManager receiveLeads groupId').lean(),
      Lead.find({
        assignmentStatus: 'ASSIGNED',
        $or: [
          { paidAmount: { $gt: 0 } },
          { 'paymentReceipts.0': { $exists: true } },
          { leadStatus: { $in: BUSINESS_STATUSES } },
        ],
      })
        .select('fullName phone businessProgramName courseProgram leadStatus assignedTo groupId courseFees agreedAmount discountAmount paidAmount paymentReceipts milestoneHistory updatedAt createdAt')
        .lean(),
    ])

    // Filter leads to role scope and evaluate strict period-paid eligibility
    const scopedEvaluated = candidateLeads
      .map(l => evaluateLeadIncentive(l, { start: dateWindow.start, end: dateWindow.end, ...config }))
      .filter(e => {
        if (allowedRepIdSet && !allowedRepIdSet.has(e.assignedRepId)) return false
        return e.periodPaid > 0 || BUSINESS_STATUSES.includes(e.leadStatus)
      })
      .sort((a, b) => Number(b.isEligible) - Number(a.isEligible) || b.periodPaid - a.periodPaid)

    // Group Manager map
    const groupByManagerId = new Map()
    managedGroups.forEach(g => {
      if (g.managerId) groupByManagerId.set(String(g.managerId), g)
    })

    // 1. Per Sales Rep breakdown (includes Manage-Only managers if they have manually added own leads)
    const bySalesRep = reps
      .filter(r => r.receiveLeads !== false || scopedEvaluated.some(e => e.assignedRepId === r._id.toString()))
      .map(r => {
        const rid = r._id.toString()
        const repLeads = scopedEvaluated.filter(e => e.assignedRepId === rid)
        const eligible = repLeads.filter(e => e.isEligible)
        const inProgress = repLeads.filter(e => !e.isEligible && !e.alreadyUnlockedEarlier && e.cumulativeAtEnd > 0)
        const eligibleAmount = eligible.reduce((s, e) => s + e.eligibleAmount, 0)
        const inProgressPaid = inProgress.reduce((s, e) => s + e.cumulativeAtEnd, 0)
        const commissionEarned = Math.round((eligibleAmount * config.salesCommissionPct) / 100)
        let progressPct = 0
        let remainingToNextUnlock = config.thresholdAmount
        if (inProgress.length > 0) {
          const closest = [...inProgress].sort((a, b) => b.progressPct - a.progressPct)[0]
          progressPct = closest.progressPct
          remainingToNextUnlock = closest.remainingToUnlock
        } else if (eligible.length > 0) {
          progressPct = 100
          remainingToNextUnlock = 0
        }
        const eligibleLeadsList = eligible.map(e => ({
          leadId: e.leadId,
          fullName: e.fullName,
          phone: e.phone,
          courseProgram: e.courseProgram,
          leadStatus: e.leadStatus,
          assignedRepName: e.assignedRepName,
          courseFees: e.courseFees,
          agreedAmount: e.agreedAmount,
          discountAmount: e.discountAmount,
          balanceDue: e.balanceDue,
          lifetimePaid: e.lifetimePaid,
          periodPaid: e.eligibleAmount,
          lastPaidDate: e.lastPaidDate,
          transactions: e.transactions || [],
        }))

        const completableLeadsList = repLeads
          .filter(e => !e.isEligible && !e.alreadyUnlockedEarlier && (e.cumulativeAtEnd > 0 || BUSINESS_STATUSES.includes(e.leadStatus)))
          .sort((a, b) => (b.progressPct - a.progressPct) || (b.cumulativeAtEnd - a.cumulativeAtEnd))
          .map(e => ({
            leadId: e.leadId,
            fullName: e.fullName,
            phone: e.phone,
            courseProgram: e.courseProgram,
            leadStatus: e.leadStatus,
            assignedRepName: e.assignedRepName,
            courseFees: e.courseFees,
            agreedAmount: e.agreedAmount,
            balanceDue: e.balanceDue,
            lifetimePaid: e.lifetimePaid,
            periodPaid: e.cumulativeAtEnd,
            progressPct: e.progressPct,
            remainingToUnlock: e.remainingToUnlock,
            potentialUnlockIncentive: Math.round((config.thresholdAmount * config.salesCommissionPct) / 100),
          }))

        return {
          repId: rid,
          name: r.name,
          title: r.title || 'Admissions Counselor',
          eligibleLeadsCount: eligible.length,
          eligibleAmount,
          eligibleLeadsList,
          completableLeadsList,
          commissionEarned,
          inProgressLeadsCount: inProgress.length,
          inProgressPaid,
          progressPct,
          remainingToNextUnlock,
        }
      })
      .sort((a, b) => b.commissionEarned - a.commissionEarned || b.eligibleAmount - a.eligibleAmount)

    // 2. Per Group Manager breakdown (Strictly separate: 5% on team members ONLY + 10% on own leads)
    const byManager = reps
      .filter(r => Boolean(r.isGroupManager || r.role === 'manager'))
      .map(m => {
        const mid = m._id.toString()
        const grp = groupByManagerId.get(mid) || null
        const memberOnlySet = new Set((grp?.memberIds || []).map(String).filter(id => id !== mid))
        const isManageOnly = m.receiveLeads === false
        // Team leads for manager 5% override: team members ONLY (manager's own personal leads excluded)
        const teamLeads = scopedEvaluated.filter(e => memberOnlySet.has(e.assignedRepId))
        const teamEligible = teamLeads.filter(e => e.isEligible)
        const teamInProgress = teamLeads.filter(e => !e.isEligible && !e.alreadyUnlockedEarlier && e.cumulativeAtEnd > 0)
        const teamEligibleAmount = teamEligible.reduce((s, e) => s + e.eligibleAmount, 0)
        const managerCommissionEarned = Math.round((teamEligibleAmount * config.managerCommissionPct) / 100)

        // Manager's own personal leads (10% personal incentive — available for BOTH Manage-Only and Sales+Mgr)
        const ownLeads = scopedEvaluated.filter(e => e.assignedRepId === mid && e.isEligible)
        const personalEligibleAmount = ownLeads.reduce((s, e) => s + e.eligibleAmount, 0)
        const personalCommissionEarned = Math.round((personalEligibleAmount * config.salesCommissionPct) / 100)

        const eligibleLeadsList = teamEligible.map(e => ({
          leadId: e.leadId,
          fullName: e.fullName,
          phone: e.phone,
          courseProgram: e.courseProgram,
          leadStatus: e.leadStatus,
          assignedRepName: e.assignedRepName,
          courseFees: e.courseFees,
          agreedAmount: e.agreedAmount,
          discountAmount: e.discountAmount,
          balanceDue: e.balanceDue,
          lifetimePaid: e.lifetimePaid,
          periodPaid: e.eligibleAmount,
          lastPaidDate: e.lastPaidDate,
          transactions: e.transactions || [],
        }))

        const completableLeadsList = teamLeads
          .filter(e => !e.isEligible && !e.alreadyUnlockedEarlier && (e.cumulativeAtEnd > 0 || BUSINESS_STATUSES.includes(e.leadStatus)))
          .sort((a, b) => (b.progressPct - a.progressPct) || (b.cumulativeAtEnd - a.cumulativeAtEnd))
          .map(e => ({
            leadId: e.leadId,
            fullName: e.fullName,
            phone: e.phone,
            courseProgram: e.courseProgram,
            leadStatus: e.leadStatus,
            assignedRepName: e.assignedRepName,
            courseFees: e.courseFees,
            agreedAmount: e.agreedAmount,
            balanceDue: e.balanceDue,
            lifetimePaid: e.lifetimePaid,
            periodPaid: e.cumulativeAtEnd,
            progressPct: e.progressPct,
            remainingToUnlock: e.remainingToUnlock,
            potentialUnlockIncentive: Math.round((config.thresholdAmount * config.managerCommissionPct) / 100),
          }))

        return {
          managerId: mid,
          name: m.name,
          teamName: grp?.name || 'Unassigned Group',
          isManageOnly,
          teamEligibleLeadsCount: teamEligible.length,
          teamInProgressLeadsCount: teamInProgress.length,
          teamEligibleAmount,
          eligibleLeadsList,
          completableLeadsList,
          managerCommissionEarned,
          personalEligibleAmount,
          personalCommissionEarned,
          totalCommissionEarned: managerCommissionEarned + personalCommissionEarned,
        }
      })
      .sort((a, b) => b.totalCommissionEarned - a.totalCommissionEarned)

    const totalEligibleRevenue = scopedEvaluated.filter(e => e.isEligible).reduce((s, e) => s + e.eligibleAmount, 0)
    const totalSalesCommission = bySalesRep.reduce((s, r) => s + r.commissionEarned, 0)
    const totalManagerCommission = byManager.reduce((s, m) => s + m.managerCommissionEarned, 0)

    res.status(200).json({
      success: true,
      config,
      periodMeta: {
        period: dateWindow.period,
        label: dateWindow.label,
        monthKey: dateWindow.monthKey,
        daysLeftInMonth: dateWindow.daysLeftInMonth,
      },
      summary: {
        totalEligibleRevenue,
        totalSalesCommission,
        totalManagerCommission,
        totalPayout: totalSalesCommission + totalManagerCommission,
        eligibleLeadsCount: scopedEvaluated.filter(e => e.isEligible).length,
        inProgressLeadsCount: scopedEvaluated.filter(e => !e.isEligible && !e.alreadyUnlockedEarlier && e.cumulativeAtEnd > 0).length,
      },
      bySalesRep,
      byManager,
      leads: scopedEvaluated,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/stats/report-leads - Reusable Drill-Down Lead List for Reports
// Supports: period, fromDate, toDate, dateBasis ('allocation'|'creation'),
//           repId, groupId, programName, source, leadStatus, bucket
// -------------------------------------------------------------
export const getReportLeads = async (req, res) => {
  try {
    const {
      period = 'till_date',
      fromDate = '',
      toDate = '',
      dateBasis = 'creation',
      repId = '',
      groupId = '',
      programName = '',
      source = '',
      leadStatus = '',
      bucket = '',
      limit = 250,
    } = req.query || {}

    const callerId = String(req.user?._id || req.user?.id || '')
    const isAdmin = req.user?.role === 'admin'
    const isManager = !isAdmin && (req.user?.role === 'manager' || Boolean(req.user?.isGroupManager))

    let allowedRepIds = null
    if (isManager) {
      const scope = await resolveManagerReportScope(req.user)
      allowedRepIds = Array.from(new Set([...(scope.allowedRepIds || []), callerId].map(String)))
    } else if (!isAdmin) {
      allowedRepIds = [callerId]
    }

    const andConditions = [{ assignmentStatus: 'ASSIGNED' }]

    // Date filter
    const dateWindow = resolveIncentiveDateWindow({ period, fromDate, toDate })
    if (dateWindow.start || dateWindow.end) {
      const range = {}
      if (dateWindow.start) range.$gte = dateWindow.start
      if (dateWindow.end) range.$lte = dateWindow.end
      if (dateBasis === 'allocation') {
        andConditions.push({
          $or: [
            { 'assignedTo.assignedAt': range },
            { 'assignedTo.assignedAt': { $exists: false }, createdTime: range },
            { 'assignedTo.assignedAt': null, createdTime: range },
          ],
        })
      } else {
        andConditions.push({ createdTime: range })
      }
    }

    // Role / Rep filter
    const cleanRepId = repId && repId !== 'All' ? String(repId).trim() : ''
    if (cleanRepId) {
      if (allowedRepIds && !allowedRepIds.includes(cleanRepId)) {
        return res.status(200).json({ success: true, total: 0, leads: [] })
      }
      const repOr = [{ 'assignedTo.repId': cleanRepId }]
      if (mongoose.Types.ObjectId.isValid(cleanRepId)) {
        repOr.push({ 'assignedTo.repId': new mongoose.Types.ObjectId(cleanRepId) })
      }
      andConditions.push({ $or: repOr })
    } else if (allowedRepIds) {
      const objIds = allowedRepIds
        .filter(id => mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id))
      andConditions.push({
        $or: [{ 'assignedTo.repId': { $in: objIds } }, { 'assignedTo.repId': { $in: allowedRepIds } }],
      })
    }

    // Group filter
    if (groupId && groupId !== 'All') {
      const grpOr = [{ groupId: String(groupId) }]
      if (mongoose.Types.ObjectId.isValid(groupId)) {
        grpOr.push({ groupId: new mongoose.Types.ObjectId(groupId) })
      }
      andConditions.push({ $or: grpOr })
    }

    // Course Program filter
    if (programName && programName !== 'All') {
      const escaped = String(programName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const rx = new RegExp(`^${escaped}$`, 'i')
      andConditions.push({
        $or: [{ businessProgramName: rx }, { courseProgram: rx }],
      })
    }

    // Source filter
    if (source && source !== 'All') {
      andConditions.push({ source: String(source).trim() })
    }

    // Specific leadStatus or bucket filter
    if (leadStatus && leadStatus !== 'All') {
      const st = String(leadStatus).toUpperCase().trim()
      if (st === 'NEW LEAD') {
        andConditions.push({
          $or: [{ leadStatus: 'NEW LEAD' }, { leadStatus: { $exists: false } }, { leadStatus: null }],
        })
      } else {
        andConditions.push({ leadStatus: st })
      }
    } else if (bucket) {
      const b = String(bucket).toLowerCase().trim()
      if (b === 'connected') {
        andConditions.push({ status: 'Contacted' })
      } else if (b === 'aggregate_business' || b === 'sales_revenue' || b === 'business_value') {
        andConditions.push({ leadStatus: { $in: BUSINESS_STATUSES } })
      } else if (b === 'collected') {
        andConditions.push({ leadStatus: { $in: BUSINESS_STATUSES }, paidAmount: { $gt: 0 } })
      } else if (b === 'pending_balance') {
        andConditions.push({ leadStatus: { $in: BUSINESS_STATUSES } })
      } else if (b === 'admission_revenue' || b === 'admissions') {
        andConditions.push({ leadStatus: { $in: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'] } })
      } else if (b === 'other_status') {
        andConditions.push({
          leadStatus: { $nin: ['HOT', 'WARM', 'COLD', 'LOST', 'NON-CONNECT', 'NON PROSPECT'] },
        })
      }
    }

    const maxLimit = Math.min(500, Math.max(10, Number(limit) || 250))
    const query = andConditions.length === 1 ? andConditions[0] : { $and: andConditions }

    const rawLeads = await Lead.find(query)
      .select(
        'fullName phone email source businessProgramName courseProgram leadStatus status assignedTo courseFees agreedAmount discountAmount paidAmount paymentReceipts createdTime createdAt'
      )
      .sort({ createdTime: -1, createdAt: -1 })
      .limit(maxLimit)
      .lean()

    let mapped = rawLeads.map(l => {
      const courseFees = l.courseFees != null ? Number(l.courseFees) : null
      const agreedAmount = l.agreedAmount != null ? Number(l.agreedAmount) : null
      const effectiveFee = agreedAmount != null ? agreedAmount : courseFees
      const paidAmount = Number(l.paidAmount) || 0
      const balanceDue = effectiveFee != null ? Math.max(0, effectiveFee - paidAmount) : null
      const receipts = Array.isArray(l.paymentReceipts) ? l.paymentReceipts : []
      const transactions = receipts
        .filter(r => (Number(r?.amount) || 0) > 0)
        .map((r, idx) => ({
          id: r?._id ? String(r._id) : `rcpt-${idx}`,
          amount: Number(r.amount) || 0,
          receiptDate: r?.receiptDate || r?.createdAt || null,
          paymentMode: r?.paymentMode || 'UPI',
          referenceNo: r?.referenceNo || '',
          note: r?.note || '',
          recordedBy: r?.recordedBy?.name || 'System',
        }))
        .sort((a, b) => new Date(b.receiptDate || 0).getTime() - new Date(a.receiptDate || 0).getTime())

      return {
        leadId: l._id.toString(),
        fullName: l.fullName || 'Student',
        phone: l.phone || '',
        email: l.email || '',
        source: l.source || '',
        courseProgram: l.businessProgramName || l.courseProgram || '',
        leadStatus: l.leadStatus || 'NEW LEAD',
        assignedRepName: l.assignedTo?.repName || 'Unassigned',
        assignedAt: l.assignedTo?.assignedAt || null,
        createdTime: l.createdTime || l.createdAt || null,
        courseFees,
        agreedAmount,
        effectiveFee,
        discountAmount: Number(l.discountAmount) || 0,
        paidAmount,
        balanceDue,
        transactions,
      }
    })

    if (String(bucket).toLowerCase() === 'pending_balance') {
      mapped = mapped.filter(l => (l.balanceDue || 0) > 0)
    }

    const totalFees = mapped.reduce((s, l) => s + (l.effectiveFee || 0), 0)
    const totalPaid = mapped.reduce((s, l) => s + (l.paidAmount || 0), 0)
    const totalBalance = mapped.reduce((s, l) => s + (l.balanceDue || 0), 0)

    res.status(200).json({
      success: true,
      total: mapped.length,
      summary: { totalFees, totalPaid, totalBalance },
      leads: mapped,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}
