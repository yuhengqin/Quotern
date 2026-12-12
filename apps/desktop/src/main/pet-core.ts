/** Pure desktop pet state and geometry; kept independent of Electron for tests. */
export type PetSize = 'small' | 'medium' | 'large';
export type PetCharacter = string;
export type PetBotColor = 'auto' | 'bleu' | 'turquoise' | 'vert' | 'ambre' | 'rose' | 'violet';

export interface PetSettings {
  visible: boolean;
  character: PetCharacter;
  size: PetSize;
  botColor: PetBotColor;
  position: { x: number; y: number } | null;
  docked: boolean;
}

export const DEFAULT_PET_SETTINGS: PetSettings = {
  visible: false,
  character: 'clawd',
  size: 'medium',
  botColor: 'auto',
  position: null,
  docked: false,
};

export const BUILTIN_PETS = [
  { id: 'clawd', displayName: 'Clawd', spriteVersionNumber: 1, custom: false },
  { id: 'bot', displayName: 'Bot', spriteVersionNumber: 1, custom: false },
  { id: 'doro', displayName: 'Doro', spriteVersionNumber: 1, custom: false, assetUrl: 'quotern-pet://builtin/pets/doro/spritesheet.webp' },
  { id: 'guga', displayName: '咕嘎', spriteVersionNumber: 1, custom: false, assetUrl: 'quotern-pet://builtin/pets/guga/spritesheet.webp' },
  { id: 'ikun', displayName: '鸡哥ikun', spriteVersionNumber: 1, custom: false, assetUrl: 'quotern-pet://builtin/pets/ikun/spritesheet.webp' },
  { id: 'luoxiaohei2d', displayName: '罗小黑', spriteVersionNumber: 1, custom: false, assetUrl: 'quotern-pet://builtin/pets/luoxiaohei2d/spritesheet.webp' },
  { id: 'monthly-salary-cat', displayName: 'Monthly salary cat（月薪猫）', spriteVersionNumber: 1, custom: false, assetUrl: 'quotern-pet://builtin/pets/monthly-salary-cat/spritesheet.webp' },
  { id: 'xiaoba', displayName: '小八', spriteVersionNumber: 1, custom: false, assetUrl: 'quotern-pet://builtin/pets/xiaoba/spritesheet.webp' },
] as const;

export interface PetCatalogEntry {
  id: string;
  displayName: string;
  description?: string;
  spriteVersionNumber: number;
  custom: boolean;
  assetUrl?: string;
}

const COLORS = new Set<PetBotColor>(['auto', 'bleu', 'turquoise', 'vert', 'ambre', 'rose', 'violet']);
export const PET_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function normalizePetSettings(raw: unknown): PetSettings {
  const v = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const p = v.position && typeof v.position === 'object' ? v.position as Record<string, unknown> : null;
  return {
    visible: v.visible === true,
    character: typeof v.character === 'string' && PET_ID_RE.test(v.character) ? v.character : 'clawd',
    size: v.size === 'small' || v.size === 'large' ? v.size : 'medium',
    botColor: typeof v.botColor === 'string' && COLORS.has(v.botColor as PetBotColor) ? v.botColor as PetBotColor : 'auto',
    docked: v.docked === true,
    position: p && Number.isFinite(p.x) && Number.isFinite(p.y)
      ? { x: Math.round(p.x as number), y: Math.round(p.y as number) }
      : null,
  };
}

export interface Rect { x: number; y: number; width: number; height: number }
export interface Point { x: number; y: number }

export const PET_BUBBLE_BAND = 138;
export const PET_WINDOW_WIDTH = 400;
export const PET_EDGE_PEEK = 30;
const EDGE_DOCK_THRESHOLD = 24;

export function petWindowSize(size: PetSize, bubbleBand = PET_BUBBLE_BAND): { width: number; height: number } {
  const baseHeight = size === 'small' ? 230 : size === 'large' ? 286 : 254;
  return { width: PET_WINDOW_WIDTH, height: baseHeight + Math.max(0, bubbleBand - PET_BUBBLE_BAND) };
}

export function petSpriteRect(size: { width: number; height: number }, bubbleBand = PET_BUBBLE_BAND): Rect {
  const side = Math.max(40, Math.min(size.width, size.height - bubbleBand) - 8);
  return { x: (size.width - side) / 2, y: bubbleBand + (size.height - bubbleBand - side) / 2, width: side, height: side };
}

export function clampPetBounds(point: Point, size: { width: number; height: number }, work: Rect): Point {
  return {
    x: Math.round(Math.max(work.x, Math.min(point.x, work.x + Math.max(0, work.width - size.width)))),
    y: Math.round(Math.max(work.y, Math.min(point.y, work.y + Math.max(0, work.height - size.height)))),
  };
}

export function petDockTarget(
  point: Point,
  size: { width: number; height: number },
  work: Rect,
  hovering: boolean,
  alreadyDocked = false,
  bubbleBand = PET_BUBBLE_BAND,
): Point & { docked: boolean } {
  const sprite = petSpriteRect(size, bubbleBand);
  const nearEdge = point.x + sprite.x + sprite.width >= work.x + work.width - EDGE_DOCK_THRESHOLD;
  if (!nearEdge && !alreadyDocked) return { ...point, docked: false };
  return {
    x: Math.round(work.x + work.width - (hovering ? size.width : sprite.x + PET_EDGE_PEEK)),
    y: point.y,
    docked: true,
  };
}

