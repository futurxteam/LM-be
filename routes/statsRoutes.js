import express from 'express'
import {
  getStats,
  getAdvancedReports,
  getFrdReports,
  getDiscountReport,
  getResponseSlaReport,
  getDemographicsReport,
  getDemographicsLeads,
  getOvertimeReport,
  getAdmissionRevenueReport,
  getMyActionSummary,
  getRoleDashboardOverview,
  getIncentiveReport,
  getReportLeads,
} from '../controllers/statsController.js'
import {
  requireAdminOrManager,
  requireAdminManagerOrMarketing,
  requireAuth,
} from '../middleware/authMiddleware.js'

const router = express.Router()

router.use(requireAuth)

router.get('/', getStats)
router.get('/my-action-summary', requireAuth, getMyActionSummary)
router.get('/role-overview', requireAuth, getRoleDashboardOverview)
router.get('/advanced', requireAdminOrManager, getAdvancedReports)
router.get('/frd-reports', requireAuth, getFrdReports)
router.get('/discounts', requireAdminOrManager, getDiscountReport)
router.get('/response-sla', requireAdminOrManager, getResponseSlaReport)
router.get('/demographics', requireAdminManagerOrMarketing, getDemographicsReport)
router.get('/demographics/leads', requireAdminManagerOrMarketing, getDemographicsLeads)
router.get('/overtime-report', requireAdminOrManager, getOvertimeReport)
router.get('/admission-revenue', requireAuth, getAdmissionRevenueReport)
router.get('/incentives', requireAuth, getIncentiveReport)
router.get('/report-leads', requireAuth, getReportLeads)

export default router
