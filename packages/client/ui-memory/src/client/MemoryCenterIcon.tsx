/** Decorative navigation icon for the Memory center Settings section. */
import { IconPersonalizationOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'

/**
 * Render the personalization glyph at the requested Settings nav icon size.
 * @param props - Settings nav icon dimensions.
 * @returns decorative Settings navigation icon.
 */
export function MemoryCenterIcon({ size }: PropsRuntime<'settings.section.icon'>) {
  return <IconPersonalizationOutlineRegular size={size} />
}
