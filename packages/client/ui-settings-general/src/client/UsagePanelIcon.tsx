/** Decorative navigation icon for the Token Usage Settings section. */
import { IconGaugeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'

/**
 * Render the gauge glyph at the requested Settings nav icon size.
 * @param props - Settings nav icon dimensions.
 * @returns decorative Settings navigation icon.
 */
export function UsagePanelIcon({ size }: PropsRuntime<'settings.section.icon'>) {
  return <IconGaugeOutlineRegular size={size} />
}
