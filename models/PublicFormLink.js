import mongoose from 'mongoose'

const publicFormLinkSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
    formType: { type: String, enum: ['college', 'general'], default: 'college', index: true },
    leadSource: { type: String, default: 'College', trim: true },
    description: { type: String, default: '', trim: true },
    active: { type: Boolean, default: true, index: true },
    autoRoundRobin: { type: Boolean, default: false },
    groupId: { type: mongoose.Schema.Types.ObjectId, ref: 'CounselorGroup', default: null },
    createdBy: {
      userId: { type: String, default: '' },
      name: { type: String, default: 'Admin' },
      role: { type: String, default: 'admin' },
    },
    submissionsCount: { type: Number, default: 0 },
  },
  { timestamps: true }
)

export default mongoose.models.PublicFormLink || mongoose.model('PublicFormLink', publicFormLinkSchema)

