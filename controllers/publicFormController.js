import crypto from 'crypto'
import mongoose from 'mongoose'
import PublicFormLink from '../models/PublicFormLink.js'
import Lead from '../models/Lead.js'
import CourseProgram, { ensureDefaultPrograms } from '../models/CourseProgram.js'
import { sanitizePhone } from '../utils/leadParser.js'
import { findDuplicateLeadByPhone, normalizePhone, getIstClock } from '../utils/leadUtils.js'
import { allocateLead } from '../services/allocationService.js'
import { notifyTelegramEvent } from '../services/telegramService.js'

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
    const isAdmin = req.user?.role === 'admin'
    const filter = {}
    if (!isAdmin) {
      const orConds = [{ 'createdBy.userId': String(req.user?._id || req.user?.id || '') }]
      if (req.user?.groupId) {
        orConds.push({ groupId: req.user.groupId })
      }
      filter.$or = orConds
    }

    const links = await PublicFormLink.find(filter).sort({ createdAt: -1 }).lean()
    const linksWithCounts = await Promise.all(
      links.map(async link => {
        const [submissionsCount, newLeadsCount, convertedCount] = await Promise.all([
          Lead.countDocuments({ publicFormId: link._id }),
          Lead.countDocuments({ publicFormId: link._id, leadStatus: 'NEW LEAD' }),
          Lead.countDocuments({
            publicFormId: link._id,
            leadStatus: { $in: ['CONVERTED BUSINESS', 'ONBOARDED BUSINESS'] },
          }),
        ])
        return {
          ...link,
          id: link._id.toString(),
          submissionsCount,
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
    const { name, formType = 'college', leadSource, description = '', active = true } = req.body || {}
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

    let slug = buildSlug(cleanName)
    while (await PublicFormLink.findOne({ slug }).select('_id').lean()) {
      slug = buildSlug(cleanName)
    }

    const isAdmin = req.user?.role === 'admin'
    const link = await PublicFormLink.create({
      name: cleanName,
      slug,
      formType: cleanType,
      leadSource: resolvedSource || defaultSource,
      description: String(description || '').trim(),
      active: active !== false,
      groupId: !isAdmin && req.user?.groupId ? req.user.groupId : null,
      createdBy: {
        userId: String(req.user?._id || req.user?.id || ''),
        name: req.user?.name || 'Admin',
        role: req.user?.role || 'admin',
      },
      submissionsCount: 0,
    })

    res.status(201).json({
      success: true,
      message: `Public form link "${link.name}" created.`,
      link: { ...link.toObject(), id: link._id.toString(), submissionsCount: 0, newLeadsCount: 0, convertedCount: 0 },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// PATCH /api/public-forms/:id - Update link (toggle active / rename)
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

    const isAdmin = req.user?.role === 'admin'
    if (!isAdmin) {
      const sameCreator = String(link.createdBy?.userId || '') === String(req.user?._id || req.user?.id || '')
      const sameGroup = req.user?.groupId && link.groupId && String(link.groupId) === String(req.user.groupId)
      if (!sameCreator && !sameGroup) {
        return res.status(403).json({ success: false, message: 'You can only edit links created by your team.' })
      }
    }

    const { name, leadSource, description, active } = req.body || {}
    if (name !== undefined && String(name).trim()) link.name = String(name).trim()
    if (leadSource !== undefined && String(leadSource).trim() && !/^manual(\s+entry)?$/i.test(String(leadSource).trim())) {
      link.leadSource = String(leadSource).trim()
    }
    if (description !== undefined) link.description = String(description || '').trim()
    if (active !== undefined) link.active = Boolean(active)

    await link.save()
    res.status(200).json({ success: true, message: 'Public form link updated.', link })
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

    const leads = await Lead.find({ publicFormId: link._id })
      .sort({ createdAt: -1 })
      .select(
        'fullName phone email age collegeName district state preferredLocation courseProgram qualification leadStatus assignmentStatus assignedTo assignmentShiftType createdTime createdAt'
      )
      .lean()

    res.status(200).json({
      success: true,
      link: { ...link, id: link._id.toString() },
      total: leads.length,
      leads: leads.map(l => ({ ...l, id: l._id.toString() })),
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

    // Shift-aware Round-Robin assignment (scoped to manager's group if link belongs to one, else all active counselors)
    const allocation = await allocateLead(null, {
      bypassMetaFormGate: true,
      groupId: link.groupId || null,
    })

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