export function petPointerRegion(
  cursor: Point,
  bounds: Rect,
  work: Rect,
  bubbleBand: number,
  docked: boolean,
  revealed: boolean,
): { overSprite: boolean; hovering: boolean } {
  const sprite = petSpriteRect(bounds, bubbleBand);
  const pad = Math.max(8, sprite.width * 0.08);
  const insideY = cursor.y >= bounds.y + sprite.y - pad
    && cursor.y < bounds.y + sprite.y + sprite.height + pad;
  const overSprite = insideY
    && cursor.x >= bounds.x + sprite.x - pad
    && cursor.x < bounds.x + sprite.x + sprite.width + pad;
  if (!docked) return { overSprite, hovering: overSprite };

  // The revealed sprite ends well before the screen edge because the bubble
  // needs a wider transparent host. Keep that gap in the hover region so moving
  // from the peek strip toward the sprite cannot tuck it away mid-move.
  const targetLeft = revealed
    ? work.x + work.width - bounds.width
    : work.x + work.width - sprite.x - PET_EDGE_PEEK;
  const hovering = insideY
    && cursor.x >= targetLeft + sprite.x - pad
    && cursor.x <= work.x + work.width;
  return { overSprite, hovering };
}

interface Summary { todayTokens?: number; todayCostUsd?: number | null; todayUnpricedTokens?: number; totalTokens?: number; totalCostUsd?: number }
interface DailyRow { date: string; tokens: number }
interface BreakdownRow { model: string; source: string; tokens: number; pct: number }

export interface PetStats {
  todayDate: string;
  todayTokens: number;
  todayCostUsd: number | null;
  todayUnpricedTokens: number;
  conversations: number;
  last7dTokens: number;
  last7dActiveDays: number;
  last30dTokens: number;
  last30dAvgPerDay: number;
  streakDays: number;
  activeDaysAllTime: number;
  topModels: { name: string; tokens: number; percent: number; source: string }[];
}

export function toPetStats(
  summary: Summary,
  daily: { days?: DailyRow[] },
  breakdown: { models?: BreakdownRow[] },
  todayDate: string,
  sessions?: { sessionCount?: number; complete?: boolean },
): PetStats {
  const rows = [...(daily.days ?? [])].filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.date) && Number.isFinite(row.tokens)).sort((a, b) => a.date.localeCompare(b.date));
  const cutoff = (count: number): string => {
    const date = new Date(`${todayDate}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() - (count - 1));
    return date.toISOString().slice(0, 10);
  };
  const latest30 = rows.filter(row => row.date >= cutoff(30) && row.date <= todayDate);
  const latest7 = latest30.filter(row => row.date >= cutoff(7));
  const todayRow = rows.find(row => row.date === todayDate);
  let streakDays = 0;
  const daysByDate = new Map(rows.map(row => [row.date, row]));
  const cursor = new Date(`${todayDate}T12:00:00Z`);
  if ((todayRow?.tokens ?? 0) <= 0) cursor.setUTCDate(cursor.getUTCDate() - 1);
  for (let i = 0; i < 365; i++) {
    const key = cursor.toISOString().slice(0, 10);
    if ((daysByDate.get(key)?.tokens ?? 0) <= 0) break;
    streakDays++;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  const last30dTokens = latest30.reduce((sum, row) => sum + row.tokens, 0);
  return {
    todayDate,
    todayTokens: Math.max(0, summary.todayTokens ?? 0),
    todayCostUsd: summary.todayCostUsd == null ? null : Math.max(0, summary.todayCostUsd),
    todayUnpricedTokens: summary.todayUnpricedTokens ?? 0,
    conversations: sessions?.complete === true ? Math.max(0, sessions.sessionCount ?? 0) : 0,
    last7dTokens: latest7.reduce((sum, row) => sum + row.tokens, 0),
    last7dActiveDays: latest7.filter(row => row.tokens > 0).length,
    last30dTokens,
    last30dAvgPerDay: Math.round(last30dTokens / 30),
    streakDays,
    activeDaysAllTime: rows.filter(row => row.tokens > 0).length,
    topModels: (breakdown.models ?? []).filter(row => row.tokens > 0).sort((a, b) => b.tokens - a.tokens).slice(0, 10)
      .map(row => ({ name: row.model, tokens: row.tokens, percent: Math.round(row.pct * 10) / 10, source: row.source })),
  };
}

/** A new calendar day starts a new counter, even if the pet slept through midnight. */
export function petUsageDelta(previous: PetStats, current: PetStats) {
  if (previous.todayDate !== current.todayDate || !previous.todayTokens || current.todayTokens <= previous.todayTokens) return null;
  const unpricedTokens = current.todayUnpricedTokens - previous.todayUnpricedTokens;
  const tokensDelta = current.todayTokens - previous.todayTokens;
  const comparable = unpricedTokens >= 0 && unpricedTokens <= tokensDelta;
  const costDelta = comparable && current.todayCostUsd != null && previous.todayCostUsd != null && current.todayCostUsd >= previous.todayCostUsd
    ? current.todayCostUsd - previous.todayCostUsd : null;
  return { tokensDelta, costDelta, unpricedTokens };
}
