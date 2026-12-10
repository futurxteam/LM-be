import mongoose from 'mongoose'

const leadManagementRequestSchema = new mongoose.Schema(
  {
    requestType: {
      type: String,
      enum: ['DUPLICATE_UPDATE', 'DUPLICATE_DELETE', 'STATUS_CHANGE', 'USER_PAUSE', 'USER_RESUME'],
      required: true,
      index: true,
    },
    leadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      required: false,
      default: null,
      index: true,
    },
    // For USER_PAUSE / USER_RESUME (Manager requesting Admin permission to pause/resume a team counselor)
    targetUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    targetUserName: { type: String, default: '' },
    targetUserEmail: { type: String, default: '' },
    pauseStartDate: { type: Date, default: null },
    pauseEndDate: { type: Date, default: null },
    leadName: { type: String, default: '' },
    leadPhone: { type: String, default: '' },
    currentStatus: { type: String, default: '' },
    currentAssignee: { type: String, default: '' },

    // For DUPLICATE_UPDATE
    proposedUpdates: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    // For STATUS_CHANGE
    requestedStatus: { type: String, default: '' },
    assignmentAction: {
      type: String,
      enum: ['', 'keep', 'pool', 'specific', 'round-robin'],
      default: '',
    },
    targetRepId: { type: String, default: '' },
    targetRepName: { type: String, default: '' },

    // Payment / Refund handling when reversing a lead with paidAmount > 0
    originalPaidAmount: { type: Number, default: 0 },
    paymentHandling: {
      type: String,
      enum: ['none', 'kept', 'refunded'],
      default: 'none',
    },
    refundAmount: { type: Number, default: 0 },

    reason: { type: String, trim: true, default: '' },

    requestedBy: {
      userId: { type: String, default: '' },
      name: { type: String, default: '' },
      role: { type: String, default: 'manager' },
    },

    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED'],
      default: 'PENDING',
      index: true,
    },

    reviewedBy: {
      userId: { type: String, default: '' },
      name: { type: String, default: '' },
      reviewedAt: { type: Date, default: null },
    },
    reviewNote: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
)

leadManagementRequestSchema.index({ status: 1, createdAt: -1 })
leadManagementRequestSchema.index({ 'requestedBy.userId': 1, createdAt: -1 })

export default mongoose.models.LeadManagementRequest ||
  mongoose.model('LeadManagementRequest', leadManagementRequestSchema)

