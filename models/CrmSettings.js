import mongoose from 'mongoose'

export const LEAD_STATUSES = [
  'NEW LEAD',
  'HOT',
  'WARM',
  'COLD',
  'LOST',
  'NON-CONNECT',
  'NON PROSPECT',
  'QUALIFIED BUSINESS',
  'CONVERTED BUSINESS',
  'ONBOARDED BUSINESS',
]

export const BUSINESS_STATUSES = [
  'QUALIFIED BUSINESS',
  'CONVERTED BUSINESS',
  'ONBOARDED BUSINESS',
]

export const FOLLOWUP_EXEMPT_STATUSES = [
  'NON PROSPECT',
  'LOST',
  'CONVERTED BUSINESS',
  'ONBOARDED BUSINESS',
]

export const DEFAULT_LEAD_SOURCES = [
  'Instagram',
  'Facebook',
  'College',
  'Workshop',
  'Referral',
  'Other',
]

export const INQUIRY_INTENT_STATUSES = [
  'Just Exploring & Searching',
  'Comparing Program & Price',
  'Parent/Guardian Discussion',
  'Confused / Discussion Pending',
  'Counselling Requested',
  'Counselling Completed',
  'Ready to Enroll',
]

export const DEFAULT_OUTCOME_CATEGORIES = [
  // Positive interest -> HOT
  { key: 'ready_to_join', label: 'Ready to Join / High Intent', leadStatus: 'HOT', heatTier: 'HOT', group: 'Positive Interest', active: true },
  { key: 'fee_discussed_positive', label: 'Fee Discussed – Positive', leadStatus: 'HOT', heatTier: 'HOT', group: 'Positive Interest', active: true },
  { key: 'campus_visit_booked', label: 'Campus / Counseling Visit Booked', leadStatus: 'HOT', heatTier: 'HOT', group: 'Positive Interest', active: true },
  { key: 'admission_form_requested', label: 'Requested Admission Form', leadStatus: 'HOT', heatTier: 'HOT', group: 'Positive Interest', active: true },

  // Moderate / Mediate -> WARM
  { key: 'interested_needs_time', label: 'Interested – Needs Time to Decide', leadStatus: 'WARM', heatTier: 'WARM', group: 'Moderate / Follow-up', active: true },
  { key: 'sent_brochure', label: 'Brochure / Curriculum Sent', leadStatus: 'WARM', heatTier: 'WARM', group: 'Moderate / Follow-up', active: true },
  { key: 'consulting_family', label: 'Consulting Family / Sponsor', leadStatus: 'WARM', heatTier: 'WARM', group: 'Moderate / Follow-up', active: true },
  { key: 'callback_scheduled', label: 'Callback Scheduled', leadStatus: 'WARM', heatTier: 'WARM', group: 'Moderate / Follow-up', active: true },

  // Low / Delayed / Non-Negative -> COLD
  { key: 'future_intake', label: 'Interested for Future Batch / Intake', leadStatus: 'COLD', heatTier: 'COLD', group: 'Low / Delayed Interest', active: true },
  { key: 'low_urgency', label: 'Low Urgency / Just Exploring', leadStatus: 'COLD', heatTier: 'COLD', group: 'Low / Delayed Interest', active: true },
  { key: 'budget_exploring', label: 'Budget Constraint – Nurturing', leadStatus: 'COLD', heatTier: 'COLD', group: 'Low / Delayed Interest', active: true },
  { key: 'delayed_response', label: 'Slow / Delayed Response', leadStatus: 'COLD', heatTier: 'COLD', group: 'Low / Delayed Interest', active: true },

  // Not Connected -> NON-CONNECT (Heat: COLD, separate from LOST)
  { key: 'ringing_no_answer', label: 'Ringing / No Answer', leadStatus: 'NON-CONNECT', heatTier: 'COLD', group: 'Non-Connect', active: true },
  { key: 'switched_off', label: 'Switched Off / Out of Reach', leadStatus: 'NON-CONNECT', heatTier: 'COLD', group: 'Non-Connect', active: true },
  { key: 'busy_call_later', label: 'Line Busy / Call Later', leadStatus: 'NON-CONNECT', heatTier: 'COLD', group: 'Non-Connect', active: true },
  { key: 'whatsapp_only_pending', label: 'WhatsApp Sent – Awaiting Reply', leadStatus: 'NON-CONNECT', heatTier: 'COLD', group: 'Non-Connect', active: true },

  // Non Prospect -> NON PROSPECT (Excluded from COLD heat tier, End of Cycle)
  { key: 'not_eligible', label: 'Not Eligible for Program', leadStatus: 'NON PROSPECT', heatTier: null, group: 'Non Prospect (End of Cycle)', active: true },
  { key: 'wrong_course_domain', label: 'Looking for Different Domain / Job Only', leadStatus: 'NON PROSPECT', heatTier: null, group: 'Non Prospect (End of Cycle)', active: true },
  { key: 'invalid_wrong_number', label: 'Wrong / Invalid Contact Number', leadStatus: 'NON PROSPECT', heatTier: null, group: 'Non Prospect (End of Cycle)', active: true },
  { key: 'duplicate_spam', label: 'Duplicate / Spam Inquiry', leadStatus: 'NON PROSPECT', heatTier: null, group: 'Non Prospect (End of Cycle)', active: true },

  // Lost -> LOST (Heat: COLD, Recyclable up to maxLostCycles)
  { key: 'lost_declined', label: 'Not Proceeding at This Time (Lost)', leadStatus: 'LOST', heatTier: 'COLD', group: 'Lost (Recyclable)', active: true },

  // Business Milestones -> HOT (requires Program, Course Fees, Paid Amount)
  { key: 'qualified_business', label: 'Qualified Business (Admission Committed)', leadStatus: 'QUALIFIED BUSINESS', heatTier: 'HOT', group: 'Business Milestones', active: true },
  { key: 'converted_business', label: 'Converted Business (Fee Paid / Seat Confirmed)', leadStatus: 'CONVERTED BUSINESS', heatTier: 'HOT', group: 'Business Milestones', active: true },
  { key: 'onboarded_business', label: 'Onboarded Business (Admission Completed)', leadStatus: 'ONBOARDED BUSINESS', heatTier: 'HOT', group: 'Business Milestones', active: true },
]

