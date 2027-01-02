import type { CustomTitleBadge } from '@shared/levels';
import { FRAME_IDS } from '../shared/invite-campaign';

export function equippedFrame(titles?: CustomTitleBadge[] | null) {
  return FRAME_IDS.find(frame => titles?.some(t => t.id === 'gxsc-frame:' + frame || ('gxscFrame' in t && t.gxscFrame === frame)));
}
