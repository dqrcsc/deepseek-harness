/** Welcome acknowledgement stored in the plugin configuration and Reins self-update host routes. */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile, Context } from '@deepseek-ai/cordis'

import z from '@deepseek-ai/schemastery'
import { registerReinsUpdateHostRoutes } from './reins-update-host.ts'

export {
  REINS_UPDATE_APPLY_PATH,
  REINS_UPDATE_CHECK_PATH,
  REINS_UPDATE_RUN_DIR_ENV,
  REINS_UPDATE_STATUS_PATH,
  inspectReinsActiveTasks,
  registerReinsUpdateHostRoutes,
} from './reins-update-host.ts'

/** Runtime preferences projected to the browser. */
export interface Config {
  /** Last acknowledged welcome notice version. */
  welcomeNoticeVersion: Volatile<string | undefined>
}

/** Live welcome preference. */
export const Config = z.object({
  welcomeNoticeVersion: z.string().volatile(),
})

/** The browser consumes the configuration form projection.
 * @param ctx Plugin context used for optional settings presentation and Reins update routes.
 */
export function apply(ctx: Context): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  registerReinsUpdateHostRoutes(ctx)
}
