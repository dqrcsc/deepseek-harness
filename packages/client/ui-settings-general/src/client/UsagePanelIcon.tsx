/** Decorative occupant for the Token Usage sidebar panel entry. */
import { IconGaugeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the gauge glyph at the requested sidebar icon size.
 * @param props - sidebar panel icon dimensions.
 * @returns decorative sidebar icon.
 */
export function UsagePanelIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconGaugeOutlineRegular size={size} />
}
