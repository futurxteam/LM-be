import crypto from 'crypto'
import mongoose from 'mongoose'
import PublicFormLink from '../models/PublicFormLink.js'
import Lead from '../models/Lead.js'
import User from '../models/User.js'
import CounselorGroup from '../models/CounselorGroup.js'
import CourseProgram, { ensureDefaultPrograms } from '../models/CourseProgram.js'
import { sanitizePhone } from '../utils/leadParser.js'
import { findDuplicateLeadByPhone, normalizePhone, getIstClock } from '../utils/leadUtils.js'
import { allocateLead } from '../services/allocationService.js'
import { notifyTelegramEvent } from '../services/telegramService.js'

function resolveAutoRoundRobin(link) {
  if (typeof link?.autoRoundRobin === 'boolean') return link.autoRoundRobin
  return link?.formType !== 'college'
}

async function resolvePublicFormScope(reqUser) {
  const isAdmin = reqUser?.role === 'admin'
  const callerId = String(reqUser?._id || reqUser?.id || '')
  if (isAdmin) {
    return { isAdmin: true, callerId, allowedRepIds: null, groupIds: null }
  }
  const allGroups = await CounselorGroup.find().lean()
  const managedGroups = allGroups.filter(
    g =>
      (g.managerId && String(g.managerId) === callerId) ||
      (reqUser?.groupId && String(g._id) === String(reqUser.groupId))
  )
  const repSet = new Set([callerId])
  const groupIds = []
  for (const g of managedGroups) {
    groupIds.push(g._id)
    if (g.managerId) repSet.add(String(g.managerId))
    for (const m of g.memberIds || []) {
      repSet.add(String(m))
    }
  }
  return {
    isAdmin: false,
    callerId,
    allowedRepIds: Array.from(repSet).filter(id => mongoose.Types.ObjectId.isValid(id)),
    groupIds,
  }
}

async function getEligibleRepsForScope(scope) {
  const query = {
    role: { $in: ['sales', 'manager'] },
    active: { $ne: false },
    receiveLeads: { $ne: false },
  }
  if (!scope.isAdmin) {
    query._id = { $in: (scope.allowedRepIds || []).map(id => new mongoose.Types.ObjectId(id)) }
  }
  const reps = await User.find(query)
    .select('_id name email role title groupId avatar')
    .sort({ name: 1 })
    .lean()
  return reps.map(r => ({
    id: r._id.toString(),
    _id: r._id,
    name: r.name,
    email: r.email,
    role: r.role,
    title: r.title || (r.role === 'manager' ? 'Group Manager' : 'Sales Advisor'),
    groupId: r.groupId || null,
    avatar: r.avatar || '',
  }))
}

function canManagerAccessLink(link, scope) {
  if (scope.isAdmin) return true
  const sameCreator = String(link.createdBy?.userId || '') === scope.callerId
  const sameGroup =
    link.groupId && (scope.groupIds || []).some(gid => String(gid) === String(link.groupId))
  return sameCreator || Boolean(sameGroup)
}

function buildSlug(name) {
  const base = String(name || 'form')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
  const suffix = crypto.randomBytes(2).toString('hex')
  return `${base || 'apply'}-${suffix}`
}

