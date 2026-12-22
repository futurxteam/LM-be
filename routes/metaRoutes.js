import express from 'express'
import {
  getMetaConfig,
  saveMetaConfig,
  fetchPageForms,
  saveSelectedForms,
  syncLeads,
  testTelegramAlert,
  testWebhookAlert,
  previewFormLeads,
  importSelectedLeads,
} from '../controllers/metaController.js'
import {
  verifyMetaWebhook,
  handleMetaWebhookEvent,
  subscribePageToWebhook,
} from '../controllers/metaWebhookController.js'
import { requireAdmin, requireAdminOrMarketing } from '../middleware/authMiddleware.js'

const router = express.Router()

// Real-Time Meta Lead Ads Webhook (MUST stay public for Meta servers)
router.get('/webhook', verifyMetaWebhook)
router.post('/webhook', handleMetaWebhookEvent)

// Endpoints accessible to Admin & Marketing (Marketing can view forms/leads, enable/disable forms & edit tags, without assignment/sync/credentials authority)
router.get('/config', requireAdminOrMarketing, getMetaConfig)
router.post('/fetch-forms', requireAdminOrMarketing, fetchPageForms)
router.post('/save-forms', requireAdminOrMarketing, saveSelectedForms)
router.post('/preview-form-leads', requireAdminOrMarketing, previewFormLeads)

// Admin-only mutating / pool-loading / credentials / alerts endpoints
router.use(requireAdmin)
router.post('/config', saveMetaConfig)
router.post('/sync', syncLeads)
router.post('/sync-leads', syncLeads) // Alias for convenience
router.post('/test-telegram', testTelegramAlert)
router.post('/test-webhook', testWebhookAlert)
router.post('/import-selected-leads', importSelectedLeads)
router.post('/subscribe-page-webhook', subscribePageToWebhook)

export default router