export const DEFAULT_LOST_REASONS = [
  'Fee / Financial Constraint',
  'Joined Another Institution',
  'Selected Another Course',
  'Not Interested in Healthcare',
  'Parent/Guardian Not Interested',
  'Employment Commitment',
  'Not for Now, Will Do Later',
  'Trust / Credibility Concern',
]

export const DEFAULT_TELEGRAM_TEMPLATES = {
  newLead:
    'New Lead Captured\nName: {{leadName}}\nPhone: {{phone}}\nCourse: {{course}}\nSource: {{source}}\nAssigned To: {{assignedTo}}',
  leadAssigned:
    'Lead Assigned to You\nLead: {{leadName}} ({{phone}})\nCourse: {{course}}\nAssigned By: {{assignedBy}}',
  discountRequested:
    'Discount Approval Requested\nLead: {{leadName}} ({{phone}})\nCourse: {{course}}\nStandard Fee: ₹{{standardFee}}\nRequested Agreed: ₹{{agreedAmount}} (Discount: ₹{{discountAmount}})\nReason: {{reason}}\nRequested By: {{requestedBy}}',
  discountApproved:
    'Discount Approved by Admin\nLead: {{leadName}} ({{phone}})\nTarget Status: {{targetStatus}}\nFinal Agreed: ₹{{agreedAmount}} (Discount: ₹{{discountAmount}})\nApproved By: {{decidedBy}}\nRemarks: {{remarks}}',
  discountRejected:
    'Discount Request Rejected\nLead: {{leadName}} ({{phone}})\nRequested Agreed: ₹{{agreedAmount}}\nRejected By: {{decidedBy}}\nRemarks: {{remarks}}',
  businessMilestone:
    'Business Milestone: {{status}}\nLead: {{leadName}} ({{phone}})\nCourse: {{course}}\nAgreed Fee: ₹{{agreedAmount}} | Paid: ₹{{paidAmount}}\nCounselor: {{assignedTo}}',
  overtimePoolAlert:
    'After-Hours Lead Routed to System Pool\nNo sales advisor has an active Shift Time Set for the current IST window.\nLead: {{leadName}} ({{phone}})\nCourse: {{course}}\nSource: {{source}}\nArrived At (IST): {{arrivedAt}}',
}

const LEGACY_LOST_REASONS_SIGNATURE = 'Fee / Budget Issue'

const outcomeCategorySchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    leadStatus: { type: String, enum: LEAD_STATUSES, required: true },
    heatTier: { type: String, enum: ['HOT', 'WARM', 'COLD', null], default: null },
    group: { type: String, default: 'General' },
    active: { type: Boolean, default: true },
  },
  { _id: false }
)