// -------------------------------------------------------------
// GET /api/public-forms - List shareable form links (Admin & Manager)
// -------------------------------------------------------------
export const listPublicFormLinks = async (req, res) => {
  try {
    const scope = await resolvePublicFormScope(req.user)
    const filter = {}
    if (!scope.isAdmin) {
      const orConds = [{ 'createdBy.userId': scope.callerId }]
      if (scope.groupIds && scope.groupIds.length > 0) {
        orConds.push({ groupId: { $in: scope.groupIds } })
      }
      filter.$or = orConds
    }

    const links = await PublicFormLink.find(filter).sort({ createdAt: -1 }).lean()
    const linksWithCounts = await Promise.all(
      links.map(async link => {
        const [submissionsCount, unassignedCount, newLeadsCount, convertedCount] = await Promise.all([
          Lead.countDocuments({ publicFormId: link._id }),
          Lead.countDocuments({ publicFormId: link._id, assignmentStatus: 'UNASSIGNED' }),
          Lead.countDocuments({ publicFormId: link._id, leadStatus: 'NEW LEAD' }),
          Lead.countDocuments({
            publicFormId: link._id,
            leadStatus: { $in: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'] },
          }),
        ])
        return {
          ...link,
          id: link._id.toString(),
          autoRoundRobin: resolveAutoRoundRobin(link),
          submissionsCount,
          unassignedCount,
          newLeadsCount,
          convertedCount,
        }
      })
    )

    res.status(200).json({ success: true, links: linksWithCounts })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/public-forms - Create new shareable link (Admin & Manager)
// -------------------------------------------------------------
export const createPublicFormLink = async (req, res) => {
  try {
    const {
      name,
      formType = 'college',
      leadSource,
      description = '',
      active = true,
      autoRoundRobin,
    } = req.body || {}
    const cleanName = String(name || '').trim()
    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Link Name is required.' })
    }

    const cleanType = formType === 'general' ? 'general' : 'college'
    const defaultSource = cleanType === 'college' ? 'College' : 'Other'
    const resolvedSource = String(leadSource || defaultSource).trim()
    if (/^manual(\s+entry)?$/i.test(resolvedSource)) {
      return res.status(400).json({ success: false, message: 'Manual is not allowed as a Lead Source.' })
    }

    // College forms default Auto Round-Robin to OFF; general forms default to ON unless specified
    const resolvedAutoRR =
      typeof autoRoundRobin === 'boolean' ? autoRoundRobin : cleanType !== 'college'

    let slug = buildSlug(cleanName)
    while (await PublicFormLink.findOne({ slug }).select('_id').lean()) {
      slug = buildSlug(cleanName)
    }

    const scope = await resolvePublicFormScope(req.user)
    const link = await PublicFormLink.create({
      name: cleanName,
      slug,
      formType: cleanType,
      leadSource: resolvedSource || defaultSource,
      description: String(description || '').trim(),
      active: active !== false,
      autoRoundRobin: resolvedAutoRR,
      groupId: !scope.isAdmin && scope.groupIds?.[0] ? scope.groupIds[0] : !scope.isAdmin && req.user?.groupId ? req.user.groupId : null,
      createdBy: {
        userId: scope.callerId,
        name: req.user?.name || 'Admin',
        role: req.user?.role || 'admin',
      },
      submissionsCount: 0,
    })

    res.status(201).json({
      success: true,
      message: `Public form link "${link.name}" created.`,
      link: {
        ...link.toObject(),
        id: link._id.toString(),
        autoRoundRobin: resolvedAutoRR,
        submissionsCount: 0,
        unassignedCount: 0,
        newLeadsCount: 0,
        convertedCount: 0,
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// PATCH /api/public-forms/:id - Update link (toggle active / autoRoundRobin / rename)
// -------------------------------------------------------------
export const updatePublicFormLink = async (req, res) => {
  try {
    const { id } = req.params
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid link ID' })
    }
    const link = await PublicFormLink.findById(id)
    if (!link) {
      return res.status(404).json({ success: false, message: 'Public form link not found' })
    }

    const scope = await resolvePublicFormScope(req.user)
    if (!canManagerAccessLink(link, scope)) {
      return res.status(403).json({ success: false, message: 'You can only edit links created by your team.' })
    }

    const { name, leadSource, description, active, autoRoundRobin } = req.body || {}
    if (name !== undefined && String(name).trim()) link.name = String(name).trim()
    if (leadSource !== undefined && String(leadSource).trim() && !/^manual(\s+entry)?$/i.test(String(leadSource).trim())) {
      link.leadSource = String(leadSource).trim()
    }
    if (description !== undefined) link.description = String(description || '').trim()
    if (active !== undefined) link.active = Boolean(active)
    if (autoRoundRobin !== undefined) link.autoRoundRobin = Boolean(autoRoundRobin)

    await link.save()
    res.status(200).json({
      success: true,
      message: 'Public form link updated.',
      link: { ...link.toObject(), id: link._id.toString(), autoRoundRobin: resolveAutoRoundRobin(link) },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// DELETE /api/public-forms/:id - Delete link (keeps submitted leads)
// -------------------------------------------------------------
export const deletePublicFormLink = async (req, res) => {
  try {
    const { id } = req.params
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid link ID' })
    }
    const link = await PublicFormLink.findById(id)
    if (!link) {
      return res.status(404).json({ success: false, message: 'Public form link not found' })
    }

    const isAdmin = req.user?.role === 'admin'
    if (!isAdmin) {
      const sameCreator = String(link.createdBy?.userId || '') === String(req.user?._id || req.user?.id || '')
      const sameGroup = req.user?.groupId && link.groupId && String(link.groupId) === String(req.user.groupId)
      if (!sameCreator && !sameGroup) {
        return res.status(403).json({ success: false, message: 'You can only delete links created by your team.' })
      }
    }

    await PublicFormLink.findByIdAndDelete(id)
    res.status(200).json({ success: true, message: `Deleted public form link "${link.name}".` })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/public-forms/:id/leads - List students who applied via this link
// -------------------------------------------------------------
export const getPublicFormLinkLeads = async (req, res) => {
  try {
    const { id } = req.params
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid link ID' })
    }
    const link = await PublicFormLink.findById(id).lean()
    if (!link) {
      return res.status(404).json({ success: false, message: 'Public form link not found' })
    }

    const scope = await resolvePublicFormScope(req.user)
    if (!canManagerAccessLink(link, scope)) {
      return res.status(403).json({ success: false, message: 'You can only view applicants for links belonging to your team.' })
    }

    const [leads, eligibleReps] = await Promise.all([
      Lead.find({ publicFormId: link._id })
        .sort({ createdAt: -1 })
        .select(
          'fullName phone email age collegeName district state preferredLocation courseProgram qualification leadStatus assignmentStatus assignedTo assignmentShiftType createdTime createdAt'
        )
        .lean(),
      getEligibleRepsForScope(scope),
    ])

    const unassignedCount = leads.filter(l => l.assignmentStatus === 'UNASSIGNED').length

    res.status(200).json({
      success: true,
      isAdmin: scope.isAdmin,
      link: {
        ...link,
        id: link._id.toString(),
        autoRoundRobin: resolveAutoRoundRobin(link),
        unassignedCount,
      },
      total: leads.length,
      unassignedCount,
      eligibleReps: eligibleReps.map(r => ({
        id: r.id,
        name: r.name,
        email: r.email,
        role: r.role,
        title: r.title,
      })),
      leads: leads.map(l => ({ ...l, id: l._id.toString() })),
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/public-forms/:id/assign-leads
// Assign/Reassign applicants from a Public Form Link:
// - mode: 'round_robin_all' | 'round_robin_selected' | 'single_rep'
// - Admin: all active reps | Manager: strictly their own team members only
// -------------------------------------------------------------
export const assignPublicFormLeads = async (req, res) => {
  try {
    const { id } = req.params
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid link ID' })
    }
    const link = await PublicFormLink.findById(id).lean()
    if (!link) {
      return res.status(404).json({ success: false, message: 'Public form link not found' })
    }

    const scope = await resolvePublicFormScope(req.user)
    if (!canManagerAccessLink(link, scope)) {
      return res.status(403).json({ success: false, message: 'You can only assign leads from links belonging to your team.' })
    }

    const {
      mode = 'round_robin_all',
      leadIds = [],
      assignAllUnassigned = false,
      repId = '',
      repIds = [],
    } = req.body || {}

    const eligibleReps = await getEligibleRepsForScope(scope)
    if (eligibleReps.length === 0) {
      return res.status(400).json({
        success: false,
        message: scope.isAdmin
          ? 'No active sales advisors available for assignment.'
          : 'No active sales advisors found in your team.',
      })
    }
    const eligibleMap = new Map(eligibleReps.map(r => [r.id, r]))

    // Determine target reps based on assignment mode
    let targetReps = []
    if (mode === 'single_rep') {
      const rep = eligibleMap.get(String(repId || ''))
      if (!rep) {
        return res.status(403).json({
          success: false,
          message: 'Selected advisor is invalid or outside your team.',
        })
      }
      targetReps = [rep]
    } else if (mode === 'round_robin_selected') {
      const uniqueIds = Array.from(new Set((Array.isArray(repIds) ? repIds : []).map(String).filter(Boolean)))
      if (uniqueIds.length === 0) {
        return res.status(400).json({ success: false, message: 'Please select at least one sales advisor.' })
      }
      for (const rid of uniqueIds) {
        const rep = eligibleMap.get(rid)
        if (!rep) {
          return res.status(403).json({
            success: false,
            message: 'One or more selected advisors are invalid or outside your team.',
          })
        }
        targetReps.push(rep)
      }
    } else {
      // round_robin_all
      targetReps = [...eligibleReps]
    }

    // Load target leads scoped strictly to this public form link
    const leadQuery = { publicFormId: link._id }
    if (assignAllUnassigned) {
      leadQuery.assignmentStatus = 'UNASSIGNED'
    } else {
      const validLeadIds = (Array.isArray(leadIds) ? leadIds : [])
        .filter(lid => mongoose.Types.ObjectId.isValid(lid))
        .map(lid => new mongoose.Types.ObjectId(lid))
      if (validLeadIds.length === 0) {
        return res.status(400).json({ success: false, message: 'Please select at least one lead to assign.' })
      }
      leadQuery._id = { $in: validLeadIds }
    }

    const targetLeads = await Lead.find(leadQuery).sort({ createdAt: 1 })
    if (targetLeads.length === 0) {
      return res.status(400).json({ success: false, message: 'No matching leads found to assign.' })
    }

    // For round-robin modes, sort target reps by lowest current active lead load for fair distribution
    if (targetReps.length > 1) {
      const loads = await Promise.all(
        targetReps.map(async rep => {
          const count = await Lead.countDocuments({
            'assignedTo.repId': rep._id,
            isDropped: { $ne: true },
            isCompleted: { $ne: true },
            leadStatus: { $nin: ['LOST', 'NON PROSPECT', 'ONBOARDED BUSINESS'] },
          })
          return { rep, count }
        })
      )
      loads.sort((a, b) => a.count - b.count)
      targetReps = loads.map(x => x.rep)
    }

    const actorName = req.user?.name || (scope.isAdmin ? 'Admin' : 'Group Manager')
    const actorRole = req.user?.role || 'admin'
    const now = new Date()
    const assignedCountsByRep = new Map()
    const modeLabel =
      mode === 'single_rep'
        ? 'Direct Assignment'
        : mode === 'round_robin_selected'
          ? 'Round-Robin (Selected Advisors)'
          : 'Round-Robin (Team/All)'

    for (let i = 0; i < targetLeads.length; i++) {
      const lead = targetLeads[i]
      const rep = targetReps[i % targetReps.length]
      const prevRepId = lead.assignedTo?.repId || null
      const prevRepName = lead.assignedTo?.repName || ''

      const newAssignedTo = {
        repId: rep._id,
        repName: rep.name,
        repRole: rep.title || rep.role,
        assignedAt: now,
      }

      lead.assignmentStatus = 'ASSIGNED'
      lead.assignedTo = newAssignedTo
      if (!lead.initialAdvisor?.repId) {
        lead.initialAdvisor = newAssignedTo
      }
      if (rep.groupId) {
        lead.groupId = rep.groupId
      } else if (link.groupId && !lead.groupId) {
        lead.groupId = link.groupId
      }
      if (!lead.subStatus || lead.subStatus === 'New Lead In Pool') {
        lead.subStatus = 'Assigned - Pending First Call'
      }
      lead.ownershipHistory.push({
        fromRepId: prevRepId,
        fromRepName: prevRepName || 'Unassigned Pool',
        toRepId: rep._id,
        toRepName: rep.name,
        reason: `${modeLabel} from Form "${link.name}"`,
        changedBy: {
          userId: scope.callerId,
          name: actorName,
          role: actorRole,
        },
        timestamp: now,
      })
      lead.notes.push({
        text: `${modeLabel} → Assigned to ${rep.name} by ${actorName} from "${link.name}"`,
        author: actorName,
        status: lead.status || 'Not Contacted',
        subStatus: lead.subStatus,
        timestamp: now,
      })

      await lead.save()
      assignedCountsByRep.set(rep.id, {
        rep,
        count: (assignedCountsByRep.get(rep.id)?.count || 0) + 1,
        sampleLead: assignedCountsByRep.get(rep.id)?.sampleLead || lead,
      })
    }

    // Fire Telegram notifications per assigned counselor
    for (const [, info] of assignedCountsByRep.entries()) {
      notifyTelegramEvent(
        'leadAssigned',
        {
          leadName:
            info.count === 1
              ? info.sampleLead.fullName
              : `${info.count} leads from ${link.name}`,
          phone: info.count === 1 ? info.sampleLead.phone : `${info.count} applicants`,
          course: info.sampleLead.courseProgram || 'Not Specified',
          assignedBy: `${actorName} (${link.name})`,
          count: String(info.count),
        },
        { targetUserIds: [info.rep.id] }
      )
    }

    const breakdown = Array.from(assignedCountsByRep.values()).map(x => `${x.rep.name}: ${x.count}`).join(', ')
    res.status(200).json({
      success: true,
      assignedCount: targetLeads.length,
      message: `Assigned ${targetLeads.length} lead(s) via ${modeLabel} (${breakdown}).`,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/public-forms/public/:slug - Public metadata for student form
// -------------------------------------------------------------
export const getPublicFormBySlug = async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase()
    const [link, programs] = await Promise.all([
      PublicFormLink.findOne({ slug }).lean(),
      ensureDefaultPrograms(),
    ])
    if (!link) {
      return res.status(404).json({ success: false, message: 'This application form link was not found.' })
    }

    res.status(200).json({
      success: true,
      form: {
        id: link._id.toString(),
        name: link.name,
        slug: link.slug,
        formType: link.formType,
        leadSource: link.leadSource,
        description: link.description,
        active: link.active !== false,
      },
      programs: (programs || [])
        .filter(p => p.active !== false)
        .map(p => ({
          id: p._id,
          name: p.name,
          variants: Array.isArray(p.variants) ? p.variants : [],
        })),
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/public-forms/public/:slug/submit - Public student submission -> Dedup -> Round-Robin
// -------------------------------------------------------------
export const submitPublicForm = async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase()
    const link = await PublicFormLink.findOne({ slug })
    if (!link) {
      return res.status(404).json({ success: false, message: 'Application form link not found.' })
    }
    if (!link.active) {
      return res.status(400).json({ success: false, message: 'This application form is currently closed.' })
    }

    const {
      fullName,
      phone,
      email,
      age,
      collegeName,
      district,
      state,
      location,
      qualification,
      courseProgram,
      courseVariant,
      notes,
    } = req.body || {}

    const cleanName = String(fullName || '').trim()
    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Full Name is required.' })
    }

    const cleanPhone = sanitizePhone(phone || '')
    const normPhone = normalizePhone(cleanPhone)
    if (!normPhone || normPhone.length < 10) {
      return res.status(400).json({ success: false, message: 'Please enter a valid 10-digit phone number.' })
    }

    if (link.formType === 'college') {
      if (!String(collegeName || '').trim()) {
        return res.status(400).json({ success: false, message: 'College Name is required.' })
      }
      if (!age || Number(age) < 15 || Number(age) > 65) {
        return res.status(400).json({ success: false, message: 'Please enter a valid Age.' })
      }
      if (!String(district || location || '').trim()) {
        return res.status(400).json({ success: false, message: 'Location / District is required.' })
      }
    }

    // Strict phone duplicate check
    const duplicate = await findDuplicateLeadByPhone(cleanPhone)
    if (duplicate) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_PHONE',
        message: 'Your phone number is already registered with Futureace Academy. Our counselor will connect with you shortly.',
      })
    }

    // Auto Round-Robin only runs when enabled on the form link (OFF by default for College forms)
    const shouldAutoAssign = resolveAutoRoundRobin(link)
    const allocation = shouldAutoAssign
      ? await allocateLead(null, {
          bypassMetaFormGate: true,
          groupId: link.groupId || null,
        })
      : { assignedTo: null, groupId: link.groupId || null, shiftType: 'Pool', poolReason: 'manual_assignment_mode' }

    const resolvedLocation = String(district || location || state || 'Not Specified').trim()
    const cleanSource = link.leadSource || (link.formType === 'college' ? 'College' : 'Other')

    const newLead = new Lead({
      metaLeadId: `pub_${link.slug}_${Date.now()}`,
      fullName: cleanName,
      phone: cleanPhone,
      normalizedPhone: normPhone,
      email: String(email || '').trim().toLowerCase(),
      age: age ? Number(age) : null,
      collegeName: String(collegeName || '').trim(),
      qualification: String(qualification || (link.formType === 'college' ? 'College Student' : 'Degree')).trim(),
      state: String(state || '').trim(),
      district: String(district || location || '').trim(),
      preferredLocation: resolvedLocation,
      courseProgram: String(courseProgram || '').trim(),
      courseVariant: String(courseVariant || '').trim(),
      customerCategory: link.formType === 'college' ? 'Ongoing Student' : 'Job Seeker',
      platform: cleanSource,
      leadSource: cleanSource,
      campaignName: link.name,
      formName: link.name,
      publicFormId: link._id,
      publicFormName: link.name,
      assignmentShiftType: allocation.shiftType || (allocation.assignedTo ? 'Normal' : 'Pool'),
      createdTime: new Date(),
      assignmentStatus: allocation.assignedTo ? 'ASSIGNED' : 'UNASSIGNED',
      assignedTo: allocation.assignedTo || null,
      initialAdvisor: allocation.assignedTo || null,
      groupId: allocation.groupId || link.groupId || null,
      leadStatus: 'NEW LEAD',
      status: 'Not Contacted',
      subStatus: allocation.assignedTo ? 'Assigned - Pending First Call' : 'New Lead In Pool',
      notes: [
        {
          text:
            `Submitted via Public Form "${link.name}" (${link.formType === 'college' ? 'College' : 'General'})` +
            (collegeName ? ` • College: ${String(collegeName).trim()}` : '') +
            (notes ? ` • Note: ${String(notes).trim()}` : ''),
          author: 'Public Form Engine',
          status: 'Not Contacted',
          subStatus: allocation.assignedTo ? 'Assigned - Pending First Call' : 'New Lead In Pool',
          timestamp: new Date(),
        },
      ],
    })

    const saved = await newLead.save()
    link.submissionsCount = (link.submissionsCount || 0) + 1
    await link.save()

    // Telegram alerts
    if (allocation.assignedTo?.repId) {
      notifyTelegramEvent(
        'leadAssigned',
        {
          leadName: saved.fullName,
          phone: saved.phone,
          course: saved.courseProgram || 'Not Specified',
          assignedBy: `Public Link: ${link.name}`,
          count: '1',
        },
        { targetUserIds: [String(allocation.assignedTo.repId)] }
      )
    } else if (allocation.poolReason === 'no_overtime_rep') {
      notifyTelegramEvent(
        'overtimePoolAlert',
        {
          leadName: saved.fullName,
          phone: saved.phone,
          course: saved.courseProgram || 'Not Specified',
          source: `${cleanSource} (${link.name})`,
          arrivedAt: getIstClock(saved.createdTime || new Date()).formatted,
        },
        { includeAdmins: true }
      )
    }

    res.status(201).json({
      success: true,
      message: 'Thank you! Your application has been submitted successfully. Our admissions counselor will contact you soon.',
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

