import cron from 'node-cron'
import { getOrCreateCrmSettings } from '../models/CrmSettings.js'
import { recycleNonConnectLeads } from './nonConnectRecycleService.js'

let recycleCronTask = null

/**
 * Daily 2:00 AM IST Non-Connect Lead Auto-Recycle Scheduler
 */
export function startNonConnectRecycleCron() {
  if (recycleCronTask) {
    recycleCronTask.stop()
    recycleCronTask = null
  }

  recycleCronTask = cron.schedule(
    '0 2 * * *',
    async () => {
      try {
        const settings = await getOrCreateCrmSettings()
        const cfg = settings.nonConnectRecycleConfig || {}
        if (!cfg.enabled) return

        console.log('⏰ [Non-Connect Recycle Cron] Running daily 2:00 AM IST recycle...')
        const result = await recycleNonConnectLeads({
          runAutoRule: true,
          actor: { userId: 'system', name: '2:00 AM IST Auto-Recycle', role: 'system' },
          mode: 'cron',
        })
        console.log(`✅ [Non-Connect Recycle Cron] ${result.message}`)
      } catch (err) {
        console.error('❌ [Non-Connect Recycle Cron] Error:', err.message)
      }
    },
    { timezone: 'Asia/Kolkata' }
  )

  console.log('⏰ Non-Connect Lead Recycle cron scheduled for 02:00 AM IST daily (standby unless enabled in Admin Config).')
}
