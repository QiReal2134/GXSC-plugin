export const IDEA_PREFIX = 'gxsc-idea:';
export const FRAME_IDS = ['tide', 'orbit', 'aurora', 'ember', 'bamboo', 'blossom'] as const;
export type InviteFrameId = typeof FRAME_IDS[number];

export const INVITE_FRAMES: Record<InviteFrameId, { name: string; color: string }> = {
  tide: { name: '澄海潮汐', color: '#2484C6' },
  orbit: { name: '星环漫游', color: '#7956D1' },
  aurora: { name: '极光薄雾', color: '#249B98' },
  ember: { name: '流金焰火', color: '#D36027' },
  bamboo: { name: '竹影清风', color: '#378655' },
  blossom: { name: '春樱来信', color: '#CD5985' },
};

export interface InviteIdea {
  id: string;
  name: string;
  description: string;
  votes: number;
  voted: boolean;
  mine: boolean;
  canRemove: boolean;
}

export interface InviteCampaign {
  count: number;
  title: string | null;
  frames: InviteFrameId[];
  equippedFrame: InviteFrameId | null;
  levelsEnabled: boolean;
  pollsEnabled: boolean;
  ideas: InviteIdea[];
  hasMore: boolean;
}
