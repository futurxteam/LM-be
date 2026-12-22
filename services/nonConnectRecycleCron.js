import cron from 'node-cron'
import { getOrCreateCrmSettings } from '../models/CrmSettings.js'
import { recycleNonConnectLeads } from './nonConnectRecycleService.js'

let recycleCronTask = null

export function parseIstTime(raw = '09:00') {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(raw || '').trim())
  if (!match) return { hour: 9, minute: 0, hhmm: '09:00' }
  const hour = Number(match[1])
  const minute = Number(match[2])
  const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  return { hour, minute, hhmm }
}

export function formatIstTime12h(hhmm = '09:00') {
  const { hour, minute } = parseIstTime(hhmm)
  const suffix = hour >= 12 ? 'PM' : 'AM'
  const h12 = hour % 12 === 0 ? 12 : hour % 12
  return `${h12}:${String(minute).padStart(2, '0')} ${suffix} IST`
}

/**
 * Schedule or reschedule the daily IST Non-Connect Lead Auto-Recycle Cron.
 * Defaults to 09:00 AM IST (Asia/Kolkata).
 */
export function scheduleNonConnectRecycleCron(cronTimeIst = '09:00') {
  if (recycleCronTask) {
    recycleCronTask.stop()
    recycleCronTask = null
  }

  const { hour, minute, hhmm } = parseIstTime(cronTimeIst)
  const expression = `${minute} ${hour} * * *`

  recycleCronTask = cron.schedule(
    expression,
    async () => {
      try {
        const settings = await getOrCreateCrmSettings()
        const cfg = settings.nonConnectRecycleConfig || {}
        if (!cfg.enabled) return

        const label = formatIstTime12h(cfg.cronTimeIst || hhmm)
        console.log(`⏰ [Non-Connect Recycle Cron] Running daily ${label} recycle...`)
        const result = await recycleNonConnectLeads({
          runAutoRule: true,
          actor: { userId: 'system', name: `${label} Auto-Recycle`, role: 'system' },
          mode: 'cron',
        })
        console.log(`✅ [Non-Connect Recycle Cron] ${result.message}`)
      } catch (err) {
        console.error('❌ [Non-Connect Recycle Cron] Error:', err.message)
      }
    },
    { timezone: 'Asia/Kolkata' }
  )

  console.log(
    `⏰ Non-Connect Lead Recycle cron scheduled for ${formatIstTime12h(hhmm)} daily (${expression} Asia/Kolkata).`
  )
}

export async function startNonConnectRecycleCron() {
  try {
    const settings = await getOrCreateCrmSettings()
    const timeIst = settings?.nonConnectRecycleConfig?.cronTimeIst || '09:00'
    scheduleNonConnectRecycleCron(timeIst)
  } catch (err) {
    console.warn('⚠️ [Non-Connect Recycle Cron] Falling back to 09:00 AM IST:', err.message)
    scheduleNonConnectRecycleCron('09:00')
  }
}
