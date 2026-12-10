import express from 'express'
import {
  getAllUsers,
  createUser,
  updateUser,
  updateUserTelegram,
  testUserTelegram,
  createUserTelegramConnectLink,
  disableOrEnableUser,
  pauseOrResumeUser,
  getUserHistory,
  deleteUser,
  getTeamShifts,
  updateShiftRoutingToggle,
  updateUserShiftSchedule,
  registerFcmToken,
  removeFcmToken,
  getMyTeamUsers,
} from '../controllers/userController.js'

import { requireAuth, requireAdmin, requireAdminOrManager } from '../middleware/authMiddleware.js'

const router = express.Router()

// FCM device push token endpoints (any logged-in user on Android APK)
router.post('/fcm-token', requireAuth, registerFcmToken)
router.delete('/fcm-token', requireAuth, removeFcmToken)

// Shift schedule & team management endpoints accessible by Admin and Group Managers
router.get('/my-team', requireAdminOrManager, getMyTeamUsers)
router.get('/:id/history', requireAdminOrManager, getUserHistory)
router.get('/team-shifts', requireAdminOrManager, getTeamShifts)
router.patch('/shift-routing', requireAdminOrManager, updateShiftRoutingToggle)
router.patch('/:id/shift', requireAdminOrManager, updateUserShiftSchedule)

router.use(requireAdmin)

router.get('/', getAllUsers)
router.post('/', createUser)
router.put('/:id', updateUser)
router.patch('/:id', updateUser)
router.patch('/:id/telegram', updateUserTelegram)
router.post('/:id/telegram/test', testUserTelegram)
router.post('/:id/telegram/connect-link', createUserTelegramConnectLink)
router.patch('/:id/disable', disableOrEnableUser)
router.patch('/:id/pause', pauseOrResumeUser)
router.delete('/:id', deleteUser)

export default router

