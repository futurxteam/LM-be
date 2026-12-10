import admin from 'firebase-admin'
import mongoose from 'mongoose'
import User from '../models/User.js'
import { DEFAULT_TELEGRAM_TEMPLATES } from '../models/CrmSettings.js'

let firebaseInitialized = false
let firebaseInitAttempted = false

function initFirebaseAdmin() {
  if (firebaseInitialized) return true
  if (firebaseInitAttempted) return false
  firebaseInitAttempted = true

  try {
    const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim()
    if (!raw) {
      console.log('ℹ️ [FCM Push] FIREBASE_SERVICE_ACCOUNT_JSON not set — Android push notifications skipped.')
      return false
    }

    let serviceAccount
    if (raw.startsWith('{')) {
      serviceAccount = JSON.parse(raw)
    } else {
      const decoded = Buffer.from(raw, 'base64').toString('utf8')
      serviceAccount = JSON.parse(decoded)
    }

    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      })
    }
    firebaseInitialized = true
    console.log('✅ [FCM Push] Firebase Admin SDK initialized for Android push notifications.')
    return true
  } catch (err) {
    console.warn('⚠️ [FCM Push] Failed to initialize Firebase Admin SDK:', err.message)
    return false
  }
}

const EVENT_TITLES = {
  newLead: 'New Lead Captured',
  leadAssigned: 'New Lead Assigned to You',
  discountRequested: 'Discount Approval Requested',
  discountApproved: 'Discount Request Approved',
  discountRejected: 'Discount Request Rejected',
  businessMilestone: 'Business Milestone Reached',
  overtimePoolAlert: 'After-Hours / Overtime Lead Alert',
  leadMgmtRequested: 'Lead Management Approval Needed',
  leadMgmtReviewed: 'Lead Management Request Updated',
}

const EVENT_ROUTES = {
  newLead: '/leads',
  leadAssigned: '/queue',
  discountRequested: '/discount-approvals',
  discountApproved: '/queue',
  discountRejected: '/queue',
  businessMilestone: '/dashboard',
  overtimePoolAlert: '/pool',
  leadMgmtRequested: '/lead-management',
  leadMgmtReviewed: '/lead-management',
}

function renderSimpleTemplate(tpl, vars = {}) {
  return String(tpl || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    const val = vars[key]
    return val === undefined || val === null || val === '' ? '—' : String(val)
  })
}

function buildCompactPushBody(eventKey, variables = {}, fallbackText = '') {
  if (fallbackText && String(fallbackText).trim()) {
    const lines = String(fallbackText)
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
    return lines.slice(0, 3).join(' • ').slice(0, 220)
  }
  const tpl = DEFAULT_TELEGRAM_TEMPLATES[eventKey] || ''
  if (tpl) {
    const rendered = renderSimpleTemplate(tpl, variables)
    const lines = rendered
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
    return lines.slice(0, 3).join(' • ').slice(0, 220)
  }
  return variables.body || variables.summary || 'Open Futureace CRM to view details.'
}

/**
 * Mirrors any CRM / Telegram notification event to native Android APK devices via FCM.
 * Never throws so core CRM flows are never blocked.
 */
export async function notifyAppPushEvent(eventKey, variables = {}, options = {}) {
  try {
    if (!initFirebaseAdmin()) return { sent: 0, skipped: true }

    const orFilters = []
    if (options.notifyAdmins) {
      orFilters.push({ role: 'admin' })
    }

    const rawIds = Array.isArray(options.targetUserIds) ? options.targetUserIds : []
    const validObjIds = rawIds
      .map(id => String(id || '').trim())
      .filter(id => mongoose.Types.ObjectId.isValid(id))
      .map(id => new mongoose.Types.ObjectId(id))

    if (validObjIds.length > 0) {
      orFilters.push({ _id: { $in: validObjIds } })
    }
    if (orFilters.length === 0) return { sent: 0, skipped: true }

    const users = await User.find({
      active: { $ne: false },
      'fcmTokens.0': { $exists: true },
      $or: orFilters,
    })
      .select('_id fcmTokens')
      .lean()

    const tokenToUserIds = new Map()
    for (const u of users) {
      for (const entry of u.fcmTokens || []) {
        const tok = String(entry?.token || '').trim()
        if (!tok) continue
        if (!tokenToUserIds.has(tok)) tokenToUserIds.set(tok, [])
        tokenToUserIds.get(tok).push(u._id)
      }
    }

    const tokens = Array.from(tokenToUserIds.keys())
    if (tokens.length === 0) return { sent: 0 }

    const title = options.title || EVENT_TITLES[eventKey] || 'Futureace CRM'
    const body = options.body || buildCompactPushBody(eventKey, variables, options.overrideText)
    const route = options.route || EVENT_ROUTES[eventKey] || '/dashboard'

    const message = {
      tokens,
      notification: { title, body },
      data: {
        eventKey: String(eventKey || ''),
        route: String(route),
        leadName: String(variables.leadName || ''),
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'futureace_crm_alerts',
          sound: 'default',
          defaultSound: true,
        },
      },
    }

    const response = await admin.messaging().sendEachForMulticast(message)

    // Clean up expired/unregistered tokens automatically
    const staleTokens = []
    response.responses.forEach((r, idx) => {
      if (!r.success) {
        const code = r.error?.code || ''
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        ) {
          staleTokens.push(tokens[idx])
        }
      }
    })
    if (staleTokens.length > 0) {
      await User.updateMany(
        { 'fcmTokens.token': { $in: staleTokens } },
        { $pull: { fcmTokens: { token: { $in: staleTokens } } } }
      ).catch(() => {})
    }

    return { sent: response.successCount, total: tokens.length }
  } catch (err) {
    console.warn(`[FCM Push] notifyAppPushEvent(${eventKey}) error:`, err.message)
    return { sent: 0, error: err.message }
  }
}

