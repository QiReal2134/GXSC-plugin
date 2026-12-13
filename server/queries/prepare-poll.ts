import { ERROR_CODES } from '../../../shared/constants';
import { hasPerm, PERM } from '../../../shared/permissions';
import type { PreparePoll } from '../../../server/extension-contract';
import type { PostPollJson } from '../../../server/db/schema';
import { sanitizeTextInput } from '../../../server/middleware/security';
import { evaluateForbiddenWords } from '../../../server/services/moderation/ac-filter';

/** Validate and moderate a poll attached to a core post; no option text is published unchecked. */
export const preparePoll: PreparePoll = (input, permissions, rules, nowMs) => {
  const labels = (input.pollOptions ?? []).map(s => sanitizeTextInput(s, { singleLine: true }).slice(0, 60)).filter(Boolean);
  if (labels.length < 2 || labels.length > 6) {
    return { ok: false, status: 400, code: ERROR_CODES.INVALID_POLL, message: '投票需为 2–6 个有效选项' };
  }
  if (!hasPerm(permissions, PERM.CREATE_VOTE)) {
    return { ok: false, status: 403, code: ERROR_CODES.FORBIDDEN, message: '账号暂无发起投票权限' };
  }
  if (input.pollExpiresAt && !(Date.parse(input.pollExpiresAt) > nowMs)) {
    return { ok: false, status: 400, code: ERROR_CODES.INVALID_INPUT, message: '投票截止时间必须在当前时间之后' };
  }
  let hitReview = false, replaced = false;
  const options: Array<{ index: number; label: string; text: string; votes: number; count: number }> = [];
  for (const [index, label] of labels.entries()) {
    const check = evaluateForbiddenWords(rules, { content: label });
    const replace = check.hits.some(h => h.action === 'replace');
    const text = replace ? check.sanitizedContent.trim() : label;
    if (!text || check.decision === 'block') {
      return { ok: false, status: 400, code: ERROR_CODES.CONTENT_BLOCKED,
        message: '投票选项疑似包含不当信息，暂无法发布', blockedWords: check.words.slice(0, 5) };
    }
    hitReview ||= check.decision === 'review';
    replaced ||= replace;
    options.push({ index, label: text, text, votes: 0, count: 0 });
  }
  return {
    ok: true, text: labels.join('\n'), hitReview, replaced,
    build: title => ({ question: title, options, totalVotes: 0, multiple: Boolean(input.pollMultiple),
      expiresAt: input.pollExpiresAt ?? null } as unknown as PostPollJson),
  };
};
