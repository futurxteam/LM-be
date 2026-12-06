import express from 'express'
import {
  listPublicFormLinks,
  createPublicFormLink,
  updatePublicFormLink,
  deletePublicFormLink,
  getPublicFormLinkLeads,
  assignPublicFormLeads,
  getPublicFormBySlug,
  submitPublicForm,
} from '../controllers/publicFormController.js'
import { requireAdminOrManager } from '../middleware/authMiddleware.js'

const router = express.Router()

// Public student-facing routes (no auth required)
router.get('/public/:slug', getPublicFormBySlug)
router.post('/public/:slug/submit', submitPublicForm)

// Admin & Group Manager management routes
router.get('/', requireAdminOrManager, listPublicFormLinks)
router.post('/', requireAdminOrManager, createPublicFormLink)
router.patch('/:id', requireAdminOrManager, updatePublicFormLink)
router.delete('/:id', requireAdminOrManager, deletePublicFormLink)
router.get('/:id/leads', requireAdminOrManager, getPublicFormLinkLeads)
router.post('/:id/assign-leads', requireAdminOrManager, assignPublicFormLeads)

export default router

