import express from 'express'
import {
  getDuplicateLeads,
  searchLeadsForManagement,
  handleDuplicateAction,
  handleForceStatusChange,
  getLeadManagementRequests,
  getPendingLeadManagementCount,
  reviewLeadManagementRequest,
  handleUserPauseRequest,
  getNonConnectLeads,
  getNonConnectRecycleConfig,
  saveNonConnectRecycleConfig,
  triggerNonConnectRecycle,
} from '../controllers/leadManagementController.js'
import { requireAdmin, requireAdminOrManager, requireAuth } from '../middleware/authMiddleware.js'

const router = express.Router()

router.use(requireAuth)
router.use(requireAdminOrManager)

router.get('/duplicates', getDuplicateLeads)
router.get('/search', searchLeadsForManagement)
router.post('/duplicate-action', handleDuplicateAction)
router.post('/status-change', handleForceStatusChange)
router.post('/user-pause-request', handleUserPauseRequest)
router.get('/requests', getLeadManagementRequests)
router.get('/requests/pending-count', getPendingLeadManagementCount)
router.post('/requests/:id/review', requireAdmin, reviewLeadManagementRequest)

// Non-Connect Lead Recycle (Admin only)
router.get('/non-connect/leads', requireAdmin, getNonConnectLeads)
router.get('/non-connect/config', requireAdmin, getNonConnectRecycleConfig)
router.put('/non-connect/config', requireAdmin, saveNonConnectRecycleConfig)
router.post('/non-connect/recycle', requireAdmin, triggerNonConnectRecycle)

export default router
