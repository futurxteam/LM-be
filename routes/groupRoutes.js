import express from 'express'
import {
  getAllGroups,
  createGroup,
  updateGroup,
  deleteGroup,
} from '../controllers/groupController.js'

import { requireAdmin, requireAdminOrMarketing } from '../middleware/authMiddleware.js'

const router = express.Router()

router.get('/', requireAdminOrMarketing, getAllGroups)
router.post('/', requireAdmin, createGroup)
router.put('/:id', requireAdmin, updateGroup)
router.delete('/:id', requireAdmin, deleteGroup)

export default router
