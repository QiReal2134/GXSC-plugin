import { z } from 'zod';
import { detectImageMagicBytes } from '../../../server/services/storage-r2';

export const avatarSchema = z.string().max(22000).refine(value => {
  if (!/^data:image\/jpeg;base64,[a-zA-Z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value.slice(23), 'base64');
  return bytes.length >= 100 && bytes.length <= 16384 && bytes.at(-2) === 255 && bytes.at(-1) === 217 &&
    detectImageMagicBytes(bytes).detectedMime === 'image/jpeg';
}, '头像格式不正确');
