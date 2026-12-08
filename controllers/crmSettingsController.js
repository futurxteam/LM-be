import CourseProgram, { ensureDefaultPrograms } from '../models/CourseProgram.js'
import Lead from '../models/Lead.js'
import MetaIntegration from '../models/MetaIntegration.js'
import {
  getOrCreateCrmSettings,
  LEAD_STATUSES,
  FOLLOWUP_EXEMPT_STATUSES,
  DEFAULT_LEAD_SOURCES,
  INQUIRY_INTENT_STATUSES,
  DEFAULT_TELEGRAM_TEMPLATES,
  deriveHeatTierFromStatus,
} from '../models/CrmSettings.js'
import {
  getTelegramBotStatus,
  TELEGRAM_EVENT_META,
  sendTestTelegramAlert,
  getRecentTelegramChats,
  processSingleTelegramUpdate,
} from '../services/telegramService.js'

// -------------------------------------------------------------
// GET /api/crm/meta - Shared lifecycle options for Admin & Sales
// (Strips heatTier for non-admin users so Sales never sees Hot/Warm/Cold)
// -------------------------------------------------------------
export const getCrmMeta = async (req, res) => {
  try {
    const [settings, programs] = await Promise.all([
      getOrCreateCrmSettings(),
      ensureDefaultPrograms(),
    ])

    const isAdmin = req.user?.role === 'admin'
    const activeCategories = (settings.outcomeCategories || []).filter(c => c.active !== false)

    const sanitizedCategories = activeCategories.map(cat => ({
      key: cat.key,
      label: cat.label,
      leadStatus: cat.leadStatus,
      group: isAdmin
        ? cat.group
        : String(cat.group || 'General').replace(/\s*\((End of Cycle|Recyclable)\)/gi, '').trim(),
      ...(isAdmin ? { heatTier: cat.heatTier || deriveHeatTierFromStatus(cat.leadStatus) } : {}),
    }))

    const cleanSources = (Array.isArray(settings.leadSources) && settings.leadSources.length > 0
      ? settings.leadSources
      : DEFAULT_LEAD_SOURCES
    ).filter(s => s && !/^manual(\s+entry)?$/i.test(String(s).trim()))

    res.status(200).json({
      success: true,
      programs: programs.filter(p => p.active !== false),
      allPrograms: isAdmin ? programs : undefined,
      outcomeCategories: sanitizedCategories,
      lostReasons: settings.lostReasons || [],
      leadSources: cleanSources,
      campaignSourceMappings: settings.campaignSourceMappings || [],
      incentiveSettings: {
        thresholdAmount: Number(settings.incentiveSettings?.thresholdAmount ?? 10000),
        salesCommissionPct: Number(settings.incentiveSettings?.salesCommissionPct ?? 10),
        managerCommissionPct: Number(settings.incentiveSettings?.managerCommissionPct ?? 5),
      },
      followupExemptStatuses: FOLLOWUP_EXEMPT_STATUSES,
      inquiryIntentStatuses: INQUIRY_INTENT_STATUSES,
      leadStatuses: LEAD_STATUSES,
      policy: {
        requireBusinessFields: settings.requireBusinessFields,
        allowSalesFinancialEdit: settings.allowSalesFinancialEdit,
        ...(isAdmin
          ? {
              maxLostCycles: settings.maxLostCycles,
              lostRecycleMode: settings.lostRecycleMode,
              allowAdminBusinessFieldException: settings.allowAdminBusinessFieldException,
            }
          : {}),
      },
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/crm/settings - Admin-only full settings
// -------------------------------------------------------------
export const getCrmSettings = async (req, res) => {
  try {
    const [settings, programs, telegramBotStatus, leadCampaigns, metaDoc] = await Promise.all([
      getOrCreateCrmSettings(),
      ensureDefaultPrograms(),
      getTelegramBotStatus(),
      Lead.distinct('campaignName'),
      MetaIntegration.findOne().select('selectedForms').lean(),
    ])

    const campaignSet = new Set()
    ;(leadCampaigns || []).forEach(c => {
      const clean = String(c || '').trim()
      if (clean && clean !== 'Direct Admission / Manual Typing') campaignSet.add(clean)
    })
    ;(metaDoc?.selectedForms || []).forEach(f => {
      if (f.campaignName) campaignSet.add(String(f.campaignName).trim())
      ;(f.linkedCampaigns || []).forEach(lc => {
        if (lc.campaignName) campaignSet.add(String(lc.campaignName).trim())
      })
    })
    ;(settings.campaignSourceMappings || []).forEach(m => {
      if (m.campaignName) campaignSet.add(String(m.campaignName).trim())
    })

    res.status(200).json({
      success: true,
      settings,
      programs,
      existingCampaigns: Array.from(campaignSet).sort((a, b) => a.localeCompare(b)),
      defaultLeadSources: DEFAULT_LEAD_SOURCES,
      telegramBotStatus,
      defaultTelegramTemplates: DEFAULT_TELEGRAM_TEMPLATES,
      telegramEventMeta: TELEGRAM_EVENT_META,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// PUT /api/crm/settings - Admin-only update CRM lifecycle & recycle policy
// -------------------------------------------------------------
export const updateCrmSettings = async (req, res) => {
  try {
    const settings = await getOrCreateCrmSettings()
    const {
      maxLostCycles,
      lostRecycleMode,
      requireBusinessFields,
      allowAdminBusinessFieldException,
      allowSalesFinancialEdit,
      shiftRoutingEnabled,
      outcomeCategories,
      lostReasons,
      leadSources,
      campaignSourceMappings,
      incentiveSettings,
      telegramSettings,
    } = req.body || {}

    if (maxLostCycles !== undefined) {
      const parsed = Number(maxLostCycles)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
        return res.status(400).json({
          success: false,
          message: 'maxLostCycles must be an integer between 1 and 20.',
        })
      }
      settings.maxLostCycles = parsed
    }

    if (lostRecycleMode !== undefined) {
      if (!['manual', 'auto_pool'].includes(lostRecycleMode)) {
        return res.status(400).json({
          success: false,
          message: 'lostRecycleMode must be "manual" or "auto_pool".',
        })
      }
      settings.lostRecycleMode = lostRecycleMode
    }

    if (requireBusinessFields !== undefined) {
      settings.requireBusinessFields = Boolean(requireBusinessFields)
    }
    if (allowAdminBusinessFieldException !== undefined) {
      settings.allowAdminBusinessFieldException = Boolean(allowAdminBusinessFieldException)
    }
    if (allowSalesFinancialEdit !== undefined) {
      settings.allowSalesFinancialEdit = Boolean(allowSalesFinancialEdit)
    }
    if (shiftRoutingEnabled !== undefined) {
      settings.shiftRoutingEnabled = Boolean(shiftRoutingEnabled)
    }

    if (Array.isArray(outcomeCategories) && outcomeCategories.length > 0) {
      settings.outcomeCategories = outcomeCategories
        .filter(c => c && c.key && c.label && LEAD_STATUSES.includes(c.leadStatus))
        .map(c => ({
          key: String(c.key).trim(),
          label: String(c.label).trim(),
          leadStatus: c.leadStatus,
          heatTier: c.heatTier || deriveHeatTierFromStatus(c.leadStatus),
          group: c.group || 'General',
          active: c.active !== false,
        }))
    }

    if (Array.isArray(lostReasons) && lostReasons.length > 0) {
      settings.lostReasons = lostReasons.map(r => String(r || '').trim()).filter(Boolean)
    }

    if (incentiveSettings && typeof incentiveSettings === 'object') {
      const currentInc = settings.incentiveSettings || {}
      const nextThreshold =
        incentiveSettings.thresholdAmount !== undefined
          ? Number(incentiveSettings.thresholdAmount)
          : Number(currentInc.thresholdAmount ?? 10000)
      const nextSalesPct =
        incentiveSettings.salesCommissionPct !== undefined
          ? Number(incentiveSettings.salesCommissionPct)
          : Number(currentInc.salesCommissionPct ?? 10)
      const nextManagerPct =
        incentiveSettings.managerCommissionPct !== undefined
          ? Number(incentiveSettings.managerCommissionPct)
          : Number(currentInc.managerCommissionPct ?? 5)

      if (Number.isNaN(nextThreshold) || nextThreshold < 0) {
        return res.status(400).json({ success: false, message: 'Threshold amount must be 0 or greater.' })
      }
      if (Number.isNaN(nextSalesPct) || nextSalesPct < 0 || nextSalesPct > 100) {
        return res.status(400).json({ success: false, message: 'Sales commission % must be between 0 and 100.' })
      }
      if (Number.isNaN(nextManagerPct) || nextManagerPct < 0 || nextManagerPct > 100) {
        return res.status(400).json({ success: false, message: 'Manager commission % must be between 0 and 100.' })
      }

      settings.incentiveSettings = {
        thresholdAmount: nextThreshold,
        salesCommissionPct: nextSalesPct,
        managerCommissionPct: nextManagerPct,
      }
      settings.markModified('incentiveSettings')
    }

    if (Array.isArray(leadSources) && leadSources.length > 0) {
      const cleaned = Array.from(
        new Set(
          leadSources
            .map(s => String(s || '').trim())
            .filter(s => s && !/^manual(\s+entry)?$/i.test(s))
        )
      )
      if (!cleaned.some(s => s.toLowerCase() === 'other')) {
        cleaned.push('Other')
      }
      settings.leadSources = cleaned
    }

    if (Array.isArray(campaignSourceMappings)) {
      const validModes = new Set(['linked_only', 'both', 'platform_only'])
      settings.campaignSourceMappings = campaignSourceMappings
        .filter(m => m && String(m.campaignName || '').trim() && String(m.source || '').trim())
        .map(m => {
          const resolvedMode = validModes.has(m.mode)
            ? m.mode
            : m.enabled === false
              ? 'platform_only'
              : 'linked_only'
          return {
            campaignName: String(m.campaignName).trim(),
            source: String(m.source).trim(),
            mode: resolvedMode,
            enabled: resolvedMode !== 'platform_only',
          }
        })
    }

    if (telegramSettings && typeof telegramSettings === 'object') {
      const currentTg = settings.telegramSettings || {}
      const nextEvents = {
        newLead: currentTg.events?.newLead !== false,
        leadAssigned: currentTg.events?.leadAssigned !== false,
        discountRequested: currentTg.events?.discountRequested !== false,
        discountApproved: currentTg.events?.discountApproved !== false,
        discountRejected: currentTg.events?.discountRejected !== false,
        businessMilestone: currentTg.events?.businessMilestone !== false,
        overtimePoolAlert: currentTg.events?.overtimePoolAlert !== false,
      }
      if (telegramSettings.events && typeof telegramSettings.events === 'object') {
        Object.keys(nextEvents).forEach(k => {
          if (telegramSettings.events[k] !== undefined) {
            nextEvents[k] = Boolean(telegramSettings.events[k])
          }
        })
      }

      const nextTemplates = {
        ...DEFAULT_TELEGRAM_TEMPLATES,
        ...(currentTg.templates?.toObject ? currentTg.templates.toObject() : (currentTg.templates || {})),
      }
      if (telegramSettings.templates && typeof telegramSettings.templates === 'object') {
        Object.keys(DEFAULT_TELEGRAM_TEMPLATES).forEach(k => {
          if (telegramSettings.templates[k] !== undefined) {
            const cleaned = String(telegramSettings.templates[k] || '').trim()
            nextTemplates[k] = cleaned || DEFAULT_TELEGRAM_TEMPLATES[k]
          }
        })
      }

      settings.telegramSettings = {
        enabled:
          telegramSettings.enabled !== undefined
            ? Boolean(telegramSettings.enabled)
            : currentTg.enabled !== false,
        events: nextEvents,
        templates: nextTemplates,
      }
      settings.markModified('telegramSettings')
    }

    await settings.save()
    res.status(200).json({
      success: true,
      message: 'CRM settings updated successfully.',
      settings,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/crm/telegram/test - Admin test Telegram template delivery
// -------------------------------------------------------------
export const testCrmTelegram = async (req, res) => {
  try {
    const { chatId, eventKey = 'newLead', customTemplate = '' } = req.body || {}
    if (!chatId || !String(chatId).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a Telegram Chat ID to send a test alert.',
      })
    }
    const result = await sendTestTelegramAlert({
      chatId: String(chatId).trim(),
      eventKey,
      customTemplate,
    })
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        message: `Telegram delivery failed: ${result.error}`,
      })
    }
    res.status(200).json({
      success: true,
      message: 'Test Telegram notification sent successfully!',
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// GET /api/crm/telegram/chats - Fetch recent chats that messaged /start to the bot
// -------------------------------------------------------------
export const getTelegramBotChats = async (req, res) => {
  try {
    const result = await getRecentTelegramChats()
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        message: result.error || 'Could not fetch chats from Telegram bot.',
        botUsername: result.botUsername || '',
        chats: [],
      })
    }
    res.status(200).json({
      success: true,
      botUsername: result.botUsername || '',
      chats: result.chats || [],
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/crm/telegram/webhook - Optional Telegram webhook receiver for /start link_<token>
// -------------------------------------------------------------
export const handleTelegramWebhook = async (req, res) => {
  try {
    if (req.body) {
      await processSingleTelegramUpdate(req.body)
    }
    res.status(200).json({ ok: true })
  } catch (error) {
    res.status(200).json({ ok: true })
  }
}

// -------------------------------------------------------------
// GET /api/crm/programs - List approved Course Programs
// -------------------------------------------------------------
export const getCoursePrograms = async (req, res) => {
  try {
    const programs = await ensureDefaultPrograms()
    res.status(200).json({ success: true, programs })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// POST /api/crm/programs - Admin create Course Program
// -------------------------------------------------------------
export const createCourseProgram = async (req, res) => {
  try {
    const { name, code, variants, defaultFee, variantFees, active } = req.body || {}
    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: 'Program name is required.' })
    }

    const cleanName = String(name).trim()
    const existing = await CourseProgram.findOne({ name: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
    if (existing) {
      return res.status(400).json({ success: false, message: 'A program with this name already exists.' })
    }

    const cleanVariants = Array.isArray(variants)
      ? variants.map(v => String(v || '').trim()).filter(Boolean)
      : typeof variants === 'string'
      ? variants.split(',').map(v => v.trim()).filter(Boolean)
      : []

    const cleanVariantFees = {}
    if (variantFees && typeof variantFees === 'object') {
      for (const v of cleanVariants) {
        const feeNum = Number(variantFees[v])
        if (!Number.isNaN(feeNum) && feeNum >= 0) {
          cleanVariantFees[v] = feeNum
        }
      }
    }

    const program = await CourseProgram.create({
      name: cleanName,
      code: String(code || '').trim().toUpperCase(),
      variants: cleanVariants,
      defaultFee: Number(defaultFee) >= 0 ? Number(defaultFee) : 0,
      variantFees: cleanVariantFees,
      active: active !== false,
    })

    res.status(201).json({
      success: true,
      message: `Course program "${program.name}" created.`,
      program,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// PUT /api/crm/programs/:id - Admin update Course Program
// -------------------------------------------------------------
export const updateCourseProgram = async (req, res) => {
  try {
    const { id } = req.params
    const program = await CourseProgram.findById(id)
    if (!program) {
      return res.status(404).json({ success: false, message: 'Course program not found.' })
    }

    const { name, code, variants, defaultFee, variantFees, active } = req.body || {}
    if (name !== undefined && String(name).trim()) program.name = String(name).trim()
    if (code !== undefined) program.code = String(code).trim().toUpperCase()
    if (variants !== undefined) {
      program.variants = Array.isArray(variants)
        ? variants.map(v => String(v || '').trim()).filter(Boolean)
        : typeof variants === 'string'
        ? variants.split(',').map(v => v.trim()).filter(Boolean)
        : []
    }
    if (defaultFee !== undefined) {
      program.defaultFee = Number(defaultFee) >= 0 ? Number(defaultFee) : 0
    }
    if (variantFees !== undefined && typeof variantFees === 'object') {
      const cleanVariantFees = {}
      const validVariants = program.variants || []
      for (const v of validVariants) {
        const feeNum = Number(variantFees[v])
        if (variantFees[v] !== '' && variantFees[v] !== null && variantFees[v] !== undefined && !Number.isNaN(feeNum) && feeNum >= 0) {
          cleanVariantFees[v] = feeNum
        }
      }
      program.variantFees = cleanVariantFees
      program.markModified('variantFees')
    }
    if (active !== undefined) program.active = Boolean(active)

    await program.save()
    res.status(200).json({
      success: true,
      message: `Course program "${program.name}" updated.`,
      program,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}

// -------------------------------------------------------------
// DELETE /api/crm/programs/:id - Admin delete Course Program
// -------------------------------------------------------------
export const deleteCourseProgram = async (req, res) => {
  try {
    const { id } = req.params
    const deleted = await CourseProgram.findByIdAndDelete(id)
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Course program not found.' })
    }
    res.status(200).json({
      success: true,
      message: `Course program "${deleted.name}" removed.`,
    })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message })
  }
}
