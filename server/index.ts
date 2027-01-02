import { Hono } from 'hono';
import type { AppDeps, AppHonoEnv } from '../../server/routes/context';
import { createCampusProfileRoutes } from './routes/campus-profile';
import { createMentionRoutes } from './routes/mentions';
import { createChatRoutes } from './routes/chat';
import { createCheckinRoutes } from './routes/checkin';
import { createInviteRoutes } from './routes/invites';
import { createPollRoutes } from './routes/polls';
import { createRecommendRoutes } from './routes/recommend';
import { createTitleRoutes } from './routes/titles';
import { createToysRoutes } from './routes/toys';

// Mounted at /api, after core routes and before the SEO wildcard.
export function createExtensionRoutes(deps: AppDeps) {
  return new Hono<AppHonoEnv>()
    .route('/gxsc', createCampusProfileRoutes(deps))
    .route('/gxsc', createMentionRoutes(deps))
    .route('/chat', createChatRoutes(deps))
    .route('/', createCheckinRoutes(deps))
    .route('/auth', createInviteRoutes(deps))
    .route('/', createPollRoutes(deps))
    .route('/recommend', createRecommendRoutes(deps))
    .route('/admin', createTitleRoutes(deps))
    .route('/toys', createToysRoutes(deps));
}

export { preflightInvite, consumeInvite } from './routes/invites';
export { bumpUserExp, awardUserExp, setUserExpAndLevel } from './queries/exp';
export { loadCustomTitlesForUser, loadCustomTitlesForUsers } from './queries/custom-titles';
export { cleanupExpiredTransfers } from './routes/toys';
export { preparePoll } from './queries/prepare-poll';