const crmSettingsSchema = new mongoose.Schema(
  {
    singletonKey: { type: String, default: 'default', unique: true },
    maxLostCycles: { type: Number, default: 3, min: 1, max: 20 },
    lostRecycleMode: {
      type: String,
      enum: ['manual', 'auto_pool'],
      default: 'manual',
    },
    requireBusinessFields: { type: Boolean, default: true },
    allowAdminBusinessFieldException: { type: Boolean, default: true },
    allowSalesFinancialEdit: { type: Boolean, default: true },
    shiftRoutingEnabled: { type: Boolean, default: false },
    nonConnectRecycleConfig: {
      enabled: { type: Boolean, default: false },
      cronTimeIst: { type: String, default: '09:00', trim: true }, // HH:mm in IST
      staleDays: { type: Number, default: 7, min: 1, max: 180 },
      maxCycles: { type: Number, default: 3, min: 0, max: 50 }, // 0 = Unlimited
      afterLimitAction: {
        type: String,
        enum: ['stay_non_connect', 'move_to_lost', 'remove_lead'],
        default: 'stay_non_connect',
      },
      advisorIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      excludePreviousAdvisor: { type: Boolean, default: true },
      lastRunAt: { type: Date, default: null },
      lastRunRecycledCount: { type: Number, default: 0 },
      lastRunMode: { type: String, enum: ['cron', 'manual', ''], default: '' },
      lastRunMessage: { type: String, default: '' },
    },
    incentiveSettings: {
      thresholdAmount: { type: Number, default: 10000, min: 0 },
      salesCommissionPct: { type: Number, default: 10, min: 0, max: 100 },
      managerCommissionPct: { type: Number, default: 5, min: 0, max: 100 },
    },
    outcomeCategories: { type: [outcomeCategorySchema], default: () => DEFAULT_OUTCOME_CATEGORIES },
    lostReasons: { type: [String], default: () => DEFAULT_LOST_REASONS },
    leadSources: { type: [String], default: () => DEFAULT_LEAD_SOURCES },
    campaignSourceMappings: [
      {
        campaignName: { type: String, required: true, trim: true },
        source: { type: String, required: true, trim: true },
        mode: {
          type: String,
          enum: ['linked_only', 'both', 'platform_only'],
          default: 'linked_only',
        },
        enabled: { type: Boolean, default: true },
        _id: false,
      },
    ],
    telegramSettings: {
      enabled: { type: Boolean, default: true },
      events: {
        newLead: { type: Boolean, default: true },
        leadAssigned: { type: Boolean, default: true },
        discountRequested: { type: Boolean, default: true },
        discountApproved: { type: Boolean, default: true },
        discountRejected: { type: Boolean, default: true },
        businessMilestone: { type: Boolean, default: true },
        overtimePoolAlert: { type: Boolean, default: true },
      },
      templates: {
        newLead: { type: String, default: DEFAULT_TELEGRAM_TEMPLATES.newLead },
        leadAssigned: { type: String, default: DEFAULT_TELEGRAM_TEMPLATES.leadAssigned },
        discountRequested: { type: String, default: DEFAULT_TELEGRAM_TEMPLATES.discountRequested },
        discountApproved: { type: String, default: DEFAULT_TELEGRAM_TEMPLATES.discountApproved },
        discountRejected: { type: String, default: DEFAULT_TELEGRAM_TEMPLATES.discountRejected },
        businessMilestone: { type: String, default: DEFAULT_TELEGRAM_TEMPLATES.businessMilestone },
        overtimePoolAlert: { type: String, default: DEFAULT_TELEGRAM_TEMPLATES.overtimePoolAlert },
      },
    },
  },
  { timestamps: true }
)

const CrmSettings =
  mongoose.models.CrmSettings || mongoose.model('CrmSettings', crmSettingsSchema)

export async function getOrCreateCrmSettings() {
  let settings = await CrmSettings.findOne({ singletonKey: 'default' })
  if (!settings) {
    settings = await CrmSettings.create({
      singletonKey: 'default',
      maxLostCycles: 3,
      lostRecycleMode: 'manual',
      requireBusinessFields: true,
      allowAdminBusinessFieldException: true,
      allowSalesFinancialEdit: true,
      outcomeCategories: DEFAULT_OUTCOME_CATEGORIES,
      lostReasons: DEFAULT_LOST_REASONS,
    })
  } else {
    let dirty = false
    if (
      Array.isArray(settings.lostReasons) &&
      settings.lostReasons.includes(LEGACY_LOST_REASONS_SIGNATURE) &&
      !settings.lostReasons.includes('Fee / Financial Constraint')
    ) {
      // Auto-upgrade legacy default Lost Reasons to the 8 standardized FRD v1.0 values
      settings.lostReasons = [...DEFAULT_LOST_REASONS]
      dirty = true
    }
    if (Array.isArray(settings.outcomeCategories)) {
      for (const cat of settings.outcomeCategories) {
        if (cat.leadStatus === 'NON PROSPECT' && cat.heatTier) {
          cat.heatTier = null
          dirty = true
        }
      }
    }
    if (dirty) await settings.save()
  }
  return settings
}

export function deriveHeatTierFromStatus(leadStatus) {
  switch (leadStatus) {
    case 'HOT':
    case 'QUALIFIED BUSINESS':
    case 'CONVERTED BUSINESS':
    case 'ONBOARDED BUSINESS':
      return 'HOT'
    case 'WARM':
      return 'WARM'
    case 'COLD':
    case 'NON-CONNECT':
    case 'LOST':
      return 'COLD'
    case 'NON PROSPECT':
    default:
      return null
  }
}

export default CrmSettings
