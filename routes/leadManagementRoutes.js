import express from 'express'
import {
  getDuplicateLeads,
  searchLeadsForManagement,
  handleDuplicateAction,
  handleForceStatusChange,
  getLeadManagementRequests,
  getPendingLeadManagementCount,
  reviewLeadManagementRequest,
} from '../controllers/leadManagementController.js'
import { requireAdmin, requireAdminOrManager, requireAuth } from '../middleware/authMiddleware.js'

const router = express.Router()

router.use(requireAuth)
router.use(requireAdminOrManager)

router.get('/duplicates', getDuplicateLeads)
router.get('/search', searchLeadsForManagement)
router.post('/duplicate-action', handleDuplicateAction)
router.post('/status-change', handleForceStatusChange)
router.get('/requests', getLeadManagementRequests)
router.get('/requests/pending-count', getPendingLeadManagementCount)
router.post('/requests/:id/review', requireAdmin, reviewLeadManagementRequest)

export default router

